import type { Prisma, Sheet, Job } from '@/generated/mongo';
import { db, databaseTransaction, usingSQLite } from './db';
import { appUrl, isDemo } from './config';
import { AppError, audit, decrypt, encrypt, hash, opaqueToken, shortFeedbackToken, verifyFeedbackSignature } from './security';
import { sheetProvider, sourceFingerprint, type SheetProvider, type SourceRow } from './google';
import { CLOSED, DEFAULT_TEMPLATE, phoneSchema, feedbackSchema, STATUSES, VARIABLES, MANAGED as MANAGED_FIELDS } from './validation';
import { chooseRecipients } from './distribution';
import { UncertainDelivery, whatsappProvider, type WhatsAppProvider } from './whatsapp';
import { socketWhatsApp } from './whatsapp-mode';
import { wakeWhatsAppWorker } from './whatsapp-worker-wake';
import { simpleLeadMessage, SIMPLE_TEMPLATE } from './simple-shared';
import { feedbackBaseURL } from './feedback-url';
import { organizationSettingKey } from './organizations';
import { sheetPollSeconds } from './automation-policy';
import { currentDeliveryMessages, deliveryGeneration, deliveryValues, queueDeliveryWriteback, sheetAlreadySent, sheetSaysSent, SUCCESSFUL_SEND_STATUSES } from './delivery';
import { dispatchLeadSentNotification, queueLeadSentNotifications } from './lead-sent-notifications';
import { dispatchTestLeadFlow } from './test-lead-flow';
import { dispatchFollowupMessage } from './whatsapp-followup';
import { assertSheetWork, cancelledSheetWork, lockSheetWork } from './sheet-work';
import { cacheTemporarySource, hydrateTemporaryFeedback, invalidateTemporarySource, purgeCompletedLead, readTemporaryFeedback, sheetOutputHash, temporaryFeedbackLink, temporaryLeadStorage } from './temporary-leads';
import { readRecipientChange, recipientChangeKey, recipientChangeJobKey } from './recipient-change';

const sourceChecks = new Map<string, string>();
let nextSendAt = 0;
let followupSendStreak = 0;
let assignmentSendStreak = 0;
let freshSendStreak = 0;
async function waitForSendInterval(sendDelay:number){
  if(!sendDelay)return;
  const delay=nextSendAt-Date.now();
  if(delay>0)await new Promise(resolve=>setTimeout(resolve,delay));
  nextSendAt=Date.now()+sendDelay;
}

export async function enqueue(tx:Prisma.TransactionClient, type:string, entityId:string, key:string) {
  const entity=['CONNECT','DISCONNECT','CONTACTS'].includes(type)
    ? await tx.sender.findUniqueOrThrow({where:{id:entityId},select:{organizationId:true}})
    : type==='SYNC'
      ? await tx.sheet.findUniqueOrThrow({where:{id:entityId},select:{organizationId:true}})
      : ['SEND','NOTIFY'].includes(type)
        ? (await tx.message.findUniqueOrThrow({where:{id:entityId},select:{lead:{select:{sheet:{select:{organizationId:true}}}}}})).lead.sheet
        : (await tx.lead.findUniqueOrThrow({where:{id:entityId},select:{sheet:{select:{organizationId:true}}}})).sheet;
  // Immediate work uses the same clock as drainJobs' due check. Database
  // defaults can run ahead of the worker clock and postpone a fresh delivery.
  return tx.job.upsert({where:{key},create:{key,type,entityId,organizationId:entity.organizationId,runAt:new Date()},update:{}});
}
export async function transaction<T>(fn:(tx:Prisma.TransactionClient)=>Promise<T>):Promise<T> {
  for(let attempt=0;attempt<5;attempt++) {
    try{return await databaseTransaction(fn);}
    catch(error){const code=(error as {code?:string}).code;if(!['P2034','P1008','P2028'].includes(code||'')||attempt===4)throw error;await new Promise(r=>setTimeout(r,50*(attempt+1)));}
  }
  throw new Error('Transaction retry exhausted');
}
const recipientRetryMs=1000;
async function jobSheetId(tx:Prisma.TransactionClient,job:Job){
  if(['SYNC','RECIPIENTS'].includes(job.type))return job.entityId;
  if(['ASSIGN','WRITEBACK'].includes(job.type))return (await tx.lead.findUnique({where:{id:job.entityId},select:{sheetId:true}}))?.sheetId;
  if(['SEND','NOTIFY'].includes(job.type))return (await tx.message.findUnique({where:{id:job.entityId},select:{lead:{select:{sheetId:true}}}}))?.lead.sheetId;
}
async function sheetHasActiveDelivery(tx:Prisma.TransactionClient,sheetId:string){
  const leads=await tx.lead.findMany({where:{sheetId},select:{id:true}});
  const messages=await tx.message.findMany({where:{lead:{sheetId}},select:{id:true}});
  return !!await tx.message.findFirst({where:{lead:{sheetId},OR:[{status:'PROCESSING'},{notificationStatus:'PROCESSING'},{executiveNotificationStatus:'PROCESSING'}]},select:{id:true}})
    ||!!await tx.job.findFirst({where:{status:'PROCESSING',OR:[{type:'SYNC',entityId:sheetId},{type:{in:['ASSIGN','WRITEBACK']},entityId:{in:leads.map(lead=>lead.id)}},{type:{in:['SEND','NOTIFY']},entityId:{in:messages.map(message=>message.id)}}]},select:{id:true}});
}
async function pendingRecipientChange(tx:Prisma.TransactionClient,sheetId:string){
  return readRecipientChange((await tx.setting.findUnique({where:{key:recipientChangeKey(sheetId)}}))?.value);
}
export async function assertWhatsAppLoginAvailable(tx:Prisma.TransactionClient,senderId:string){
  if(await tx.job.findFirst({where:{entityId:senderId,type:'DISCONNECT',status:{in:['PENDING','PROCESSING']}},select:{id:true}}))
    throw new AppError(409,'WhatsApp is logging out. Wait for logout to finish before linking again.','WHATSAPP_LOGOUT_PENDING');
}
export async function lockWhatsAppContactCommands(tx:Prisma.TransactionClient,senderId:string){
  // A changing nonce creates a real MongoDB write conflict. Rewriting an
  // unchanged sender status is a no-op and does not serialize these commands.
  const key=`whatsapp-contacts-control:${senderId}`,value=opaqueToken();
  await tx.setting.upsert({where:{key},create:{key,value},update:{value}});
}
export async function requestWhatsAppDisconnect(senderId:string){
  const logout=await transaction(async tx=>{
    await lockWhatsAppContactCommands(tx,senderId);
    // A retry queued before logout must never restore the account afterwards.
    await tx.job.updateMany({where:{entityId:senderId,type:{in:['CONNECT','CONTACTS']},status:{in:['PENDING','DEAD']}},data:{status:'COMPLETED',lockedAt:null,lockToken:null,error:null}});
    const pending=await tx.job.findFirst({where:{entityId:senderId,type:'DISCONNECT',status:{in:['PENDING','PROCESSING']}},orderBy:{createdAt:'asc'}});
    if(pending){
      if(pending.status==='PENDING')await tx.job.update({where:{id:pending.id},data:{runAt:new Date(0)}});
      return pending;
    }
    await tx.sender.update({where:{id:senderId},data:{status:'DISCONNECTING',phone:null,lastConnectedAt:null,qrCode:null,lastError:null}});
    const job=await enqueue(tx,'DISCONNECT',senderId,`disconnect:${senderId}:${opaqueToken()}`);
    return tx.job.update({where:{id:job.id},data:{runAt:new Date(0)}});
  });
  wakeWhatsAppWorker();
  return logout;
}
const alreadySentReason='Lead already marked Sent or successfully submitted; repeat sending prevented.';
async function cancelQueuedLeadMessages(tx:Prisma.TransactionClient,leadId:string,reason=alreadySentReason){
  const pending=await tx.message.findMany({where:{leadId,status:'QUEUED'},select:{id:true}});
  if(!pending.length)return;
  await tx.message.updateMany({where:{id:{in:pending.map(m=>m.id)},status:'QUEUED'},data:{status:'CANCELLED',failureReason:reason}});
  await tx.job.updateMany({where:{type:'SEND',entityId:{in:pending.map(m=>m.id)},status:'PENDING'},data:{status:'COMPLETED',error:null,lockedAt:null,lockToken:null}});
}
async function hasSubmittedLead(tx:Prisma.TransactionClient,leadId:string,snapshot:unknown){
  return !!await tx.message.findFirst({where:{leadId,assignment:{generation:{gte:deliveryGeneration(snapshot)}},status:{in:SUCCESSFUL_SEND_STATUSES},uncertain:false},select:{id:true}});
}
async function rememberSheetSent(tx:Prisma.TransactionClient,leadId:string,values:Record<string,string>){
  const lead=await tx.lead.findUniqueOrThrow({where:{id:leadId},select:{managedSnapshot:true}});
  const snapshot=(lead.managedSnapshot||{}) as Record<string,string>;
  if(snapshot.__sourceSent!=='1'||snapshot.sentStatus!==values.sentStatus||snapshot.sharedTo!==(values.sharedTo||''))await tx.lead.update({where:{id:leadId},data:{managedSnapshot:{...snapshot,sentStatus:values.sentStatus,sharedTo:values.sharedTo||'',__sourceSent:'1'},version:{increment:1}}});
  await cancelQueuedLeadMessages(tx,leadId);
}
// A recipient save explicitly adopts the current sheet markers as a new send
// cycle. Old receipts stay intact, but cannot mark this cycle as already sent.
export async function restartUnsentSheetLeads(tx:Prisma.TransactionClient,sheet:Sheet,rows:SourceRow[]){
  const byId=new Map(rows.map(row=>[row.stableId,row]));
  const leads=await tx.lead.findMany({where:{sheetId:sheet.id,sourceDeleted:false},include:{assignments:{select:{generation:true}}},orderBy:{sourceRow:'asc'}});
  const candidates=leads.filter(lead=>!lead.redactedAt&&byId.has(lead.stableSourceId)&&!sheetSaysSent(byId.get(lead.stableSourceId)!.values.sentStatus)&&phoneSchema.safeParse(lead.mobile).success);
  if(!candidates.length)return 0;
  if(await sheetHasActiveDelivery(tx,sheet.id))throw new AppError(409,'Recipients are saved. The current lead is finishing before the remaining unsent rows are updated.','SHEET_BUSY');
  // A blank source cell is not permission to resend an uncertain submission or
  // replace feedback/delivery that has not yet reached the sheet.
  const candidateIds=candidates.map(lead=>lead.id);
  const protectedLeads=new Set((await tx.feedback.findMany({where:{leadId:{in:candidateIds},lead:{writebackStatus:{in:['PENDING','ERROR']}}},select:{leadId:true}})).map(feedback=>feedback.leadId));
  const receipts=await tx.message.findMany({where:{leadId:{in:candidateIds},OR:[{uncertain:true},{notificationUncertain:true},{executiveNotificationUncertain:true},{status:{in:SUCCESSFUL_SEND_STATUSES},lead:{writebackStatus:{in:['PENDING','ERROR']}}}]},select:{leadId:true,uncertain:true,notificationUncertain:true,executiveNotificationUncertain:true,assignment:{select:{generation:true}}}});
  for(const receipt of receipts){
    const lead=candidates.find(lead=>lead.id===receipt.leadId)!;
    if(receipt.uncertain||receipt.notificationUncertain||receipt.executiveNotificationUncertain||receipt.assignment.generation>=deliveryGeneration(lead.managedSnapshot))protectedLeads.add(receipt.leadId);
  }
  const unsent=candidates.filter(lead=>!protectedLeads.has(lead.id));
  const ids=unsent.map(lead=>lead.id);
  if(!ids.length)return 0;
  const messages=await tx.message.findMany({where:{leadId:{in:ids}},select:{id:true}});
  await tx.feedbackLink.updateMany({where:{sheetId:sheet.id,sourceHash:{in:unsent.map(lead=>hash(lead.stableSourceId))}},data:{revokedAt:new Date()}});
  await tx.job.updateMany({where:{status:{in:['PENDING','DEAD']},OR:[{type:{in:['ASSIGN','WRITEBACK']},entityId:{in:ids}},{type:{in:['SEND','NOTIFY']},entityId:{in:messages.map(message=>message.id)}}]},data:{status:'COMPLETED',lockedAt:null,lockToken:null,error:null}});
  await tx.message.updateMany({where:{leadId:{in:ids},status:'QUEUED'},data:{status:'CANCELLED',failureReason:'Recipients saved; restarting from current unsent sheet rows'}});
  await tx.message.updateMany({where:{leadId:{in:ids},notificationStatus:{in:['WAITING','QUEUED']}},data:{notificationStatus:'CANCELLED',notificationFailureReason:null}});
  await tx.message.updateMany({where:{leadId:{in:ids},executiveNotificationStatus:{in:['WAITING','QUEUED']}},data:{executiveNotificationStatus:'CANCELLED',executiveNotificationFailureReason:null}});
  await tx.feedbackToken.updateMany({where:{assignment:{leadId:{in:ids},active:true}},data:{revokedAt:new Date()}});
  await tx.assignment.updateMany({where:{leadId:{in:ids},active:true},data:{active:false}});
  await tx.followup.updateMany({where:{leadId:{in:ids},status:'PENDING'},data:{status:'CANCELLED'}});
  const startedAt=Date.now();
  for(const [position,lead] of unsent.entries()){
    const row=byId.get(lead.stableSourceId)!;
    const generation=Math.max(0,...lead.assignments.map(assignment=>assignment.generation))+1;
    const snapshot={...((lead.managedSnapshot||{}) as Record<string,string>),sentStatus:row.values.sentStatus||'',sharedTo:row.values.sharedTo||'',__sourceSent:'0',__deliveryGeneration:String(generation)};
    await tx.lead.update({where:{id:lead.id},data:{managedSnapshot:snapshot,writebackStatus:'SYNCED',version:{increment:1}}});
    await tx.job.create({data:{organizationId:sheet.organizationId,type:'ASSIGN',entityId:lead.id,key:`simple:assign:${lead.id}:${opaqueToken()}`,runAt:new Date(startedAt+position)}});
  }
  return unsent.length;
}
export async function synchronizeSheet(id:string, provider?:SheetProvider, options:{skipUnchanged?:boolean;refreshQueued?:boolean;queueAssignments?:boolean;recipientChangeRevision?:string}={}) {
  const sheet=await db.sheet.findUnique({where:{id}});
  if(!sheet||sheet.syncStatus==='DELETING'){sourceChecks.delete(id);invalidateTemporarySource(id);return {imported:0,checked:0};}
  const pending=readRecipientChange((await db.setting.findUnique({where:{key:recipientChangeKey(id)}}))?.value);
  if(pending&&pending.revision!==options.recipientChangeRevision||options.recipientChangeRevision&&pending?.revision!==options.recipientChangeRevision)return {imported:0,checked:0};
  const temporary=temporaryLeadStorage(sheet);
  if(!options.skipUnchanged&&!((await db.sheet.updateMany({where:{id,syncStatus:{not:'DELETING'}},data:{syncStatus:'SYNCING',lastSyncError:null}})).count))return {imported:0,checked:0};
  try {
    const rows=await (provider||sheetProvider(sheet)).read(sheet);
    await assertSheetWork(id);
    cacheTemporarySource(sheet,rows);
    const sourceSummary={total:rows.length,sent:rows.filter(row=>sheetSaysSent(row.values.sentStatus)).length};
    const contentHash=options.skipUnchanged?hash(JSON.stringify([sheet.createdAt,sheet.columnMapping,sheet.project,rows])):undefined;
    if(contentHash&&sourceChecks.get(id)===contentHash){
      await db.sheet.update({where:{id},data:{syncStatus:'SYNCED',lastSyncAt:new Date(),lastImported:0,lastSyncError:null,...(temporary?{sourceSummary}:{})}});
      return {imported:0,checked:rows.length};
    }
    if(options.skipUnchanged)await db.sheet.update({where:{id},data:{syncStatus:'SYNCING',lastSyncError:null}});
    // Fetch source identities in bounded batches rather than one round trip per row.
    const identities=rows.filter(row=>!temporary||!sheetSaysSent(row.values.sentStatus)).map(row=>row.stableId);
    const existingRows=[];
    for(let offset=0;offset<identities.length;offset+=500)existingRows.push(...await db.lead.findMany({
      where:{sheetId:id,stableSourceId:{in:identities.slice(offset,offset+500)}},
      select:{id:true,stableSourceId:true,redactedAt:true,sourceFingerprint:true,sourceRow:true,metadataId:true,sourceDeleted:true,managedSnapshot:true,status:true,lastFeedback:true,mobile:true},
    }));
    const existingById=new Map(existingRows.map(lead=>[lead.stableSourceId,lead]));
    const completedLinks=temporary&&options.queueAssignments!==false&&identities.length?await db.feedbackLink.findMany({where:{sheetId:id,sourceHash:{in:identities.map(id=>hash(id))},expiresAt:{gt:new Date()},revokedAt:null},select:{sourceHash:true}}):[];
    const linkedSources=new Set(completedLinks.map(link=>link.sourceHash));
    const seen=new Set<string>();let imported=0;
    for(const row of rows) {
      if(seen.has(row.stableId))throw new AppError(409,'Duplicate source Lead IDs detected');
      seen.add(row.stableId);
      const parsed=phoneSchema.safeParse(row.values.mobile);
      const mobile=parsed.success?parsed.data:row.values.mobile;
      const fingerprint=hash(JSON.stringify([sourceFingerprint(row.values),row.questions||[]]));
      const existing=existingById.get(row.stableId);
      if(existing?.redactedAt)continue;
      const sourceSent=(sheet.connectionType.startsWith('SIMPLE_')||temporary)&&sheetSaysSent(row.values.sentStatus);
      // Confirmed rows stay in Sheets. A live link also prevents a cleared Sent
      // marker from resending until recipients are explicitly saved again.
      if(temporary&&!existing&&(sourceSent||!parsed.success||linkedSources.has(hash(row.stableId))))continue;
      const date=row.values.leadDate?new Date(row.values.leadDate):new Date();
      const data={customerName:row.values.customerName||'Unnamed lead',mobile,email:row.values.email||null,project:row.values.project||sheet.project,location:row.values.location||null,budget:row.values.budget||null,source:row.values.source||null,requirement:row.values.requirement||null,sourceRow:row.row,metadataId:row.metadataId||null,sourceFingerprint:fingerprint,sourceData:{questions:row.questions||[]},sourceDeleted:false};
      if(!existing) {
        await transaction(async tx=>{
          // A real parent write serializes new children with sheet deletion on
          // MongoDB too, where relations do not supply foreign-key protection.
          await lockSheetWork(tx,id);
          const publicSheet=['SIMPLE_PUBLIC','SIMPLE_GOOGLE','SIMPLE_APPS_SCRIPT'].includes(sheet.connectionType);
          const managedSnapshot={...Object.fromEntries(Object.keys(MANAGED_FIELDS).map(k=>[k,row.values[k]||''])),...(publicSheet?{__publicFeedbackInitialized:'1'}:{})};
          const lead=await tx.lead.upsert({where:{sheetId_stableSourceId:{sheetId:id,stableSourceId:row.stableId}},create:{...data,managedSnapshot,...(publicSheet?{status:row.values.status||'New',lastFeedback:row.values.feedback||null}:{}),sheetId:id,stableSourceId:row.stableId,leadDate:Number.isNaN(date.getTime())?new Date():date},update:{...data}});
          if(sourceSent)await rememberSheetSent(tx,lead.id,row.values);
          else if(parsed.success){if(options.queueAssignments!==false)await enqueue(tx,'ASSIGN',lead.id,`assign:${lead.id}`);}
          else await tx.syncLog.create({data:{sheetId:id,operation:'VALIDATION',status:'WARNING',details:`Row ${row.row} has an invalid phone number; automatic assignment paused.`}});
        });
        imported++;
      } else {
        const snapshot=(existing.managedSnapshot||{}) as Record<string,string>;
        if(temporary&&snapshot.__temporaryFeedback==='1')continue;
        // Adopt pre-existing public-sheet output values once when upgrading from
        // the read-only sender. Subsequent external edits remain conflicts.
        const initialize=['SIMPLE_PUBLIC','SIMPLE_GOOGLE','SIMPLE_APPS_SCRIPT'].includes(sheet.connectionType)&&!snapshot.__publicFeedbackInitialized;
        const hasFeedback=initialize?await db.feedback.count({where:{leadId:existing.id}}):0;
        const baseline=initialize?{managedSnapshot:{...snapshot,status:row.values.status||'',assignedEmployee:row.values.assignedEmployee||'',sentStatus:row.values.sentStatus||'',sharedTo:row.values.sharedTo||'',feedback:row.values.feedback||'',__publicFeedbackInitialized:'1'},...(!hasFeedback?{status:row.values.status||existing.status,lastFeedback:row.values.feedback||existing.lastFeedback}:{}),version:{increment:1}}:{};
        // A connector can fill a row in stages. Queue it when its phone first
        // becomes valid, retaining the stable Meta lead ID and job deduplication.
        if(parsed.success&&!phoneSchema.safeParse(existing.mobile).success){
          await transaction(async tx=>{
            await tx.lead.update({where:{id:existing.id},data:{...data,...baseline}});
            if(options.queueAssignments!==false&&!sourceSent&&!sheetAlreadySent(snapshot))await enqueue(tx,'ASSIGN',existing.id,`assign:${existing.id}`);
          });
        }else if(initialize||existing.sourceFingerprint!==fingerprint||existing.sourceRow!==row.row||existing.metadataId!==(row.metadataId||null)||existing.sourceDeleted){
          await db.lead.update({where:{id:existing.id},data:{...(existing.sourceFingerprint!==fingerprint?data:{sourceRow:row.row,metadataId:row.metadataId||null,sourceDeleted:false}),...baseline}});
        }
        if(sourceSent&&(snapshot.__sourceSent!=='1'||snapshot.sentStatus!==row.values.sentStatus||snapshot.sharedTo!==(row.values.sharedTo||'')))await transaction(tx=>rememberSheetSent(tx,existing.id,row.values));
      }
    }
    await db.lead.updateMany({where:{sheetId:id,sourceDeleted:false,stableSourceId:{notIn:[...seen]}},data:{sourceDeleted:true}});
    // The send path refreshes each queued body just before submission. Rebuilding
    // the whole outbox on every poll delays the first new lead and repeats work.
    if(options.refreshQueued!==false&&sheet.connectionType.startsWith('SIMPLE_'))await refreshSimpleQueuedMessages(id);
    await transaction(async tx=>{
      await lockSheetWork(tx,id);
      const live=await tx.sheet.updateMany({where:{id,syncStatus:{not:'DELETING'}},data:{syncStatus:'SYNCED',lastSyncAt:new Date(),lastImported:imported,lastSyncError:null,...(temporary?{sourceSummary}:{})}});
      if(!live.count)throw cancelledSheetWork();
      if(!temporary)await tx.syncLog.create({data:{sheetId:id,operation:'IMPORT',status:'SUCCESS',details:`Imported ${imported} new leads; checked ${rows.length} source rows.`}});
    });
    if(temporary)for(const row of rows){const existing=existingById.get(row.stableId);if(existing&&sheetSaysSent(row.values.sentStatus))await purgeCompletedLead(existing.id,row);}
    if(contentHash)sourceChecks.set(id,contentHash);
    return {imported,checked:rows.length};
  } catch(error) {
    sourceChecks.delete(id);
    invalidateTemporarySource(id);
    if(error instanceof AppError&&error.code==='WORK_CANCELLED'||!await db.sheet.findUnique({where:{id},select:{id:true}}))return {imported:0,checked:0};
    const message=error instanceof AppError?error.message:'Synchronization failed. Check credentials, source permissions, and API availability.';
    await transaction(async tx=>{
      await lockSheetWork(tx,id);
      const live=await tx.sheet.updateMany({where:{id,syncStatus:{not:'DELETING'}},data:{syncStatus:'ERROR',lastSyncError:message}});
      if(live.count)await tx.syncLog.create({data:{sheetId:id,operation:'IMPORT',status:'ERROR',details:message}});
    });
    throw error;
  }
}
function templateBody(template:string, values:Record<string,string>) {
  return template.split('\n').map(line=>line.replace(/\{\{\s*(\w+)\s*\}\}/g,(_,v)=>values[v]||'')).filter(line=>!/^\*[^*]+:\*\s*$/.test(line)).join('\n');
}
export async function assignLead(leadId:string, employeeId?:string, userId?:string, reassign=false) {
  return transaction(async tx=>{
    const identity=await tx.lead.findUnique({where:{id:leadId},select:{sheetId:true}});
    if(!identity)return {assigned:false,reason:'Sheet work cancelled'};
    await lockSheetWork(tx,identity.sheetId);
    if(await pendingRecipientChange(tx,identity.sheetId))return {assigned:false,reason:'Recipients are being updated'};
    const lead=await tx.lead.findUnique({where:{id:leadId},include:{sheet:{include:{rule:{include:{recipients:{orderBy:{position:'asc'},include:{employee:true}},sender:true}}}},assignments:{where:{active:true}}}});
    if(!lead)return {assigned:false,reason:'Sheet work cancelled'};
    const rule=lead.sheet.rule;
    const simple=lead.sheet.connectionType.startsWith('SIMPLE_');
    if(!rule)throw new AppError(400,'Configure distribution settings first');
    if((rule.sender&&rule.sender.organizationId!==lead.sheet.organizationId)||rule.recipients.some(r=>r.employee.organizationId!==lead.sheet.organizationId))throw new AppError(403,'Sender and recipients must belong to this organisation');
    if(lead.sourceDeleted||lead.redactedAt)throw new AppError(409,'This lead is no longer available for assignment');
    if(simple&&(sheetAlreadySent(lead.managedSnapshot)||await hasSubmittedLead(tx,leadId,lead.managedSnapshot))){await cancelQueuedLeadMessages(tx,leadId);return {assigned:false,reason:'Already sent'};}
    if(simple&&await tx.message.findFirst({where:{leadId,status:'PROCESSING'},select:{id:true}}))return {assigned:false,reason:'Delivery in progress'};
    if(lead.assignments.length && !reassign)return {assigned:false,reason:'Already assigned'};
    if(!rule.enabled && !employeeId)return {assigned:false,reason:'Distribution paused'};
    if(!employeeId && rule.mode==='MANUAL')return {assigned:false,reason:'Manual assignment required'};
    phoneSchema.parse(lead.mobile);
    const istDay=new Date(Date.now()+330*60000);istDay.setUTCHours(0,0,0,0);
    const day=new Date(istDay.getTime()-330*60000);
    const candidates=await Promise.all(rule.recipients.map(async r=>({id:r.employeeId,weight:r.weight,active:r.employee.active,capacity:simple?Number.MAX_SAFE_INTEGER:r.employee.capacity,dailyLimit:simple?Number.MAX_SAFE_INTEGER:r.employee.dailyLimit,daily:simple?0:await tx.assignment.count({where:{employeeId:r.employeeId,isPrimary:true,assignedAt:{gte:day}}}),pending:simple?0:await tx.assignment.count({where:{employeeId:r.employeeId,isPrimary:true,active:true,lead:{status:{notIn:CLOSED}}}})})));
    const chosen=employeeId?{owner:employeeId,notify:[employeeId],cursor:rule.cursor}:chooseRecipients(rule.mode,candidates,rule.cursor);
    if(!chosen)return {assigned:false,reason:'No employee has available capacity'};
    const owner=candidates.find(c=>c.id===chosen.owner);
    if(!owner?.active)throw new AppError(400,'Select an active, authorized recipient from this sheet');
    if(employeeId && (owner.daily>=owner.dailyLimit || owner.pending>=owner.capacity))throw new AppError(409,'The employee has reached their assignment limit');
    if(reassign) {
      await tx.feedbackToken.updateMany({where:{assignment:{leadId,active:true}},data:{revokedAt:new Date()}});
      await tx.assignment.updateMany({where:{leadId,active:true},data:{active:false}});
      await tx.message.updateMany({where:{leadId,status:'QUEUED'},data:{status:'CANCELLED',failureReason:'Lead reassigned before submission'}});
      await tx.followup.updateMany({where:{leadId,status:'PENDING'},data:{status:'CANCELLED'}});
    }
    const generation=(await tx.assignment.aggregate({where:{leadId},_max:{generation:true}}))._max.generation||0;
    for(const recipient of chosen.notify) {
      const employee=rule.recipients.find(r=>r.employeeId===recipient)!.employee;
      const assignment=await tx.assignment.create({data:{leadId,employeeId:recipient,assignedBy:userId,isPrimary:recipient===chosen.owner,generation:generation+1}});
      const sendFeedbackLink=!simple||lead.sheet.sendFeedbackLink!==false;
      const raw=assignment.isPrimary&&sendFeedbackLink?shortFeedbackToken():undefined;
      // Notification-only recipients get no editable bearer link.
      const feedbackLink=sendFeedbackLink?(assignment.isPrimary?`${simple?await feedbackBaseURL(tx,true):appUrl()}/f/${raw}`:'The accountable lead owner will submit feedback.'):undefined;
      if(raw)await tx.feedbackToken.create({data:{assignmentId:assignment.id,tokenHash:hash(raw),expiresAt:new Date(Date.now()+30*86400000)}});
      if(rule.senderId) {
        const body=simple?simpleLeadMessage(lead,lead.sheet.project,feedbackLink):templateBody(rule.template||DEFAULT_TEMPLATE,{customer_name:lead.customerName,mobile_number:lead.mobile,project_name:lead.project,location:lead.location||'',budget:lead.budget||'',lead_source:lead.source||'',assigned_employee:rule.recipients.find(r=>r.employeeId===chosen.owner)!.employee.name,lead_date:lead.leadDate.toLocaleString('en-IN',{timeZone:'Asia/Kolkata'}),feedback_link:feedbackLink||''});
        const message=await tx.message.create({data:{idempotencyKey:`assignment:${assignment.id}`,leadId,assignmentId:assignment.id,senderId:rule.senderId,recipient:employee.phone,encryptedBody:encrypt(body)}});
        await enqueue(tx,'SEND',message.id,`send:${message.id}`);
      }
    }
    await tx.distributionRule.update({where:{id:rule.id},data:{cursor:chosen.cursor}});
    // Simple sheets record actual sends after provider acceptance, not a
    // recipient selection that may still be queued or fail later.
    const needsWriteback=!simple;
    const updated=await tx.lead.update({where:{id:leadId},data:{version:{increment:1},writebackStatus:needsWriteback?'PENDING':'SYNCED'}});
    if(needsWriteback)await enqueue(tx,'WRITEBACK',leadId,`writeback:assignment:${leadId}:${updated.version}`);
    await tx.auditLog.create({data:{userId,action:reassign?'REASSIGN':'ASSIGN',entityType:'lead',entityId:leadId}});
    return {assigned:true,owner:chosen.owner};
  });
}
export async function refreshSimpleQueuedMessages(sheetId:string,messageId?:string,requireOnline=false){
  const queued=await db.message.findMany({where:{...(messageId?{id:messageId}:{}),lead:{sheetId},status:'QUEUED',assignment:{active:true}},select:{id:true}});
  for(const message of queued)await transaction(async tx=>{
    const current=await tx.message.findUnique({where:{id:message.id},include:{assignment:true,lead:{include:{sheet:true}}}});
    if(!current||current.status!=='QUEUED'||!current.assignment.active)return;
    if(current.lead.sheet.sendFeedbackLink===false){
      const body=simpleLeadMessage(current.lead,current.lead.sheet.project);
      if(body!==decrypt(current.encryptedBody))await tx.message.updateMany({where:{id:current.id,status:'QUEUED'},data:{encryptedBody:encrypt(body)}});
      return;
    }
    if(!current.assignment.isPrimary){
      const body=simpleLeadMessage(current.lead,current.lead.sheet.project,'The accountable lead owner will submit feedback.');
      if(body!==decrypt(current.encryptedBody))await tx.message.updateMany({where:{id:current.id,status:'QUEUED'},data:{encryptedBody:encrypt(body)}});
      return;
    }
    let token=decrypt(current.encryptedBody).match(/\/(?:f|feedback)\/([\w.-]+)/)?.[1];
    const saved=token?await tx.feedbackToken.findUnique({where:{tokenHash:hash(token)}}):null;
    if(!saved||token?.length!==22||saved.assignmentId!==current.assignmentId||saved.revokedAt||saved.expiresAt<new Date()){
      // Take a real write on the message before creating its token, so an
      // immediate sheet delete cannot leave a token for a removed assignment.
      const live=await tx.message.updateMany({where:{id:current.id,status:'QUEUED'},data:{encryptedBody:encrypt(decrypt(current.encryptedBody))}});
      if(!live.count)return;
      token=shortFeedbackToken();await tx.feedbackToken.create({data:{assignmentId:current.assignmentId,tokenHash:hash(token),expiresAt:saved&&!saved.revokedAt&&saved.expiresAt>new Date()?saved.expiresAt:new Date(Date.now()+30*86400000)}});
    }
    const body=simpleLeadMessage(current.lead,current.lead.sheet.project,`${await feedbackBaseURL(tx,requireOnline)}/f/${token}`);
    if(body!==decrypt(current.encryptedBody))await tx.message.updateMany({where:{id:current.id,status:'QUEUED'},data:{encryptedBody:encrypt(body)}});
  });
}
export async function getFeedbackAccess(token:string) {
  if(!/^[\w-]{22}$/.test(token)&&(token.length<30||token.length>100||!verifyFeedbackSignature(token)))throw new AppError(404,'Feedback link not found');
  const record=await db.feedbackToken.findUnique({where:{tokenHash:hash(token)},include:{assignment:{include:{employee:true,lead:{include:{sheet:{select:{name:true,project:true,id:true,connectionType:true,worksheetName:true,organizationId:true}}}}}}}});
  if(!record){const link=await temporaryFeedbackLink(token);if(link)return readTemporaryFeedback(link);}
  if(!record||record.revokedAt||record.expiresAt<new Date()||!record.assignment.active||!record.assignment.isPrimary)throw new AppError(410,'This feedback link has expired or been revoked. Ask your manager for a new link.');
  if(((record.assignment.lead.managedSnapshot||{}) as Record<string,string>).__needsHydration==='1'){
    const link=await temporaryFeedbackLink(token);
    if(link){const access=await readTemporaryFeedback(link,false);const queued=record.assignment.lead;return {...access,assignment:{...access.assignment,lead:{...access.assignment.lead,status:queued.status,lastFeedback:queued.lastFeedback,version:queued.version,updatedAt:queued.updatedAt,writebackStatus:queued.writebackStatus}}};}
  }
  return record;
}
export async function allowedStatuses(sheetId:string) {
  const sheet=await db.sheet.findUniqueOrThrow({where:{id:sheetId},select:{organizationId:true}});
  const setting=await db.setting.findFirst({where:{key:`statuses:${sheetId}`}})||await db.setting.findFirst({where:{key:organizationSettingKey(sheet.organizationId,'statuses')}});
  return setting?setting.value as string[]:STATUSES;
}
export async function saveFeedback(assignmentId:string,input:unknown,actorId?:string,tokenId?:string,client?:Prisma.TransactionClient) {
  const data=feedbackSchema.parse(input);
  const persist=async(tx:Prisma.TransactionClient)=>{
    const assignment=await tx.assignment.findUniqueOrThrow({where:{id:assignmentId},include:{lead:{include:{sheet:{select:{organizationId:true}}}}}});
    if(!assignment.active||!assignment.isPrimary)throw new AppError(403,'This assignment is no longer the accountable owner');
    if(tokenId){const token=await tx.feedbackToken.findUnique({where:{id:tokenId}});if(!token||token.assignmentId!==assignmentId||token.revokedAt||token.expiresAt<new Date())throw new AppError(410,'Feedback access expired');}
    const setting=await tx.setting.findUnique({where:{key:`statuses:${assignment.lead.sheetId}`}})||await tx.setting.findUnique({where:{key:organizationSettingKey(assignment.lead.sheet.organizationId,'statuses')}});
    if(data.status!==assignment.lead.status&&!STATUSES.includes(data.status)&&!(setting?.value as string[]||[]).includes(data.status))throw new AppError(400,'Select a configured lead status');
    const followup=data.nextFollowupAt?new Date(data.nextFollowupAt):null;
    const updated=await tx.lead.updateMany({where:{id:assignment.leadId,version:data.version},data:{status:data.status,lastFeedback:data.remarks,interest:data.interest,nextFollowupAt:followup,lastContactAt:new Date(),version:{increment:1},writebackStatus:'PENDING'}});
    if(!updated.count)throw new AppError(409,'Another update was saved. Refresh this lead before submitting again.','VERSION_CONFLICT');
    const feedback=await tx.feedback.create({data:{leadId:assignment.leadId,assignmentId,employeeId:assignment.employeeId,status:data.status,remarks:data.remarks,interest:data.interest,callOutcome:data.callOutcome,contactMethod:data.contactMethod,siteVisitAt:data.siteVisitAt?new Date(data.siteVisitAt):null,expectedBudget:data.expectedBudget,nextFollowupAt:followup}});
    await tx.followup.updateMany({where:{leadId:assignment.leadId,status:'PENDING'},data:{status:'SUPERSEDED'}});
    if(followup)await tx.followup.create({data:{leadId:assignment.leadId,employeeId:assignment.employeeId,scheduledAt:followup,notes:data.remarks}});
    await enqueue(tx,'WRITEBACK',assignment.leadId,`writeback:feedback:${feedback.id}`);
    await tx.auditLog.create({data:{userId:actorId,action:'FEEDBACK_SUBMITTED',entityType:'lead',entityId:assignment.leadId}});
    return feedback;
  };
  return client?persist(client):transaction(persist);
}
export async function writebackLead(id:string, provider?:SheetProvider,options:{deliveryOnly?:boolean}={}) {
  try{await hydrateTemporaryFeedback(id,provider);}catch(error){
    const failed=await db.lead.findUnique({where:{id},select:{sheetId:true}});
    if(!failed||error instanceof AppError&&error.code==='WORK_CANCELLED')return;
    await transaction(async tx=>{
      await lockSheetWork(tx,failed.sheetId);
      const live=await tx.lead.updateMany({where:{id},data:{writebackStatus:'ERROR'}});
      if(live.count)await tx.syncLog.create({data:{sheetId:failed.sheetId,operation:'WRITEBACK',status:'ERROR',details:error instanceof AppError?error.message:'Sheet identity verification is unavailable; feedback remains queued.'}});
    });
    throw error;
  }
  const startedAt=new Date();
  const lead=await db.lead.findUnique({where:{id},include:{sheet:true,assignments:{where:{active:true,isPrimary:true},include:{employee:true}},messages:{orderBy:{queuedAt:'desc'},include:{assignment:{include:{employee:true}}}}}});
  if(!lead)return;
  const owner=lead.assignments[0]?.employee;
  const messages=currentDeliveryMessages(lead.messages,lead.sheet.connectionType.startsWith('SIMPLE_')?lead.managedSnapshot:undefined);
  const message=messages[0];
  if(lead.redactedAt)return;
  const simple=lead.sheet.connectionType.startsWith('SIMPLE_');
  const delivery=deliveryValues(messages,simple?lead.managedSnapshot:undefined);
  // Delivery jobs also repair the latest submitted feedback. Otherwise an old
  // delivery job can mark a lead SYNCED while its feedback is still missing.
  const values:Record<string,string>=simple?{...delivery,...(lead.lastFeedback?{status:lead.status,feedback:lead.lastFeedback}: {})}:options.deliveryOnly?delivery:{assignedEmployee:owner?.name||'',assignedPhone:owner?.phone||'',status:lead.status,feedback:lead.lastFeedback||'',nextFollowupAt:lead.nextFollowupAt?.toISOString()||'',lastContactAt:lead.lastContactAt?.toISOString()||'',updatedAt:lead.updatedAt.toISOString(),updatedBy:owner?.name||'',...delivery,sentAt:message?.submittedAt?.toISOString()||'',deliveryStatus:message && ['SENT','DELIVERED','READ'].includes(message.status)?message.status:'Unconfirmed'};
  try {
    await assertSheetWork(lead.sheetId,id);
    const observed=await (provider||sheetProvider(lead.sheet)).write(lead.sheet,lead.stableSourceId,lead.metadataId,values);
    const snapshot={...(lead.managedSnapshot as Record<string,string>||{}),...observed,...values,...(simple&&(observed||Object.hasOwn(values,'status'))?{__publicOutputV2:'1'}:{})};
    const updated=await transaction(async tx=>{
      await lockSheetWork(tx,lead.sheetId);
      if(!await tx.lead.findUnique({where:{id},select:{id:true}}))return null;
      const updated=await tx.lead.updateMany({where:{id,version:lead.version},data:{writebackStatus:'SYNCED',managedSnapshot:snapshot}});
      if(!updated.count){
        const live=await tx.lead.updateMany({where:{id},data:{managedSnapshot:snapshot}});
        if(!live.count)return null;
        await enqueue(tx,'WRITEBACK',id,`writeback:repair:${id}:${opaqueToken()}`);
      }
      if(temporaryLeadStorage(lead.sheet))await tx.feedbackLink.updateMany({where:{leadId:id},data:{outputHash:sheetOutputHash(snapshot)}});
      const sent=messages.filter(message=>!message.uncertain&&SUCCESSFUL_SEND_STATUSES.includes(message.status));
      await queueLeadSentNotifications(tx,sent.map(message=>message.id),lead.sheet.organizationId);
      if(!temporaryLeadStorage(lead.sheet))await tx.syncLog.create({data:{sheetId:lead.sheetId,operation:'WRITEBACK',status:'SUCCESS',details:`Managed fields synchronized for lead ${id}.`}});
      return updated;
    });
    if(!updated){invalidateTemporarySource(lead.sheetId);return;}
    if(updated.count&&(simple||!options.deliveryOnly))await db.job.updateMany({where:{type:'WRITEBACK',entityId:id,status:{in:['PENDING','DEAD']},createdAt:{lte:startedAt}},data:{status:'COMPLETED',error:null,lockedAt:null,lockToken:null}});
    invalidateTemporarySource(lead.sheetId);
    await purgeCompletedLead(id);
  }catch(error){
    invalidateTemporarySource(lead.sheetId);
    if(error instanceof AppError&&error.code==='WORK_CANCELLED'||!await db.lead.findUnique({where:{id},select:{id:true}}))return;
    await transaction(async tx=>{
      await lockSheetWork(tx,lead.sheetId);
      const live=await tx.lead.updateMany({where:{id},data:{writebackStatus:'ERROR'}});
      if(live.count)await tx.syncLog.create({data:{sheetId:lead.sheetId,operation:'WRITEBACK',status:'ERROR',details:error instanceof AppError?error.message:'Google writeback unavailable; feedback remains saved in the database.'}});
    });
    throw error;
  }
}
export async function dispatchMessage(id:string, providerOverride?:WhatsAppProvider,sourceProvider?:SheetProvider) {
  const message=await db.message.findUnique({where:{id},include:{sender:true,assignment:{include:{employee:true}},lead:{include:{sheet:{include:{rule:true}}}}}});
  if(!message||message.status!=='QUEUED')return;
  if(message.sender.organizationId!==message.lead.sheet.organizationId||message.assignment.employee.organizationId!==message.lead.sheet.organizationId)throw new AppError(403,'Message connections must belong to this organisation');
  const simple=message.lead.sheet.connectionType.startsWith('SIMPLE_');
  if(simple&&readRecipientChange((await db.setting.findUnique({where:{key:recipientChangeKey(message.lead.sheetId)}}))?.value))return;
  if(simple&&await transaction(async tx=>{
    const lead=await tx.lead.findUnique({where:{id:message.leadId},select:{managedSnapshot:true}});
    if(!lead)return true;
    if(!sheetAlreadySent(lead.managedSnapshot)&&!await hasSubmittedLead(tx,message.leadId,lead.managedSnapshot))return false;
    await cancelQueuedLeadMessages(tx,message.leadId);return true;
  }))return;
  if(message.lead.sheet.connectionType.startsWith('SIMPLE_')&&!message.lead.sheet.rule?.enabled)throw new AppError(409,'Automatic sending is paused','PAUSED');
  if(!message.assignment.active||!message.assignment.employee.active){await db.message.updateMany({where:{id,status:'QUEUED'},data:{status:'CANCELLED',failureReason:'Recipient or assignment is inactive'}});return;}
  if(message.sender.status!=='CONNECTED')throw new AppError(409,'Sender disconnected; outgoing jobs remain queued','DISCONNECTED');
  if(simple&&(!isDemo()||sourceProvider)){
    const rows=await (sourceProvider||sheetProvider(message.lead.sheet)).read(message.lead.sheet);
    if(!await db.message.findUnique({where:{id},select:{id:true}})){invalidateTemporarySource(message.lead.sheetId);return;}
    const matches=rows.filter(row=>row.stableId===message.lead.stableSourceId);
    if(matches.length!==1)throw new AppError(409,'The original lead row is missing or duplicated. Sending is held for review.','SYNC_CONFLICT');
    if(sheetSaysSent(matches[0].values.sentStatus)){
      await transaction(async tx=>{
        await lockSheetWork(tx,message.lead.sheetId);
        if(await pendingRecipientChange(tx,message.lead.sheetId))return;
        const current=await tx.message.findUnique({where:{id},include:{assignment:true}});
        if(current?.status==='QUEUED'&&current.assignment.active)await rememberSheetSent(tx,message.leadId,matches[0].values);
      });
      return;
    }
  }
  if(simple)await refreshSimpleQueuedMessages(message.lead.sheetId,id,true);
  const notificationPhone=message.lead.sheet.rule?.notificationPhone||null;
  const executiveNotificationPhone=message.lead.sheet.rule?.executiveNotificationPhone||null;
  const claimData={status:'PROCESSING',attemptCount:{increment:1},lastAttemptAt:new Date(),notificationPhone,executiveNotificationPhone,notificationName:notificationPhone||executiveNotificationPhone?message.assignment.employee.name:null,notificationStatus:notificationPhone||executiveNotificationPhone?'WAITING':null,executiveNotificationStatus:executiveNotificationPhone?'WAITING':null};
  const claimed=simple?await transaction(async tx=>{
    await lockSheetWork(tx,message.lead.sheetId);
    if(await pendingRecipientChange(tx,message.lead.sheetId))return {count:0};
    const lead=await tx.lead.findUnique({where:{id:message.leadId},select:{managedSnapshot:true}});
    if(!lead)return {count:0};
    if(sheetAlreadySent(lead.managedSnapshot)||await hasSubmittedLead(tx,message.leadId,lead.managedSnapshot)){await cancelQueuedLeadMessages(tx,message.leadId);return {count:0};}
    if(await tx.message.findFirst({where:{leadId:message.leadId,id:{not:id},status:'PROCESSING'},select:{id:true}})){await cancelQueuedLeadMessages(tx,message.leadId,'A delivery for this lead is already in progress; duplicate sending prevented.');return {count:0};}
    // Both competing send claims write the lead, so MongoDB/SQLite serializes
    // them before either can submit a second message for the same lead.
    await tx.lead.update({where:{id:message.leadId},data:{version:{increment:1}}});
    return tx.message.updateMany({where:{id,status:'QUEUED',assignment:{active:true}},data:claimData});
  }):await db.message.updateMany({where:{id,status:'QUEUED'},data:claimData});
  if(!claimed.count)return;
  const current=await db.message.findUnique({where:{id}});if(!current){invalidateTemporarySource(message.lead.sheetId);return;}
  const body=decrypt(current.encryptedBody);
  const rule=message.lead.sheet.rule;
  // Meta approved template body parameter order is documented in README.
  const parameters=[message.lead.customerName,message.lead.mobile,message.lead.project,message.assignment.employee.name,body.match(/https?:\/\/\S+\/(?:f|feedback)\/\S+/)?.[0]||'Notification only'];
  try {
    const result=await (providerOverride||whatsappProvider(message.sender)).sendMessage({to:message.recipient,body,template:rule?.metaTemplate,language:rule?.metaLanguage,parameters,messageId:message.id});
    await transaction(async tx=>{const live=await tx.message.updateMany({where:{id},data:{status:result.status,providerMessageId:result.id,submittedAt:new Date(),uncertain:false,failureReason:null}});if(live.count)await queueDeliveryWriteback(tx,message,`submitted:${message.attemptCount+1}`);});
  } catch(error) {
    if(error instanceof AppError&&error.code==='WORK_CANCELLED'){
      await db.message.updateMany({where:{id,status:'PROCESSING'},data:{status:'CANCELLED',failureReason:error.message}});
      invalidateTemporarySource(message.lead.sheetId);return;
    }
    if(!await db.message.findUnique({where:{id},select:{id:true}})){invalidateTemporarySource(message.lead.sheetId);return;}
    if(error instanceof AppError&&error.code==='DISCONNECTED'){
      await db.message.updateMany({where:{id},data:{status:'QUEUED',failureReason:null}});throw error;
    }
    const uncertain=error instanceof UncertainDelivery || !(error instanceof AppError);
    await db.message.updateMany({where:{id},data:{status:'FAILED',failedAt:new Date(),uncertain,failureReason:uncertain?'Acceptance is uncertain. Verify with the sender before any manual resend.':(error as Error).message}});
    // Provider rejections and uncertain outcomes require explicit review; no blind retry.
  }
}
export async function retryMessage(id:string,userId:string) {
  const message=await db.message.findUniqueOrThrow({where:{id}});
  if(message.status!=='FAILED'||message.uncertain)throw new AppError(409,'Only confirmed failures are eligible for retry. Uncertain outcomes require provider reconciliation.');
  await transaction(async tx=>{await tx.message.update({where:{id},data:{status:'QUEUED',failureReason:null,failedAt:null}});await enqueue(tx,'SEND',id,`send:${id}:retry:${message.attemptCount}`);await tx.auditLog.create({data:{userId,action:'RETRY_NOTIFICATION',entityType:'message',entityId:id}});});
}
async function applyClaimedRecipientChange(job:Job,token:string,provider?:SheetProvider){
  const saved=readRecipientChange((await db.setting.findUnique({where:{key:recipientChangeKey(job.entityId)}}))?.value);
  if(!saved||job.key!==recipientChangeJobKey(job.entityId,saved.revision))return;
  const sheet=await db.sheet.findUnique({where:{id:job.entityId}});
  if(!sheet||sheet.syncStatus==='DELETING')return;
  const source=provider||sheetProvider(sheet);
  const rows=await source.read(sheet);
  if(!await db.job.findFirst({where:{id:job.id,status:'PROCESSING',lockToken:token},select:{id:true}}))return;
  const current=readRecipientChange((await db.setting.findUnique({where:{key:recipientChangeKey(sheet.id)}}))?.value);
  if(current?.revision!==saved.revision)return;
  await synchronizeSheet(sheet.id,{read:async()=>rows,write:source.write.bind(source)},{refreshQueued:false,queueAssignments:false,recipientChangeRevision:saved.revision});
  await transaction(async tx=>{
    await lockSheetWork(tx,sheet.id);
    const pending=await pendingRecipientChange(tx,sheet.id);
    if(pending?.revision!==saved.revision||!await tx.job.findFirst({where:{id:job.id,status:'PROCESSING',lockToken:token},select:{id:true}}))return;
    const account=await tx.sender.findFirst({where:{id:pending.senderId,organizationId:sheet.organizationId,provider:'WEB',status:'CONNECTED'}});
    if(!account)throw new AppError(409,'Recipients are saved. Reconnect the selected WhatsApp account to apply them.','DISCONNECTED');
    if(await sheetHasActiveDelivery(tx,sheet.id))throw new AppError(409,'Recipients are saved. The current lead is finishing before the remaining unsent rows are updated.','SHEET_BUSY');
    const requeued=await restartUnsentSheetLeads(tx,sheet,rows);
    const employees=[];
    for(const {name,phone}of pending.recipients)employees.push(await tx.employee.upsert({where:{organizationId_phone:{organizationId:sheet.organizationId,phone}},create:{name,phone,organizationId:sheet.organizationId,projects:[],dailyLimit:1000,capacity:10000},update:{active:true,name}}));
    const rule=await tx.distributionRule.findUniqueOrThrow({where:{sheetId:sheet.id}});
    await tx.ruleRecipient.deleteMany({where:{ruleId:rule.id}});
    await tx.distributionRule.update({where:{id:rule.id},data:{mode:'BATCH',senderId:account.id,enabled:pending.enabled,template:SIMPLE_TEMPLATE,...(pending.executiveNotificationPhone!==undefined?{executiveNotificationPhone:pending.executiveNotificationPhone||null}:{}),...(pending.notificationPhone!==undefined?{notificationPhone:pending.notificationPhone||null}:{}),cursor:0,recipients:{create:employees.map((employee,position)=>({employeeId:employee.id,position,weight:pending.recipients[position].leadCount}))}}});
    await tx.setting.delete({where:{key:recipientChangeKey(sheet.id)}});
    await tx.auditLog.create({data:{userId:pending.requestedBy,action:'APPLY_SAVED_RECIPIENTS',entityType:'sheet',entityId:sheet.id,metadata:{rechecked:rows.length,requeued}}});
  });
}
export async function processPendingRecipientChange(sheetId:string,provider?:SheetProvider){
  const pending=readRecipientChange((await db.setting.findUnique({where:{key:recipientChangeKey(sheetId)}}))?.value);
  if(!pending)return false;
  const job=await db.job.findUnique({where:{key:recipientChangeJobKey(sheetId,pending.revision)}});
  if(!job||job.status!=='PENDING')return false;
  await db.job.updateMany({where:{id:job.id,status:'PENDING'},data:{runAt:new Date(0)}});
  return processJob(job.id,undefined,undefined,provider);
}
export async function processJob(id:string, candidate?:Job,beforeNotificationSend?:()=>Promise<void>,sourceProvider?:SheetProvider) {
  const token=opaqueToken();
  const job=candidate||await db.job.findUnique({where:{id}});
  if(!job)return false;
  const lock={status:'PROCESSING',lockedAt:new Date(),lockToken:token};
  let deliveryOnly=job.key.startsWith('writeback:delivery:');
  let claimed:{count:number};
  try{
    claimed=['SYNC','RECIPIENTS','ASSIGN','WRITEBACK','SEND','NOTIFY'].includes(job.type)?await transaction(async tx=>{
      if(!await tx.job.findFirst({where:{id,status:'PENDING',runAt:{lte:new Date()}},select:{id:true}}))return {count:0};
      const sheetId=await jobSheetId(tx,job);
      if(sheetId){
        await lockSheetWork(tx,sheetId);
        const pending=await pendingRecipientChange(tx,sheetId);
        const applying=!!await tx.job.findFirst({where:{type:'RECIPIENTS',entityId:sheetId,status:'PROCESSING',id:{not:id}},select:{id:true}});
        if(job.type==='RECIPIENTS'&&(!pending||job.key!==recipientChangeJobKey(sheetId,pending.revision))){
          await tx.job.updateMany({where:{id,status:'PENDING'},data:{status:'COMPLETED',lockedAt:null,lockToken:null,error:null}});return {count:0};
        }
        if(pending&&(['ASSIGN','SEND','SYNC'].includes(job.type)||['WRITEBACK','NOTIFY'].includes(job.type)&&applying)||job.type==='RECIPIENTS'&&(applying||await sheetHasActiveDelivery(tx,sheetId))){
          await tx.job.updateMany({where:{id,status:'PENDING'},data:{runAt:new Date(Date.now()+recipientRetryMs)}});return {count:0};
        }
      }
      if(job.type==='WRITEBACK'){
        if(await tx.job.findFirst({where:{type:'WRITEBACK',entityId:job.entityId,status:'PROCESSING'},select:{id:true}}))return {count:0};
        const pending=await tx.job.findMany({where:{type:'WRITEBACK',entityId:job.entityId,status:'PENDING'},select:{key:true}});
        deliveryOnly=pending.every(item=>item.key.startsWith('writeback:delivery:'));
        return tx.job.updateMany({where:{type:'WRITEBACK',entityId:job.entityId,status:'PENDING'},data:lock});
      }
      return tx.job.updateMany({where:{id,status:'PENDING'},data:lock});
    }):await db.job.updateMany({where:{id,status:'PENDING',runAt:{lte:new Date()}},data:lock});
  }catch(error){if(error instanceof AppError&&error.code==='WORK_CANCELLED')return false;throw error;}
  if(!claimed.count)return false;
  const ownership=job.type==='WRITEBACK'?{type:'WRITEBACK',entityId:job.entityId,lockToken:token}:{id,lockToken:token};
  const heartbeat=job.type==='RECIPIENTS'?setInterval(()=>{void db.job.updateMany({where:{...ownership,status:'PROCESSING'},data:{lockedAt:new Date()}}).catch(()=>{});},10000):undefined;
  heartbeat?.unref();
  try {
    if(job.type==='RECIPIENTS')await applyClaimedRecipientChange(job,token,sourceProvider);
    else if(job.type==='SYNC')await synchronizeSheet(job.entityId,sourceProvider,{skipUnchanged:true,refreshQueued:false});
    else if(job.type==='ASSIGN'){
      const result=await assignLead(job.entityId);
      if(!result.assigned && result.reason==='No employee has available capacity')throw new AppError(409,result.reason,'CAPACITY');
    }
    else if(job.type==='WRITEBACK')await writebackLead(job.entityId,sourceProvider,{deliveryOnly});
    else if(job.type==='SEND')await dispatchMessage(job.entityId,undefined,sourceProvider);
    else if(job.type==='NOTIFY')await dispatchLeadSentNotification(job.entityId,undefined,beforeNotificationSend);
    else if(job.type==='TEST_FLOW')await dispatchTestLeadFlow(job.entityId,job.organizationId,undefined,async()=>{
      await db.job.updateMany({where:ownership,data:{lockedAt:new Date()}});
      await beforeNotificationSend?.();
    },token);
    else if(job.type==='WHATSAPP_FOLLOWUP')await dispatchFollowupMessage(job.entityId,job.organizationId,undefined,async()=>{
      // A pause/cancellation or recovered job can revoke this claim while the
      // send lane waits for its next turn. Fence both sides of that wait.
      const refreshClaim=()=>db.job.updateMany({where:{...ownership,status:'PROCESSING'},data:{lockedAt:new Date()}});
      if(!(await refreshClaim()).count)throw new AppError(409,'This follow-up job no longer owns the send.','WORK_CANCELLED');
      await beforeNotificationSend?.();
      if(!(await refreshClaim()).count)throw new AppError(409,'This follow-up job no longer owns the send.','WORK_CANCELLED');
    },token);
    else if(job.type==='CONNECT'||job.type==='DISCONNECT'||job.type==='CONTACTS'){
      const sender=await db.sender.findUniqueOrThrow({where:{id:job.entityId}});
      const provider=whatsappProvider(sender);
      if(job.type==='CONNECT'){
        const logout=await db.job.findFirst({where:{entityId:sender.id,type:'DISCONNECT',status:{in:['PENDING','PROCESSING']}},select:{id:true}});
        const reset=sender.status==='DISCONNECTED'?await db.job.findFirst({where:{entityId:sender.id,type:'DISCONNECT',status:'COMPLETED',createdAt:{gte:job.createdAt}},select:{id:true}}):null;
        if(!logout&&!reset&&sender.status!=='DISCONNECTING')await provider.connect(sender.provider==='WEB'?{requireActive:true,...(socketWhatsApp()?{interactive:false}:{})}:undefined);
      }else if(job.type==='CONTACTS'){
        const reconnecting=['CONNECTING','WAITING_LOGIN'].includes(sender.status)||sender.status==='ERROR'&&!!await db.setting.findUnique({where:{key:`whatsapp-socket-auth:${sender.id}:creds`},select:{key:true}});
        if(reconnecting)throw new AppError(409,'WhatsApp is reconnecting. Contacts and groups will refresh after the connection returns.','DISCONNECTED');
        // A saved refresh must not revive a logged-out account or write its old
        // contact cache. Explicit logout also cancels pending CONTACTS jobs.
        if(sender.status==='CONNECTED'&&'refreshContacts' in provider)await (provider as import('./whatsapp').WebWhatsAppProvider).refreshContacts();
      }else if(job.type==='DISCONNECT')await provider.disconnect();
    }
    await db.job.updateMany({where:ownership,data:{status:'COMPLETED',lockedAt:null,lockToken:null,error:null}});
    if(job.type==='WRITEBACK')await purgeCompletedLead(job.entityId);
    else if(job.type==='SEND'||job.type==='NOTIFY'){
      const message=await db.message.findUnique({where:{id:job.entityId},select:{leadId:true}});
      if(message)await purgeCompletedLead(message.leadId);
    }else if(job.type==='SYNC'){
      const sheet=await db.sheet.findUnique({where:{id:job.entityId},select:{connectionType:true}});
      if(sheet&&temporaryLeadStorage(sheet))await db.job.deleteMany({where:ownership});
    }
  }catch(error){
    if(job.type==='RECIPIENTS'&&!(error instanceof AppError&&error.code==='WORK_CANCELLED')){
      await transaction(async tx=>{
        const sheet=await tx.sheet.findUnique({where:{id:job.entityId},select:{id:true}});
        if(!sheet)return;
        await lockSheetWork(tx,sheet.id);
        if(!await tx.job.findFirst({where:{...ownership,status:'PROCESSING'},select:{id:true}}))return;
        const pending=await pendingRecipientChange(tx,sheet.id);
        if(pending&&job.key===recipientChangeJobKey(sheet.id,pending.revision)){
          const message=error instanceof AppError?error.message:'Recipients are saved. The background update will retry; check the sheet connection.';
          await tx.setting.update({where:{key:recipientChangeKey(sheet.id)},data:{value:{...pending,error:message}}});
          await tx.job.updateMany({where:ownership,data:{status:'PENDING',lockedAt:null,lockToken:null,error:message,runAt:new Date(Date.now()+(error instanceof AppError&&error.code==='SHEET_BUSY'?recipientRetryMs:5000))}});
        }else await tx.job.updateMany({where:ownership,data:{status:'COMPLETED',lockedAt:null,lockToken:null,error:null}});
      });
      return true;
    }
    if(error instanceof AppError&&error.code==='WORK_CANCELLED'){
      await db.job.updateMany({where:ownership,data:{status:'COMPLETED',lockedAt:null,lockToken:null,error:null}});
      if(job.type==='SYNC'){sourceChecks.delete(job.entityId);invalidateTemporarySource(job.entityId);}
      return true;
    }
    if(!await db.job.findUnique({where:{id},select:{id:true}})){
      if(job.type==='SYNC'){sourceChecks.delete(job.entityId);invalidateTemporarySource(job.entityId);}
      return true;
    }
    const paused=error instanceof AppError && (['DISCONNECTED','CONTACTS_SYNC_PENDING','CAPACITY','PAUSED','FEEDBACK_OFFLINE','GOOGLE_AUTH_REQUIRED','APPS_SCRIPT_AUTH','APPS_SCRIPT_UPGRADE','APPS_SCRIPT_PROTECTED','APPS_SCRIPT_LAYOUT'].includes(error.code)||(job.type==='WRITEBACK'&&error.code==='SHEET_READ_ONLY'));
    const attempts=job.attempts+(paused?0:1);
    await db.job.updateMany({where:ownership,data:{status:attempts>=8?'DEAD':'PENDING',attempts,lockedAt:null,lockToken:null,error:error instanceof AppError?error.message:'Background operation failed; check integration configuration.',runAt:new Date(Date.now()+(paused?60000:Math.min(3600000,5000*2**attempts)))}});
  }finally{if(heartbeat)clearInterval(heartbeat);}
  return true;
}
// Start a saved change after the response or on explicit retry. The durable job
// owns retries and its atomic claim prevents the worker running this job twice.
export async function updateLeadSheetNow(leadId:string) {
  const job=await db.job.findFirst({where:{type:'WRITEBACK',entityId:leadId,status:'PENDING'},orderBy:[{runAt:'asc'},{createdAt:'asc'}]});
  if(job){await db.job.updateMany({where:{id:job.id,status:'PENDING'},data:{runAt:new Date(0)}});await processJob(job.id);}
  const lead=await db.lead.findUnique({where:{id:leadId},select:{writebackStatus:true,sheetId:true}});
  if(!lead)return {status:'SYNCED',error:null};
  const failure=lead.writebackStatus==='ERROR'?await db.syncLog.findFirst({where:{sheetId:lead.sheetId,operation:'WRITEBACK',status:'ERROR'},orderBy:{createdAt:'desc'},select:{details:true}}):null;
  return {status:lead.writebackStatus,error:failure?.details||null};
}
export async function drainJobs(limit=50,sendDelay=0,organizationId?:string,shouldContinue=()=>true,types?:string[]) {
  let processed=0;
  for(let i=0;i<limit&&shouldContinue();i++) {
    const due={status:'PENDING',runAt:{lte:new Date()},...(organizationId?{organizationId}:{}),...(types?{type:{in:types}}:{})};
    // Retrying old failures must go behind work that has waited longer to run.
    // Ordering only by creation time can starve every newer connected sheet.
    const orderBy=[{runAt:'asc' as const},{createdAt:'asc' as const},{id:'asc' as const}];
    const controls=['CONNECT','DISCONNECT'].filter(type=>!types||types.includes(type));
    // Interactive questions should not wait behind every imported sheet row.
    // After three follow-up jobs, reserve the next available turn for SEND,
    // including across small drainJobs calls, so active chats cannot starve it.
    const priorityTypes=['NOTIFY','TEST_FLOW',...(followupSendStreak<3?['WHATSAPP_FOLLOWUP']:[])].filter(type=>!types||types.includes(type));
    // Read independent priorities together so selection costs one network wait.
    // A newly created SEND overtakes remaining ASSIGN work in the same batch.
    const candidates=await Promise.all([
      controls.length?db.job.findFirst({where:{...due,type:{in:controls}},orderBy}):null,
      priorityTypes.length?db.job.findFirst({where:{...due,type:{in:priorityTypes}},orderBy}):null,
      // Paused or deferred SEND retries must not prevent another sheet from
      // assigning its first lead, even when each drain only takes one job.
      assignmentSendStreak>=3&&(!types||types.includes('ASSIGN'))?db.job.findFirst({where:{...due,type:'ASSIGN'},orderBy}):null,
      // Fresh deliveries overtake paused retries, while one retry after four
      // fresh selections keeps older failures moving across small drains too.
      freshSendStreak>=4&&(!types||types.includes('SEND'))?db.job.findFirst({where:{...due,type:'SEND',OR:[{attempts:{gt:0}},{error:{not:null}}]},orderBy}):null,
      !types||types.includes('SEND')?db.job.findFirst({where:{...due,type:'SEND',attempts:0,...(usingSQLite?{error:null}:{OR:[{error:null},{error:{isSet:false}}]})},orderBy}):null,
      !types||types.includes('SEND')?db.job.findFirst({where:{...due,type:'SEND'},orderBy}):null,
      // Start new saves ahead of old failures. Keep one slot in five for due
      // retries so a continuous lead stream still repairs earlier updates.
      (!types||types.includes('WRITEBACK'))&&i%5!==4?db.job.findFirst({where:{...due,type:'WRITEBACK',...(usingSQLite?{error:null}:{OR:[{error:null},{error:{isSet:false}}]})},orderBy}):null,
      db.job.findFirst({where:due,orderBy}),
    ]);
    const job=candidates.find(candidate=>candidate!==null);
    if(!job||!shouldContinue())break;
    if(job.type==='SEND'&&sendDelay){
      await waitForSendInterval(sendDelay);
      if(!shouldContinue())break;
    }
    const ran=await processJob(job.id,job,sendDelay?()=>waitForSendInterval(sendDelay):undefined);
    // Count selections too: a pending recipient change may defer a SEND
    // without claiming it, and that attempt must still yield to assignments.
    if(job.type==='SEND'){
      assignmentSendStreak=Math.min(3,assignmentSendStreak+1);
      freshSendStreak=job.attempts===0&&job.error==null?Math.min(4,freshSendStreak+1):0;
    }
    else if(job.type==='ASSIGN')assignmentSendStreak=0;
    if(ran){
      processed++;
      if(job.type==='WHATSAPP_FOLLOWUP')followupSendStreak=Math.min(3,followupSendStreak+1);
      else if(job.type==='SEND')followupSendStreak=0;
    }
  }
  return processed;
}
export async function scheduleJobs(simpleOnly=false,maintenance=true) {
  const sheets=await db.sheet.findMany({where:simpleOnly?{connectionType:{startsWith:'SIMPLE_'},rule:{enabled:true}}:undefined});
  const due=sheets.filter(sheet=>!sheet.lastSyncAt||Date.now()-sheet.lastSyncAt.getTime()>=sheetPollSeconds(sheet)*1000);
  const active=due.length?await db.job.findMany({where:{type:'SYNC',status:{in:['PENDING','PROCESSING']},entityId:{in:due.map(sheet=>sheet.id)}},select:{entityId:true}}):[];
  const activeIds=new Set(active.map(job=>job.entityId));
  for(const sheet of due)if(!activeIds.has(sheet.id)){
    const slot=Math.floor(Date.now()/(sheetPollSeconds(sheet)*1000));
    await enqueue(db,'SYNC',sheet.id,`sync:${sheet.id}:${slot}`);
  }
  if(!maintenance)return;
  // Jobs interrupted after possible submission are flagged, never automatically resent.
  const stale=new Date(Date.now()-5*60000);
  await db.message.updateMany({where:{status:'PROCESSING',lastAttemptAt:{lt:stale}},data:{status:'FAILED',uncertain:true,failureReason:'Worker stopped during submission; verify provider acceptance before resending.',failedAt:new Date()}});
  await db.message.updateMany({where:{notificationStatus:'PROCESSING',executiveNotificationStatus:'PROCESSING',notificationLastAttemptAt:{lt:stale}},data:{notificationStatus:'FAILED',notificationUncertain:true,notificationFailureReason:'Worker stopped during executive notification submission. Check the linked WhatsApp account before resending.',executiveNotificationStatus:'FAILED',executiveNotificationUncertain:true,executiveNotificationFailureReason:'Worker stopped during executive notification submission. Check the linked WhatsApp account before resending.'}});
  await db.message.updateMany({where:{notificationStatus:'PROCESSING',notificationLastAttemptAt:{lt:stale}},data:{notificationStatus:'FAILED',notificationUncertain:true,notificationFailureReason:'Worker stopped during sent notification submission. Check the linked WhatsApp account before resending.'}});
  await db.job.updateMany({where:{status:'PROCESSING',lockedAt:{lt:stale}},data:{status:'PENDING',lockedAt:null,lockToken:null}});
  await db.authSession.deleteMany({where:{expiresAt:{lt:new Date()}}});
  await db.rateLimit.deleteMany({where:{expiresAt:{lt:new Date()}}});
}
