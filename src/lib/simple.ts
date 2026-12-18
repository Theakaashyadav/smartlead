import {whatsappFollowupAction} from './whatsapp-followup';
import {bulkMessagingAction} from './bulk-messaging';
import { z } from 'zod';
import { db } from './db';
import { isDemo } from './config';
import { AppError, audit, encrypt, opaqueToken, safeUser } from './security';
import { assertWhatsAppLoginAvailable, enqueue, lockWhatsAppContactCommands, refreshSimpleQueuedMessages, requestWhatsAppDisconnect, transaction, updateLeadSheetNow } from './engine';
import { inspectSpreadsheet, verifyGoogleSheetEditor, type SheetProvider } from './google';
import { attachAuthorizedSheet, googleOAuthConfiguration, startGoogleAuthorization } from './google-oauth';
import { projectNameSchema, whatsappDestinationSchema } from './validation';
import { SIMPLE_OUTPUT_COLUMNS, SIMPLE_TEMPLATE, spreadsheetIdentity } from './simple-shared';
import type { Sender, User } from '@/generated/mongo';
import { backgroundWhatsApp, nativeWhatsAppLogin } from './whatsapp-native';
import { feedbackBaseURL } from './feedback-url';
import { LEGACY_ORGANIZATION } from './organizations';
import { requireWhatsAppWorker, workerHeartbeatFresh, workerOfflineMessage } from './worker-status';
import { SIMPLE_POLL_SECONDS, sheetPollSeconds } from './automation-policy';
import { invalidateTemporarySource, temporaryLeadStorage } from './temporary-leads';
import { checkAppsScriptSetup, connectAppsScriptSheet, startAppsScriptSetup } from './apps-script';
import { createTestLeadFlow, getTestLeadFlow } from './test-lead-flow';
import { wakeWhatsAppWorker } from './whatsapp-worker-wake';
import { selectedSimpleSender, singleSimpleSender } from './simple-accounts';
import { lockSheetWork } from './sheet-work';
import { readRecipientChange, recipientChangeJobKey, recipientChangeKey, recipientSelectionSchema, type PendingRecipientChange } from './recipient-change';

export const simpleSender=singleSimpleSender;
type AccountState=Pick<Sender,'id'|'name'|'phone'|'status'|'qrCode'|'lastError'>;
const publicAccount=(account:AccountState)=>({id:account.id,name:account.name,phone:account.phone,status:account.status,qrCode:nativeWhatsAppLogin()&&!backgroundWhatsApp()?null:account.qrCode,lastError:account.lastError});
function whatsappState(accounts:AccountState[],heartbeat:unknown,accountId?:string){
  const workerRunning=workerHeartbeatFresh(heartbeat);
  const account=accountId?accounts.find(account=>account.id===accountId):accounts[0];
  if(accountId&&!account)throw new AppError(404,'WhatsApp account not found.');
  return {accounts:accounts.map(publicAccount),account:account?publicAccount(account):null,workerRunning,workerMessage:workerRunning?null:workerOfflineMessage(),whatsappLoginMode:backgroundWhatsApp()?'background':nativeWhatsAppLogin()?'browser':'qr'};
}
async function currentWhatsAppState(organizationId:string,accountId?:string){
  const [accounts,worker]=await Promise.all([
    db.sender.findMany({where:{organizationId,provider:'WEB'},orderBy:{createdAt:'asc'},select:{id:true,name:true,phone:true,status:true,qrCode:true,lastError:true}}),
    db.setting.findUnique({where:{key:'simple:worker'},select:{value:true}}),
  ]);
  return whatsappState(accounts,worker?.value,accountId);
}
const accountCommandSchema=z.object({accountId:z.string().trim().min(1).max(200).optional()});
const sheetWhere={connectionType:{startsWith:'SIMPLE_'}};
async function sheetById(id:string,organizationId:string) {
  const sheet=await db.sheet.findFirst({where:{id,organizationId,...sheetWhere},include:{rule:true}});
  if(!sheet)throw new AppError(404,'Sheet not found');return sheet;
}
export async function simpleAction(path:string[],method:string,request:Request,user:User,sourceProvider?:SheetProvider) {
  if(user.role!=='SUPER_ADMIN')throw new AppError(403,'Sign in with the administrator account to connect sheets and WhatsApp.');
  const organizationId=user.organizationId;
  const route=path.join('/');
  if(path[0]==='whatsapp-followups')return whatsappFollowupAction(path.slice(1),method,request,user);
  if(path[0]==='bulk-messaging')return bulkMessagingAction(path.slice(1),method,request,user);
  const input=async()=>{if(Number(request.headers.get('content-length')||0)>100000)throw new AppError(413,'Request is too large');return request.json();};
  const optionalInput=async()=>request.body===null?{}:input();
  const queryAccountId=()=>accountCommandSchema.parse({accountId:new URL(request.url).searchParams.get('accountId')??undefined}).accountId;
  if(route==='whatsapp/status'&&method==='GET')return currentWhatsAppState(organizationId,queryAccountId());
  if(route==='whatsapp/accounts'&&method==='POST'){
    const {name}=z.object({name:z.string().trim().min(1,'Name this WhatsApp account.').max(100)}).parse(await input());
    const account=await db.sender.create({data:{organizationId,name,provider:'WEB'}});
    await audit(user.id,'ADD_WHATSAPP_ACCOUNT','sender',account.id);
    return currentWhatsAppState(organizationId,account.id);
  }
  if(route==='test-flow'&&method==='POST')return createTestLeadFlow(organizationId,await input());
  if(path.length===2&&path[0]==='test-flow'&&method==='GET')return getTestLeadFlow(organizationId,path[1]);
  if(route==='state'&&method==='GET'){
    const [accounts,sheets,worker,organization]=await Promise.all([db.sender.findMany({where:{organizationId,provider:'WEB'},orderBy:{createdAt:'asc'}}),db.sheet.findMany({where:{...sheetWhere,organizationId},orderBy:{createdAt:'asc'},include:{rule:{include:{recipients:{orderBy:{position:'asc'},include:{employee:{select:{name:true,phone:true}}}}}},_count:{select:{leads:true}}}}),db.setting.findUnique({where:{key:'simple:worker'}}),db.organization.findUniqueOrThrow({where:{id:organizationId},select:{id:true,name:true}})]);
    const recipientChanges=await db.setting.findMany({where:{key:{in:sheets.map(sheet=>recipientChangeKey(sheet.id))}},select:{key:true,value:true}});
    const pendingChanges=new Map(recipientChanges.map(setting=>[setting.key,readRecipientChange(setting.value)]));
    const summaries=await Promise.all(sheets.map(async s=>{
      const [counts,failure,writebacks,writebackError,notificationFailure]=await Promise.all([
        db.message.groupBy({by:['status'],where:{lead:{sheetId:s.id}},_count:true}),
        db.message.findFirst({where:{lead:{sheetId:s.id},status:'FAILED'},orderBy:{failedAt:'desc'},select:{failureReason:true}}),
        db.lead.groupBy({by:['writebackStatus'],where:{sheetId:s.id,sourceDeleted:false},_count:true}),
        db.syncLog.findFirst({where:{sheetId:s.id,operation:'WRITEBACK',status:'ERROR'},orderBy:{createdAt:'desc'},select:{details:true}}),
        db.message.findFirst({where:{lead:{sheetId:s.id},notificationStatus:{in:['QUEUED','FAILED']},notificationFailureReason:{not:null}},orderBy:{notificationLastAttemptAt:'desc'},select:{notificationFailureReason:true}}),
      ]);
      const total=(statuses:string[])=>counts.filter(c=>statuses.includes(c.status)).reduce((sum,c)=>sum+c._count,0);
      const pending=writebacks.find(c=>c.writebackStatus==='PENDING')?._count||0;
      const failed=writebacks.find(c=>c.writebackStatus==='ERROR')?._count||0;
      const sourceSummary=temporaryLeadStorage(s)?s.sourceSummary as {total?:number;sent?:number}|null:null;
      const change=pendingChanges.get(recipientChangeKey(s.id));
      const senderId=change?.senderId||s.rule?.senderId||null;
      const sender=accounts.find(account=>account.id===senderId);
      return {id:s.id,name:s.name,project:s.project,sendFeedbackLink:s.sendFeedbackLink!==false,senderId,sender:sender?publicAccount(sender):null,worksheetName:s.worksheetName,googleAuthorized:!['SIMPLE_PUBLIC','SIMPLE_APPS_SCRIPT'].includes(s.connectionType)&&!!s.credentialId,appsScriptConnected:s.connectionType==='SIMPLE_APPS_SCRIPT'&&!!s.credentialId,lastSyncAt:s.lastSyncAt,lastSyncError:s.lastSyncError,pollInterval:sheetPollSeconds(s),leadCount:sourceSummary?.total??s._count.leads,enabled:s.rule?.enabled||false,recipientChangePending:!!change,recipientChangeEnabled:change?.enabled,recipientChangeError:change?.error||null,executiveNotificationPhone:change?.executiveNotificationPhone!==undefined?change.executiveNotificationPhone:s.rule?.executiveNotificationPhone||null,notificationPhone:change?.notificationPhone!==undefined?change.notificationPhone:s.rule?.notificationPhone||null,recipients:change?.recipients||s.rule?.recipients.map(r=>({...r.employee,leadCount:s.rule?.mode==='BATCH'?Math.max(1,r.weight):1}))||[],delivery:{submitted:sourceSummary?.sent??total(['SUBMITTED','SENT','DELIVERED','READ']),queued:total(['QUEUED','PROCESSING']),failed:total(['FAILED']),error:failure?.failureReason||null},sentNotificationError:notificationFailure?.notificationFailureReason||null,writeback:{pending,failed,error:failed?writebackError?.details||'Sheet updates are waiting to retry.':null}};
    }));
    let feedbackError:string|null=null;if(sheets.some(sheet=>sheet.sendFeedbackLink!==false))try{await feedbackBaseURL(db,true);}catch(error){if(error instanceof AppError)feedbackError=error.message;else throw error;}
    return {user:safeUser(user),organization,feedbackError,publicSheetWritebackAvailable:true,sheetOutputColumns:Object.values(SIMPLE_OUTPUT_COLUMNS),...whatsappState(accounts,worker?.value),sheets:summaries};
  }
  if(route==='google'&&method==='GET'){
    const credentials=await db.googleCredential.findMany({where:{organizationId},select:{id:true,label:true,type:true},orderBy:{createdAt:'desc'}});
    const serviceAccountConfigured=organizationId===LEGACY_ORGANIZATION&&!!process.env.GOOGLE_SERVICE_ACCOUNT_BASE64;
    let email:string|undefined;try{if(serviceAccountConfigured)email=JSON.parse(Buffer.from(process.env.GOOGLE_SERVICE_ACCOUNT_BASE64!, 'base64').toString()).client_email;}catch{}
    return {credentials,serviceAccountEmail:email,serviceAccountConfigured,...googleOAuthConfiguration()};
  }
  if(route==='google/authorize'&&method==='POST'){
    const data=z.object({url:z.string().max(500).optional(),sheetId:z.string().optional(),popup:z.boolean().optional()}).refine(value=>!!(value.url||value.sheetId),'Paste a sheet link first.').parse(await input());
    return startGoogleAuthorization(user,data);
  }
  if(route==='google/key'&&method==='POST'){
    const data=z.object({client_email:z.email(),private_key:z.string().min(100),type:z.literal('service_account'),project_id:z.string().optional(),private_key_id:z.string().optional()}).parse(await input());
    const credential=await db.googleCredential.create({data:{organizationId,label:data.client_email,type:'SERVICE_ACCOUNT',encryptedValue:encrypt(JSON.stringify(data))}});
    await audit(user.id,'CONNECT_GOOGLE','integration');return {id:credential.id,label:credential.label,type:credential.type};
  }
  if(route==='whatsapp/connect'&&method==='POST'){
    const {accountId}=accountCommandSchema.parse(await optionalInput());
    const account=await selectedSimpleSender(organizationId,accountId);
    await requireWhatsAppWorker();
    const id=`smartlead-web-${organizationId}`;
    const result=await transaction(async tx=>{
      const sender=account?await tx.sender.findUniqueOrThrow({where:{id:account.id}}):await tx.sender.upsert({where:{id},create:{id,organizationId,name:'My WhatsApp',provider:'WEB'},update:{}});
      await assertWhatsAppLoginAvailable(tx,sender.id);
      if(!nativeWhatsAppLogin()&&sender.status==='CONNECTED')return {connecting:false,accountId:sender.id};
      if(sender.status==='WAITING_QR'&&sender.qrCode)return {connecting:true,accountId:sender.id};
      if(sender.status!=='CONNECTED')await tx.sender.update({where:{id:sender.id},data:{status:'CONNECTING',lastError:null,qrCode:null}});
      await enqueue(tx,'CONNECT',sender.id,`simple:connect:${sender.id}:${opaqueToken()}`);
      return {connecting:true,accountId:sender.id};
    });
    wakeWhatsAppWorker();
    return {...result,...await currentWhatsAppState(organizationId,result.accountId)};
  }
  if(route==='whatsapp/disconnect'&&method==='POST'){
    const {accountId}=accountCommandSchema.parse(await optionalInput());
    // Reserve the same identity as connect, including when its first request
    // has not created the account yet. Logout can then cancel that attempt.
    const account=await selectedSimpleSender(organizationId,accountId)||await db.sender.upsert({where:{id:`smartlead-web-${organizationId}`},create:{id:`smartlead-web-${organizationId}`,organizationId,name:'My WhatsApp',provider:'WEB'},update:{}});
    await requestWhatsAppDisconnect(account.id);return {disconnecting:true,...await currentWhatsAppState(organizationId,account.id)};
  }
  if(route==='contacts'&&method==='GET'){
    const account=await selectedSimpleSender(organizationId,queryAccountId());if(account?.status!=='CONNECTED')return {contacts:[],updatedAt:null};
    const cache=await db.setting.findUnique({where:{key:`whatsapp-contacts:${account.id}`}});return cache?.value||{contacts:[],updatedAt:null};
  }
  if(route==='contacts/refresh'&&method==='POST'){
    const {accountId}=accountCommandSchema.parse(await optionalInput());
    const account=await selectedSimpleSender(organizationId,accountId);if(account?.status!=='CONNECTED')throw new AppError(409,'Connect WhatsApp first.');
    await transaction(async tx=>{
      await lockWhatsAppContactCommands(tx,account.id);
      const sender=await tx.sender.findUniqueOrThrow({where:{id:account.id}});
      if(sender.status!=='CONNECTED')throw new AppError(409,'Connect WhatsApp first.');
      const pending=await tx.job.findFirst({where:{entityId:account.id,type:'CONTACTS',status:{in:['PENDING','PROCESSING']}},orderBy:{createdAt:'asc'}});
      if(pending){
        if(pending.status==='PENDING')await tx.job.update({where:{id:pending.id},data:{runAt:new Date(0)}});
      }else{
        const job=await enqueue(tx,'CONTACTS',account.id,`simple:contacts:${account.id}:${opaqueToken()}`);
        await tx.job.update({where:{id:job.id},data:{runAt:new Date(0)}});
      }
    });return {refreshing:true};
  }
  if(route==='sheets/script'&&method==='POST'){
    const data=z.object({url:z.string().max(500).optional(),sheetId:z.string().optional()}).refine(value=>!!(value.url||value.sheetId),'Paste a sheet link first.').parse(await input());
    return startAppsScriptSetup(user,data);
  }
  if(route==='sheets/script/check'&&method==='POST'){
    const data=z.object({setupId:z.string(),endpoint:z.string().max(1000)}).parse(await input());
    return checkAppsScriptSetup(user,data.setupId,data.endpoint);
  }
  if(route==='sheets/inspect'&&method==='POST'){
    const data=z.object({url:z.string().max(500),credentialId:z.string().min(1,'Authorize with Google first.')}).parse(await input());
    let identity:ReturnType<typeof spreadsheetIdentity>;try{identity=spreadsheetIdentity(data.url);}catch(e){throw new AppError(400,(e as Error).message);}
    const info=await inspectSpreadsheet(identity.id,data.credentialId,organizationId);
    if(identity.gid!==undefined&&!info.tabs.some((tab:{id:number})=>tab.id===identity.gid))throw new AppError(400,'The selected sheet tab was not found.');
    await verifyGoogleSheetEditor(identity.id,data.credentialId,organizationId);
    return {...info,spreadsheetId:identity.id,gid:identity.gid};
  }
  if(route==='sheets'&&method==='POST'){
    const body=await input();
    if(body.scriptSetupId){const data=z.object({scriptSetupId:z.string(),spreadsheetId:z.string(),worksheetId:z.number().int().nonnegative(),columnMapping:z.record(z.string(),z.string()),project:projectNameSchema.optional(),sendFeedbackLink:z.boolean().optional()}).parse(body);return connectAppsScriptSheet(user,data);}
    const data=z.object({spreadsheetId:z.string(),worksheetId:z.number().int().nonnegative(),credentialId:z.string().min(1,'Connect this sheet with Apps Script first.'),columnMapping:z.record(z.string(),z.string()),project:projectNameSchema.optional(),sendFeedbackLink:z.boolean().optional()}).parse(body);
    const info=await inspectSpreadsheet(data.spreadsheetId,data.credentialId,organizationId);const tab=info.tabs.find((t:{id:number})=>t.id===data.worksheetId);
    if(!tab)throw new AppError(400,'Choose a sheet tab.');
    await verifyGoogleSheetEditor(data.spreadsheetId,data.credentialId,organizationId);
    const existing=await db.sheet.findFirst({where:{organizationId,...sheetWhere,spreadsheetId:data.spreadsheetId,worksheetId:data.worksheetId}});
    if(existing){await attachAuthorizedSheet(user,existing.id,data.credentialId,tab.name);if(data.project||data.sendFeedbackLink!==undefined){await db.sheet.update({where:{id:existing.id},data:{...(data.project?{project:data.project}:{}),...(data.sendFeedbackLink!==undefined?{sendFeedbackLink:data.sendFeedbackLink}:{})}});await refreshSimpleQueuedMessages(existing.id);}return {id:existing.id,reauthorized:true};}
    const allowed=['customerName','mobile','project','email','location','budget','source','requirement','leadDate','leadId'];
    const mapping=Object.fromEntries(Object.entries(data.columnMapping).filter(([k,v])=>allowed.includes(k)&&v));
    if(!mapping.customerName||!mapping.mobile||Object.values(mapping).some(c=>!tab.headers.includes(c))||new Set(Object.values(mapping)).size!==Object.values(mapping).length)throw new AppError(400,'Choose different, valid columns for name and phone.');
    const account=await simpleSender(organizationId);
    const sheet=await db.sheet.create({data:{organizationId,name:info.title,project:data.project||info.title,sendFeedbackLink:data.sendFeedbackLink??true,spreadsheetId:data.spreadsheetId,worksheetId:tab.id,worksheetName:tab.name,connectionType:'SIMPLE_GOOGLE',credentialId:data.credentialId,columnMapping:mapping,managedColumnsApproved:false,syncInterval:SIMPLE_POLL_SECONDS,rule:{create:{mode:'ROUND_ROBIN',enabled:false,senderId:account?.id,template:SIMPLE_TEMPLATE}}}});
    await audit(user.id,'CONNECT_SHEET','sheet',sheet.id);return {id:sheet.id};
  }
  if(path[0]==='sheets'&&path[1]&&path.length===2&&method==='DELETE'){
    return transaction(async tx=>{
      const sheet=await tx.sheet.findFirst({where:{id:path[1],organizationId,...sheetWhere},include:{rule:true}});
      if(!sheet)throw new AppError(404,'Sheet not found');
      // Take the same parent-row write lock as an import before collecting its
      // graph, so an in-flight worker cannot add orphaned work after deletion.
      await tx.sheet.update({where:{id:sheet.id},data:{syncStatus:'DELETING'}});
      if(sheet.rule)await tx.distributionRule.update({where:{id:sheet.rule.id},data:{enabled:false}});
      const leads=await tx.lead.findMany({where:{sheetId:sheet.id},select:{id:true}});
      const leadIds=leads.map(lead=>lead.id);
      const messages=await tx.message.findMany({where:{leadId:{in:leadIds}},select:{id:true}});
      const jobs={organizationId,OR:[{type:{in:['SYNC','RECIPIENTS']},entityId:sheet.id},{type:{in:['ASSIGN','WRITEBACK']},entityId:{in:leadIds}},{type:{in:['SEND','NOTIFY']},entityId:{in:messages.map(m=>m.id)}}]};
      // Remove queued and claimed work together with dependent records, keeping shared
      // recipients, WhatsApp accounts, and the source Google Sheet intact.
      await tx.job.deleteMany({where:jobs});
      await tx.feedbackToken.deleteMany({where:{assignment:{leadId:{in:leadIds}}}});
      await tx.feedbackLink.deleteMany({where:{sheetId:sheet.id}});
      await tx.feedback.deleteMany({where:{leadId:{in:leadIds}}});
      await tx.followup.deleteMany({where:{leadId:{in:leadIds}}});
      await tx.message.deleteMany({where:{leadId:{in:leadIds}}});
      await tx.assignment.deleteMany({where:{leadId:{in:leadIds}}});
      await tx.lead.deleteMany({where:{sheetId:sheet.id}});
      if(sheet.rule)await tx.ruleRecipient.deleteMany({where:{ruleId:sheet.rule.id}});
      await tx.distributionRule.deleteMany({where:{sheetId:sheet.id}});
      await tx.sheetAccess.deleteMany({where:{sheetId:sheet.id}});
      await tx.syncLog.deleteMany({where:{sheetId:sheet.id}});
      await tx.setting.deleteMany({where:{key:{in:[`statuses:${sheet.id}`,`demo-source:${sheet.id}`,recipientChangeKey(sheet.id)]}}});
      await tx.rateLimit.deleteMany({where:{key:`sync:${sheet.id}`}});
      await tx.sheet.delete({where:{id:sheet.id}});
      invalidateTemporarySource(sheet.id);
      await tx.auditLog.create({data:{userId:user.id,action:'DELETE_SHEET',entityType:'sheet',entityId:sheet.id,metadata:{name:sheet.name,leads:leads.length}}});
      return {deleted:true};
    });
  }
  if(path[0]==='sheets'&&path[1]&&path[2]==='project'&&path.length===3&&method==='PUT'){
    const sheet=await sheetById(path[1],organizationId);
    const {project,sendFeedbackLink}=z.object({project:projectNameSchema,sendFeedbackLink:z.boolean().optional()}).parse(await input());
    await db.sheet.update({where:{id:sheet.id},data:{project,...(sendFeedbackLink!==undefined?{sendFeedbackLink}:{})}});
    await refreshSimpleQueuedMessages(sheet.id);
    await audit(user.id,'UPDATE_SHEET_PROJECT','sheet',sheet.id);
    return {project,...(sendFeedbackLink!==undefined?{sendFeedbackLink}:{})};
  }
  if(path[0]==='sheets'&&path[1]&&path[2]==='feedback-link'&&path.length===3&&method==='PUT'){
    const sheet=await sheetById(path[1],organizationId);
    const {sendFeedbackLink}=z.object({sendFeedbackLink:z.boolean()}).parse(await input());
    await db.sheet.update({where:{id:sheet.id},data:{sendFeedbackLink}});
    await refreshSimpleQueuedMessages(sheet.id);
    await audit(user.id,'UPDATE_SHEET_FEEDBACK_LINK','sheet',sheet.id);
    return {sendFeedbackLink};
  }
  if(path[0]==='sheets'&&path[1]&&path[2]==='writeback'&&path.length===3&&method==='POST'){
    const sheet=await sheetById(path[1],organizationId);
    const leads=await db.lead.findMany({where:{sheetId:sheet.id,sourceDeleted:false,writebackStatus:{in:['PENDING','ERROR']}},select:{id:true,redactedAt:true},orderBy:{updatedAt:'asc'}});
    const available=leads.filter(l=>!l.redactedAt);
    for(const lead of available){
      const active=await db.job.findFirst({where:{type:'WRITEBACK',entityId:lead.id,status:{in:['PENDING','PROCESSING','DEAD']}},orderBy:{createdAt:'asc'}});
      if(active)await db.job.updateMany({where:{id:active.id,status:{in:['PENDING','DEAD']}},data:{status:'PENDING',attempts:0,runAt:new Date(),error:null}});
      else await enqueue(db,'WRITEBACK',lead.id,`writeback:manual:${lead.id}:${opaqueToken()}`);
    }
    const writeback=available.length?await updateLeadSheetNow(available[0].id):{status:'SYNCED',error:null};
    return {attempted:available.length?1:0,remaining:await db.lead.count({where:{sheetId:sheet.id,sourceDeleted:false,writebackStatus:{in:['PENDING','ERROR']}}}),writeback};
  }
  if(path[0]==='sheets'&&path[1]&&path[2]==='recipients'&&method==='PUT'){
    const sheet=await sheetById(path[1],organizationId);
    const {recipients,executiveNotificationPhone,notificationPhone,senderId}=z.object({recipients:z.array(recipientSelectionSchema).min(1,'Select at least one contact or group.').max(100),executiveNotificationPhone:whatsappDestinationSchema,notificationPhone:whatsappDestinationSchema,senderId:z.string().trim().min(1).max(200).optional()}).parse(await input());
    if(new Set(recipients.map(r=>r.phone)).size!==recipients.length)throw new AppError(400,'Select each contact or group only once.');
    await transaction(async tx=>{
      await lockSheetWork(tx,sheet.id);
      const liveSheet=await tx.sheet.findFirst({where:{id:sheet.id,organizationId,...sheetWhere},include:{rule:true}});
      if(!liveSheet)throw new AppError(404,'Sheet not found');
      if(!liveSheet.rule)throw new AppError(400,'Configure distribution settings first');
      const key=recipientChangeKey(sheet.id);
      const previous=readRecipientChange((await tx.setting.findUnique({where:{key}}))?.value);
      const previousExecutive=previous?.executiveNotificationPhone!==undefined?previous.executiveNotificationPhone:liveSheet.rule.executiveNotificationPhone;
      const previousNotification=previous?.notificationPhone!==undefined?previous.notificationPhone:liveSheet.rule.notificationPhone;
      const effectiveExecutive=executiveNotificationPhone===undefined?previousExecutive:executiveNotificationPhone;
      const effectiveNotification=notificationPhone===undefined?previousNotification:notificationPhone;
      if(effectiveExecutive&&recipients.some(recipient=>recipient.phone===effectiveExecutive))throw new AppError(400,'Choose the executive notification contact or group separately from the lead recipients.');
      if(effectiveNotification&&recipients.some(recipient=>recipient.phone===effectiveNotification))throw new AppError(400,'Choose your notification contact or group separately from the lead recipients.');
      // Resolve against the latest saved selection under the same parent lock.
      // The active rule stays intact while its current lead finishes.
      const saved=liveSheet.rule.senderId?await tx.sender.findUnique({where:{id:liveSheet.rule.senderId}}):null;
      if(!senderId&&!previous&&saved&&saved.organizationId!==organizationId)throw new AppError(404,'WhatsApp account not found.');
      const selectedId=senderId||previous?.senderId||(saved?.provider==='WEB'?saved.id:undefined);
      let account;
      if(selectedId){
        account=await tx.sender.findFirst({where:{id:selectedId,organizationId,provider:'WEB'}});
        if(!account)throw new AppError(404,'WhatsApp account not found.');
      }else{
        const accounts=await tx.sender.findMany({where:{organizationId,provider:'WEB'},orderBy:{createdAt:'asc'},take:2});
        if(accounts.length>1)throw new AppError(409,'Choose a WhatsApp account first.','WHATSAPP_ACCOUNT_REQUIRED');
        account=accounts[0];
      }
      if(account?.status!=='CONNECTED')throw new AppError(409,'Connect the selected WhatsApp account before starting.');
      const change:PendingRecipientChange={revision:opaqueToken(),requestedBy:user.id,senderId:account.id,recipients,executiveNotificationPhone:effectiveExecutive||null,notificationPhone:effectiveNotification||null,enabled:true,requestedAt:new Date().toISOString(),error:null};
      await tx.setting.upsert({where:{key},create:{key,value:change},update:{value:change}});
      await tx.job.updateMany({where:{type:'RECIPIENTS',entityId:sheet.id,status:{in:['PENDING','DEAD']}},data:{status:'COMPLETED',lockedAt:null,lockToken:null,error:null}});
      await tx.job.create({data:{organizationId,type:'RECIPIENTS',entityId:sheet.id,key:recipientChangeJobKey(sheet.id,change.revision)}});
      await tx.auditLog.create({data:{userId:user.id,action:'SAVE_SHEET_RECIPIENTS',entityType:'sheet',entityId:sheet.id}});
    });
    return {saved:true,started:true,pending:true};
  }
  if(path[0]==='sheets'&&path[1]&&path[2]==='pause'&&method==='PUT'){
    const sheet=await sheetById(path[1],organizationId);const {enabled}=z.object({enabled:z.boolean()}).parse(await input());
    return transaction(async tx=>{
      await lockSheetWork(tx,sheet.id);
      const liveSheet=await tx.sheet.findFirst({where:{id:sheet.id,organizationId,...sheetWhere},include:{rule:{include:{recipients:{orderBy:{position:'asc'},include:{employee:true}}}}}});
      if(!liveSheet)throw new AppError(404,'Sheet not found');
      const rule=liveSheet.rule;if(!rule)throw new AppError(400,'Configure distribution settings first');
      const key=recipientChangeKey(sheet.id);
      const pending=readRecipientChange((await tx.setting.findUnique({where:{key}}))?.value);
      if(enabled&&!(pending?.recipients.length||rule.recipients.length))throw new AppError(400,'Choose recipients first.');
      let resumeWithSavedRecipients=false;
      if(enabled){
        const senderId=pending?.senderId||rule.senderId;
        if(!senderId)throw new AppError(400,'Choose a WhatsApp account first.');
        const account=await tx.sender.findFirst({where:{id:senderId,organizationId,provider:{in:isDemo()?['WEB','DEMO']:['WEB']}}});
        if(!account)throw new AppError(404,'WhatsApp account not found.');
        if(account.status!=='CONNECTED')throw new AppError(409,'Reconnect this sheet\'s WhatsApp account before resuming.');
        resumeWithSavedRecipients=account.provider==='WEB';
      }
      await tx.distributionRule.update({where:{id:rule.id},data:{enabled}});
      if(pending){
        const change:PendingRecipientChange={...pending,enabled,revision:opaqueToken(),requestedBy:user.id,requestedAt:new Date().toISOString(),error:null};
        await tx.setting.update({where:{key},data:{value:change}});
        await tx.job.updateMany({where:{type:'RECIPIENTS',entityId:sheet.id,status:{in:['PENDING','DEAD']}},data:{status:'COMPLETED',lockedAt:null,lockToken:null,error:null}});
        await tx.job.create({data:{organizationId,type:'RECIPIENTS',entityId:sheet.id,key:recipientChangeJobKey(sheet.id,change.revision)}});
        return {enabled,pending:true};
      }
      if(enabled&&resumeWithSavedRecipients){
        if(rule.recipients.some(recipient=>recipient.employee.organizationId!==organizationId))throw new AppError(403,'Recipients must belong to this organisation');
        // Starting is an explicit request to adopt the latest sheet markers,
        // including cleared Sent Status cells and previously assigned rows.
        const change:PendingRecipientChange={revision:opaqueToken(),requestedBy:user.id,senderId:rule.senderId!,recipients:rule.recipients.map(recipient=>({name:recipient.employee.name,phone:recipient.employee.phone,leadCount:rule.mode==='BATCH'?Math.max(1,recipient.weight):1})),executiveNotificationPhone:rule.executiveNotificationPhone||null,notificationPhone:rule.notificationPhone||null,enabled:true,requestedAt:new Date().toISOString(),error:null};
        if(!readRecipientChange(change))throw new AppError(400,'Review this sheet\'s recipients and notification numbers before resuming.');
        await tx.setting.upsert({where:{key},create:{key,value:change},update:{value:change}});
        await tx.job.updateMany({where:{type:'RECIPIENTS',entityId:sheet.id,status:{in:['PENDING','DEAD']}},data:{status:'COMPLETED',lockedAt:null,lockToken:null,error:null}});
        await tx.job.create({data:{organizationId,type:'RECIPIENTS',entityId:sheet.id,key:recipientChangeJobKey(sheet.id,change.revision)}});
        await tx.auditLog.create({data:{userId:user.id,action:'START_SHEET_SENDING',entityType:'sheet',entityId:sheet.id}});
        return {enabled,pending:true};
      }
      if(enabled){
        const leads=await tx.lead.findMany({where:{sheetId:sheet.id,sourceDeleted:false,assignments:{none:{active:true}}},select:{id:true},orderBy:{sourceRow:'asc'}});
        for(const lead of leads)await enqueue(tx,'ASSIGN',lead.id,`simple:resume:${lead.id}:${opaqueToken()}`);
        await enqueue(tx,'SYNC',sheet.id,`simple:resume-sync:${sheet.id}:${opaqueToken()}`);
        const queued=await tx.message.findMany({where:{lead:{sheetId:sheet.id},status:'QUEUED'},select:{id:true}});
        await tx.job.updateMany({where:{type:'SEND',status:'PENDING',entityId:{in:queued.map(m=>m.id)}},data:{runAt:new Date()}});
      }
      return {enabled};
    });
  }
  throw new AppError(404,'Page not found');
}
