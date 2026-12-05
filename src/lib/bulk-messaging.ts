import {randomInt} from 'node:crypto';
import {z} from 'zod';
import {Prisma,type WhatsAppBulkCampaign,type WhatsAppBulkMessage,type User} from '@/generated/mongo';
import {db,databaseTransaction} from './db';
import {AppError,encrypt,decrypt,hash,opaqueToken} from './security';
import {requireWhatsAppWorker} from './worker-status';
import {wakeWhatsAppWorker} from './whatsapp-worker-wake';
import {UncertainDelivery,whatsappProvider,type WhatsAppProvider} from './whatsapp';
import {ensureBulkMessagingStorage} from './bulk-messaging-storage';
import {validateBulkAttachment,type BulkAttachmentData} from './bulk-attachments';
import {BULK_CAPTION_LIMIT,BULK_MAX_RECIPIENTS,BULK_TEXT_LIMIT,normalizeBulkPhone,type BulkCampaign,type BulkCampaignDetail,type BulkMessageStatus,type BulkState} from './bulk-messaging-shared';
import {FOLLOWUP_OPT_OUT_WORDS,type IncomingWhatsAppMessage} from './whatsapp-followup-shared';
export {ensureBulkMessagingStorage} from './bulk-messaging-storage';

type Tx=Prisma.TransactionClient;
type Campaign=WhatsAppBulkCampaign;
type Message=WhatsAppBulkMessage;
type AccountControl={nextSendAt:number;activeMessageId?:string|null;claimToken?:string|null;revision?:string};
const json=(value:unknown)=>JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const accountKey=(senderId:string)=>`whatsapp-bulk-account:${senderId}`;
const optOutKey=(organizationId:string,senderId:string,phone:string)=>`whatsapp-bulk-optout:${hash(`${organizationId}:${senderId}:${phone}`)}`;
const followupOptOutKey=(organizationId:string,senderId:string,phone:string)=>`whatsapp-followup-deleted-contact:${hash(`${organizationId}:${senderId}:${phone}`)}`;
const requestSchema=z.object({requestId:z.uuid(),name:z.string().trim().min(1).max(100),accountId:z.string().trim().min(1).max(200),body:z.string().trim().min(1).max(BULK_TEXT_LIMIT),recipients:z.array(z.object({phone:z.string().trim().min(1).max(40),name:z.string().trim().max(100).optional()})).min(1).max(BULK_MAX_RECIPIENTS),consent:z.boolean().default(false)});
const fields={id:true,organizationId:true,senderId:true,name:true,status:true,encryptedBody:true,attachmentName:true,attachmentMime:true,attachmentSize:true,fingerprint:true,recipientCount:true,nextSendAt:true,consent:true,startedAt:true,finishedAt:true,error:true,version:true,createdAt:true,updatedAt:true} satisfies Prisma.WhatsAppBulkCampaignSelect;
type CampaignView=Omit<Campaign,'encryptedAttachment'>;
const countDefaults=()=>({PENDING:0,PROCESSING:0,SUBMITTED:0,FAILED:0,UNCERTAIN:0,SKIPPED:0,CANCELLED:0});
export const bulkDelayMilliseconds=()=>randomInt(60000,120001);

async function transact<T>(work:(tx:Tx)=>Promise<T>):Promise<T>{
  for(let attempt=0;attempt<5;attempt++)try{return await databaseTransaction(work);}catch(error){
    if(!['P2034','P1008','P2028','P2002'].includes((error as {code?:string}).code||'')||attempt===4)throw error;
    await new Promise(resolve=>setTimeout(resolve,30*(attempt+1)));
  }
  throw new Error('Bulk messaging transaction retry exhausted.');
}
async function lockAccount(tx:Tx,senderId:string){
  const key=accountKey(senderId),previous=(await tx.setting.findUnique({where:{key}}))?.value as AccountControl|null;
  const control:AccountControl={nextSendAt:0,...previous,revision:opaqueToken()};
  await tx.setting.upsert({where:{key},create:{key,value:json(control)},update:{value:json(control)}});
  return control;
}
async function saveControl(tx:Tx,senderId:string,control:AccountControl){await tx.setting.update({where:{key:accountKey(senderId)},data:{value:json(control)}});}
async function optedOut(tx:Tx,organizationId:string,senderId:string,phone:string){
  const [bulk,followup,conversation]=await Promise.all([
    tx.setting.findUnique({where:{key:optOutKey(organizationId,senderId,phone)},select:{key:true}}),
    tx.setting.findUnique({where:{key:followupOptOutKey(organizationId,senderId,phone)},select:{value:true}}),
    tx.whatsAppFollowupConversation.findFirst({where:{organizationId,senderId,phone,status:'OPTED_OUT'},select:{id:true}}),
  ]);
  return !!bulk||(followup?.value as {optedOut?:boolean}|null)?.optedOut===true||!!conversation;
}
async function campaignFor(id:string,organizationId:string){
  const campaign=await db.whatsAppBulkCampaign.findFirst({where:{id,organizationId},select:fields});
  if(!campaign)throw new AppError(404,'Bulk campaign not found.');return campaign;
}
async function campaignCounts(campaignId:string){
  const counts=countDefaults();
  for(const row of await db.whatsAppBulkMessage.groupBy({by:['status'],where:{campaignId},_count:true}))if(Object.hasOwn(counts,row.status))counts[row.status as BulkMessageStatus]=row._count;
  return counts;
}
function summary(campaign:CampaignView,counts:ReturnType<typeof countDefaults>):BulkCampaign{
  return {id:campaign.id,name:campaign.name,accountId:campaign.senderId,status:campaign.status as BulkCampaign['status'],recipientCount:campaign.recipientCount,counts,attachment:campaign.attachmentName?{filename:campaign.attachmentName,mimeType:campaign.attachmentMime!,size:campaign.attachmentSize!}:null,nextSendAt:campaign.nextSendAt?.toISOString()||null,createdAt:campaign.createdAt.toISOString(),startedAt:campaign.startedAt?.toISOString()||null,finishedAt:campaign.finishedAt?.toISOString()||null,error:campaign.error};
}
async function detail(id:string,organizationId:string):Promise<BulkCampaignDetail>{
  const campaign=await campaignFor(id,organizationId);
  const recipients=await db.whatsAppBulkMessage.findMany({where:{campaignId:id,organizationId},orderBy:{position:'asc'},take:BULK_MAX_RECIPIENTS});
  const counts=countDefaults();for(const row of recipients)if(Object.hasOwn(counts,row.status))counts[row.status as BulkMessageStatus]++;
  return {...summary(campaign,counts),body:decrypt(campaign.encryptedBody),recipients:recipients.map(row=>({id:row.id,phone:row.phone,name:row.name,position:row.position,status:row.status as BulkMessageStatus,attempts:row.attempts,submittedAt:row.submittedAt?.toISOString()||null,error:row.error}))};
}
async function refreshCampaign(tx:Tx,campaignId:string){
  const campaign=await tx.whatsAppBulkCampaign.findUnique({where:{id:campaignId},select:{status:true}});
  if(!campaign||campaign.status!=='RUNNING')return;
  const remaining=await tx.whatsAppBulkMessage.count({where:{campaignId,status:{in:['PENDING','PROCESSING','UNCERTAIN']}}});
  if(!remaining)await tx.whatsAppBulkCampaign.update({where:{id:campaignId},data:{status:'COMPLETED',nextSendAt:null,finishedAt:new Date(),error:null,version:{increment:1}}});
}
async function readInput(request:Request){
  const limit=6*1024*1024;
  if(Number(request.headers.get('content-length')||0)>limit)throw new AppError(413,'The campaign upload is too large. Attach a file up to 5 MB.');
  const chunks:Uint8Array[]=[];let size=0;const reader=request.body?.getReader();
  if(reader)while(true){const result=await reader.read();if(result.done)break;size+=result.value.length;if(size>limit){await reader.cancel();throw new AppError(413,'The campaign upload is too large.');}chunks.push(result.value);}
  const bytes=Buffer.concat(chunks);
  if((request.headers.get('content-type')||'').toLowerCase().includes('multipart/form-data')){
    let form:FormData;try{form=await new Request(request.url,{method:'POST',headers:request.headers,body:new Uint8Array(bytes).buffer}).formData();}catch{throw new AppError(400,'The campaign upload is invalid.');}
    const config=form.get('config');if(typeof config!=='string'||config.length>512000)throw new AppError(400,'Campaign details are missing or too large.');
    let value:unknown;try{value=JSON.parse(config);}catch{throw new AppError(400,'Campaign details are invalid.');}
    if(form.getAll('attachment').length>1)throw new AppError(400,'Choose one attachment per campaign.');
    const file=form.get('attachment');
    const attachment=file&&typeof file!=='string'?validateBulkAttachment(new Uint8Array(await file.arrayBuffer()),file.name,file.type):null;
    return {value,attachment};
  }
  try{return {value:JSON.parse(bytes.toString('utf8')) as unknown,attachment:null as BulkAttachmentData|null};}catch{throw new AppError(400,'Campaign details are invalid.');}
}

export async function bulkMessagingAction(path:string[],method:string,request:Request,user:User){
  if(user.role!=='SUPER_ADMIN')throw new AppError(403,'Sign in with the administrator account to manage bulk messages.');
  await ensureBulkMessagingStorage();
  const organizationId=user.organizationId;
  if(!path.length&&method==='GET'){
    const campaigns=await db.whatsAppBulkCampaign.findMany({where:{organizationId},select:fields,orderBy:{createdAt:'desc'},take:100});
    const rows=await db.whatsAppBulkMessage.groupBy({by:['campaignId','status'],where:{organizationId,campaignId:{in:campaigns.map(campaign=>campaign.id)}},_count:true});
    const counts=new Map<string,ReturnType<typeof countDefaults>>();
    for(const row of rows){const value=counts.get(row.campaignId)||countDefaults();if(Object.hasOwn(value,row.status))value[row.status as BulkMessageStatus]=row._count;counts.set(row.campaignId,value);}
    return {campaigns:campaigns.map(campaign=>summary(campaign,counts.get(campaign.id)||countDefaults()))} satisfies BulkState;
  }
  if(!path.length&&method==='POST'){
    const input=await readInput(request),config=requestSchema.parse(input.value),attachment=input.attachment;
    if(attachment&&config.body.length>BULK_CAPTION_LIMIT)throw new AppError(400,'Messages with an attachment can contain up to 1024 characters.');
    const sender=await db.sender.findFirst({where:{id:config.accountId,organizationId,provider:'WEB'}});
    if(!sender)throw new AppError(404,'WhatsApp account not found.');
    const recipients:Array<{phone:string;name:string|null}>=[],seen=new Set<string>();
    for(const recipient of config.recipients){
      const phone=normalizeBulkPhone(recipient.phone);
      if(!phone)throw new AppError(400,'Remove invalid recipient numbers before saving.');
      if(phone===sender.phone||seen.has(phone))continue;
      seen.add(phone);recipients.push({phone,name:recipient.name||null});
    }
    if(!recipients.length)throw new AppError(400,'Add at least one recipient other than the sending account.');
    const id=hash(`whatsapp-bulk:${organizationId}:${config.requestId}`);
    const fingerprint=hash(JSON.stringify({name:config.name,accountId:sender.id,body:config.body,recipients,attachment:attachment?{filename:attachment.filename,mimeType:attachment.mimeType,hash:hash(Buffer.from(attachment.data).toString('base64'))}:null}));
    await transact(async tx=>{
      if(await tx.setting.findUnique({where:{key:`whatsapp-bulk-deleted:${id}`}}))throw new AppError(410,'This draft was deleted. Start a new campaign.');
      const existing=await tx.whatsAppBulkCampaign.findUnique({where:{id}});
      if(existing){if(existing.organizationId!==organizationId||existing.fingerprint!==fingerprint)throw new AppError(409,'This draft was already saved with different details. Create a new campaign.');return;}
      await tx.whatsAppBulkCampaign.create({data:{id,organizationId,senderId:sender.id,name:config.name,encryptedBody:encrypt(config.body),fingerprint,recipientCount:recipients.length,consent:config.consent,...(attachment?{encryptedAttachment:encrypt(Buffer.from(attachment.data).toString('base64')),attachmentName:attachment.filename,attachmentMime:attachment.mimeType,attachmentSize:attachment.data.length}:{})}});
      await tx.whatsAppBulkMessage.createMany({data:recipients.map((recipient,position)=>({id:hash(`${id}:${position}`),organizationId,campaignId:id,senderId:sender.id,phone:recipient.phone,name:recipient.name,position}))});
      await tx.auditLog.create({data:{userId:user.id,action:'CREATE_WHATSAPP_BULK_CAMPAIGN',entityType:'whatsapp-bulk',entityId:id}});
    });
    return detail(id,organizationId);
  }
  if(path.length===1&&method==='GET')return detail(path[0],organizationId);
  if(path.length===2&&path[1]==='status'&&method==='PUT'){
    const input=z.object({status:z.enum(['RUNNING','PAUSED','CANCELLED']),consent:z.boolean().optional()}).strict().parse(await request.json());
    const campaign=await campaignFor(path[0],organizationId);
    if(input.status==='PAUSED'){
      // Pause only needs to fence the campaign. The sender control can be held
      // by another worker during a submission, and must keep its active claim
      // and cooldown. Claiming and final handoff both write the campaign in
      // their transaction, so an earlier RUNNING snapshot cannot send through
      // this atomic status change.
      const changed=await db.whatsAppBulkCampaign.updateMany({where:{id:campaign.id,organizationId,status:{notIn:['COMPLETED','CANCELLED']}},data:{status:'PAUSED',version:{increment:1}}});
      if(!changed.count){
        const current=await campaignFor(campaign.id,organizationId);
        throw new AppError(409,current.status==='COMPLETED'?'This campaign has already completed.':'This campaign was cancelled.');
      }
      try{await db.auditLog.create({data:{userId:user.id,action:'PAUSED_WHATSAPP_BULK_CAMPAIGN',entityType:'whatsapp-bulk',entityId:campaign.id}});}catch(error){
        const code=(error as {code?:unknown})?.code;
        console.error(JSON.stringify({event:'bulk_campaign_audit_failed',code:typeof code==='string'&&/^P\d{4}$/.test(code)?code:'UNKNOWN'}));
      }
      wakeWhatsAppWorker();return detail(campaign.id,organizationId);
    }
    if(input.status==='RUNNING')await requireWhatsAppWorker();
    await transact(async tx=>{
      const control=await lockAccount(tx,campaign.senderId);
      const current=await tx.whatsAppBulkCampaign.findFirst({where:{id:campaign.id,organizationId}});
      if(!current)throw new AppError(404,'Bulk campaign not found.');
      if(input.status==='RUNNING'){
        if(!current.consent&&input.consent!==true)throw new AppError(400,'Confirm that these contacts agreed to receive your messages.');
        if(['COMPLETED','CANCELLED'].includes(current.status))throw new AppError(409,'This campaign has finished. Create a new campaign or retry its failed recipients.');
        const sender=await tx.sender.findFirst({where:{id:current.senderId,organizationId,provider:'WEB'},select:{status:true}});
        if(sender?.status!=='CONNECTED')throw new AppError(409,'Connect the selected WhatsApp account before starting.','DISCONNECTED');
        if(await tx.whatsAppBulkCampaign.findFirst({where:{senderId:current.senderId,id:{not:current.id},status:'RUNNING'}}))throw new AppError(409,'Another bulk campaign is running on this account. Pause it first.');
        if(await tx.whatsAppBulkMessage.findFirst({where:{senderId:current.senderId,status:'UNCERTAIN'}}))throw new AppError(409,'Review the uncertain message on this account before sending more.');
        if(control.activeMessageId){const active=await tx.whatsAppBulkMessage.findUnique({where:{id:control.activeMessageId}});if(active&&active.campaignId!==current.id)throw new AppError(409,'Another message is still being submitted on this account.');}
        await tx.whatsAppBulkCampaign.update({where:{id:current.id},data:{status:'RUNNING',consent:true,startedAt:current.startedAt||new Date(),finishedAt:null,error:null,nextSendAt:new Date(Math.max(Date.now(),control.nextSendAt||0)),version:{increment:1}}});
        await refreshCampaign(tx,current.id);
      }else{
        if(current.status==='COMPLETED')throw new AppError(409,'This campaign has already completed.');
        if(current.status==='CANCELLED'&&input.status!=='CANCELLED')throw new AppError(409,'This campaign was cancelled.');
        await tx.whatsAppBulkCampaign.update({where:{id:current.id},data:{status:input.status,...(input.status==='CANCELLED'?{finishedAt:new Date(),nextSendAt:null}:{}),version:{increment:1}}});
        if(input.status==='CANCELLED'){
          await tx.whatsAppBulkMessage.updateMany({where:{campaignId:current.id,OR:[{status:'PENDING'},{status:'PROCESSING',sendStartedAt:null}]},data:{status:'CANCELLED',claimToken:null,error:null}});
          if(control.activeMessageId&&!await tx.whatsAppBulkMessage.findFirst({where:{id:control.activeMessageId,status:{in:['PROCESSING','UNCERTAIN']}}}))await saveControl(tx,current.senderId,{...control,activeMessageId:null,claimToken:null});
        }
      }
      await tx.auditLog.create({data:{userId:user.id,action:`${input.status}_WHATSAPP_BULK_CAMPAIGN`,entityType:'whatsapp-bulk',entityId:current.id}});
    });
    wakeWhatsAppWorker();return detail(campaign.id,organizationId);
  }
  if(path.length===2&&path[1]==='retry-failed'&&method==='POST'){
    const campaign=await campaignFor(path[0],organizationId);
    await transact(async tx=>{
      await lockAccount(tx,campaign.senderId);
      const current=await tx.whatsAppBulkCampaign.findUniqueOrThrow({where:{id:campaign.id}});
      if(['RUNNING','CANCELLED'].includes(current.status)||await tx.whatsAppBulkMessage.findFirst({where:{campaignId:campaign.id,status:{in:['PROCESSING','UNCERTAIN']}}}))throw new AppError(409,'Pause this campaign and resolve uncertain sends before retrying failed recipients.');
      const changed=await tx.whatsAppBulkMessage.updateMany({where:{campaignId:campaign.id,status:'FAILED'},data:{status:'PENDING',error:null,claimToken:null,sendStartedAt:null,providerMessageId:null}});
      if(!changed.count)throw new AppError(400,'There are no failed recipients to retry.');
      await tx.whatsAppBulkCampaign.update({where:{id:campaign.id},data:{status:'PAUSED',finishedAt:null,error:null,version:{increment:1}}});
    });return detail(campaign.id,organizationId);
  }
  if(path[0]==='messages'&&path.length===3&&path[2]==='resolve'&&method==='PUT'){
    const {resolution}=z.object({resolution:z.enum(['SENT','NOT_SENT'])}).strict().parse(await request.json());
    const saved=await db.whatsAppBulkMessage.findFirst({where:{id:path[1],organizationId,status:'UNCERTAIN'}});
    if(!saved)throw new AppError(404,'Uncertain bulk message not found.');
    await transact(async tx=>{
      const control=await lockAccount(tx,saved.senderId),message=await tx.whatsAppBulkMessage.findFirst({where:{id:saved.id,organizationId,status:'UNCERTAIN'}});
      if(!message)throw new AppError(409,'This message has already been resolved.');
      const campaign=await tx.whatsAppBulkCampaign.findUniqueOrThrow({where:{id:message.campaignId}});
      const cancelled=campaign.status==='CANCELLED';
      await tx.whatsAppBulkMessage.update({where:{id:message.id},data:{status:resolution==='SENT'?'SUBMITTED':cancelled?'CANCELLED':'PENDING',claimToken:null,error:null,...(resolution==='SENT'?{submittedAt:new Date()}:{sendStartedAt:null,providerMessageId:null})}});
      await saveControl(tx,message.senderId,{...control,activeMessageId:null,claimToken:null});
      await tx.whatsAppBulkCampaign.update({where:{id:campaign.id},data:{status:cancelled?'CANCELLED':'PAUSED',error:null,version:{increment:1}}});
      await tx.auditLog.create({data:{userId:user.id,action:`RESOLVE_WHATSAPP_BULK_${resolution}`,entityType:'whatsapp-bulk-message',entityId:message.id}});
    });return detail(saved.campaignId,organizationId);
  }
  if(path.length===1&&method==='DELETE'){
    const campaign=await campaignFor(path[0],organizationId);
    await transact(async tx=>{
      await lockAccount(tx,campaign.senderId);
      const current=await tx.whatsAppBulkCampaign.findFirst({where:{id:campaign.id,organizationId}});
      if(!current)throw new AppError(404,'Bulk campaign not found.');
      if(current.status==='RUNNING'||await tx.whatsAppBulkMessage.findFirst({where:{campaignId:current.id,status:{in:['PROCESSING','UNCERTAIN']}}}))throw new AppError(409,'Pause sending and resolve uncertain messages before deleting this campaign.');
      await tx.setting.upsert({where:{key:`whatsapp-bulk-deleted:${current.id}`},create:{key:`whatsapp-bulk-deleted:${current.id}`,value:{at:Date.now()}},update:{value:{at:Date.now()}}});
      await tx.whatsAppBulkMessage.deleteMany({where:{campaignId:current.id,organizationId}});
      await tx.whatsAppBulkCampaign.delete({where:{id:current.id}});
      await tx.auditLog.create({data:{userId:user.id,action:'DELETE_WHATSAPP_BULK_CAMPAIGN',entityType:'whatsapp-bulk',entityId:current.id}});
    });return {deleted:true};
  }
  throw new AppError(404,'Bulk messaging endpoint not found.');
}

export async function assertBulkSubmission(id:string,senderId:string,claimToken?:string){
  if(!claimToken)throw new AppError(409,'This bulk message has no active sending claim.','WORK_CANCELLED');
  await transact(async tx=>{
    const control=await lockAccount(tx,senderId);
    const message=await tx.whatsAppBulkMessage.findFirst({where:{id,senderId,status:'PROCESSING',claimToken}});
    if(!message||control.activeMessageId!==id||control.claimToken!==claimToken)throw new AppError(409,'This bulk message was cancelled or lost its sending claim.','WORK_CANCELLED');
    const campaign=await tx.whatsAppBulkCampaign.findFirst({where:{id:message.campaignId,organizationId:message.organizationId,senderId,status:'RUNNING',consent:true}});
    if(!campaign)throw new AppError(409,'This bulk campaign is paused or cancelled.','PAUSED');
    if(Date.now()<(control.nextSendAt||0))throw new AppError(409,'Waiting for the next bulk sending time.','PAUSED');
    if((await tx.sender.findFirst({where:{id:senderId,organizationId:message.organizationId,provider:'WEB'},select:{status:true}}))?.status!=='CONNECTED')throw new AppError(409,'The bulk sending account disconnected.','DISCONNECTED');
    if(await optedOut(tx,message.organizationId,senderId,message.phone))throw new AppError(409,'This recipient opted out.','WORK_CANCELLED');
    await tx.whatsAppBulkCampaign.update({where:{id:campaign.id},data:{version:{increment:1}}});
    const changed=await tx.whatsAppBulkMessage.updateMany({where:{id,senderId,status:'PROCESSING',claimToken},data:{sendStartedAt:message.sendStartedAt||new Date()}});
    if(!changed.count)throw new AppError(409,'This bulk message no longer owns its send.','WORK_CANCELLED');
  });
}
export async function reserveBulkProviderMessage(id:string,senderId:string,claimToken:string|undefined,providerMessageId:string){
  if(!claimToken)throw new AppError(409,'This bulk message has no sending claim.','WORK_CANCELLED');
  await transact(async tx=>{
    const control=await lockAccount(tx,senderId);
    const message=await tx.whatsAppBulkMessage.findFirst({where:{id,senderId,status:'PROCESSING',claimToken}});
    if(!message||control.activeMessageId!==id||control.claimToken!==claimToken||!await tx.whatsAppBulkCampaign.findFirst({where:{id:message.campaignId,senderId,organizationId:message.organizationId,status:'RUNNING'}}))throw new AppError(409,'This bulk message was cancelled.','WORK_CANCELLED');
    await tx.whatsAppBulkMessage.update({where:{id},data:{providerMessageId}});
  });
}

async function finishAttempt(message:Message,status:'SUBMITTED'|'FAILED'|'UNCERTAIN',error:string|null,providerMessageId?:string){
  await transact(async tx=>{
    const control=await lockAccount(tx,message.senderId),current=await tx.whatsAppBulkMessage.findFirst({where:{id:message.id,status:'PROCESSING',claimToken:message.claimToken}});
    if(!current)return;
    const nextSendAt=Date.now()+bulkDelayMilliseconds();
    await tx.whatsAppBulkMessage.update({where:{id:current.id},data:{status,claimToken:null,error,...(status==='SUBMITTED'?{submittedAt:new Date(),providerMessageId:providerMessageId||current.providerMessageId}:{})}});
    await saveControl(tx,current.senderId,{...control,nextSendAt,activeMessageId:status==='UNCERTAIN'?current.id:null,claimToken:null});
    const campaign=await tx.whatsAppBulkCampaign.findUnique({where:{id:current.campaignId}});
    if(campaign)await tx.whatsAppBulkCampaign.update({where:{id:campaign.id},data:{nextSendAt:new Date(nextSendAt),...(status==='UNCERTAIN'?{status:campaign.status==='CANCELLED'?'CANCELLED':'NEEDS_REVIEW',error}:{}),version:{increment:1}}});
    await refreshCampaign(tx,current.campaignId);
  });
}
async function releaseUnsent(message:Message,error:AppError){
  await transact(async tx=>{
    const control=await lockAccount(tx,message.senderId),current=await tx.whatsAppBulkMessage.findFirst({where:{id:message.id,status:'PROCESSING',claimToken:message.claimToken}});
    if(!current)return;
    // Providers use these typed errors before their handoff, so retry is safe
    // even when the final guard ran before a disconnect check.
    const campaign=await tx.whatsAppBulkCampaign.findUnique({where:{id:current.campaignId}});
    const skipped=await optedOut(tx,current.organizationId,current.senderId,current.phone);
    await tx.whatsAppBulkMessage.update({where:{id:current.id},data:{status:skipped?'SKIPPED':campaign?.status==='CANCELLED'?'CANCELLED':'PENDING',claimToken:null,sendStartedAt:null,providerMessageId:null,error:skipped?'Recipient opted out.':error.code==='DISCONNECTED'?'Waiting for the selected WhatsApp account to reconnect.':null}});
    if(control.activeMessageId===current.id)await saveControl(tx,current.senderId,{...control,activeMessageId:null,claimToken:null});
    if(campaign)await tx.whatsAppBulkCampaign.update({where:{id:campaign.id},data:{error:error.code==='DISCONNECTED'?'Waiting for the selected WhatsApp account to reconnect.':null,version:{increment:1}}});
    await refreshCampaign(tx,current.campaignId);
  });
}
async function processCampaign(id:string,providerOverride?:WhatsAppProvider){
  const initial=await db.whatsAppBulkCampaign.findUnique({where:{id},select:fields});if(!initial)return;
  if(initial.status!=='RUNNING'||!initial.consent)return;
  // Advisory reads avoid rewriting the account lock on every idle worker tick.
  // Every decision is checked again inside the claim transaction below.
  const waiting=(await db.setting.findUnique({where:{key:accountKey(initial.senderId)},select:{value:true}}))?.value as AccountControl|null;
  if(waiting?.activeMessageId||Date.now()<(waiting?.nextSendAt||0))return;
  const claimed=await transact(async tx=>{
    const control=await lockAccount(tx,initial.senderId);
    const campaign=await tx.whatsAppBulkCampaign.findFirst({where:{id,status:'RUNNING',consent:true},select:fields});
    if(!campaign||control.activeMessageId||Date.now()<(control.nextSendAt||0))return null;
    const sender=await tx.sender.findFirst({where:{id:campaign.senderId,organizationId:campaign.organizationId,provider:'WEB'}});
    if(sender?.status!=='CONNECTED')return null;
    if(await tx.whatsAppBulkMessage.findFirst({where:{senderId:sender.id,status:{in:['PROCESSING','UNCERTAIN']}}}))return null;
    const message=await tx.whatsAppBulkMessage.findFirst({where:{campaignId:id,status:'PENDING'},orderBy:{position:'asc'}});
    if(!message){await refreshCampaign(tx,id);return null;}
    if(message.phone===sender.phone||await optedOut(tx,message.organizationId,sender.id,message.phone)){
      await tx.whatsAppBulkMessage.update({where:{id:message.id},data:{status:'SKIPPED',error:'Recipient opted out or is the sending account.'}});await refreshCampaign(tx,id);return null;
    }
    const claimToken=opaqueToken();
    const current=await tx.whatsAppBulkMessage.update({where:{id:message.id},data:{status:'PROCESSING',claimToken,processingAt:new Date(),sendStartedAt:null,error:null,attempts:{increment:1}}});
    await tx.whatsAppBulkCampaign.update({where:{id:campaign.id},data:{error:null,version:{increment:1}}});
    await saveControl(tx,sender.id,{...control,activeMessageId:message.id,claimToken});
    return {campaign,sender,message:current};
  });
  if(!claimed)return;
  const {campaign,sender,message}=claimed;
  try{
    let attachment:BulkAttachmentData|undefined;
    if(campaign.attachmentName){const saved=await db.whatsAppBulkCampaign.findUnique({where:{id:campaign.id},select:{encryptedAttachment:true}});if(!saved?.encryptedAttachment)throw new AppError(400,'The saved attachment is unavailable.');attachment={data:Buffer.from(decrypt(saved.encryptedAttachment),'base64'),filename:campaign.attachmentName,mimeType:campaign.attachmentMime!};}
    const result=await (providerOverride||whatsappProvider(sender)).sendMessage({to:message.phone,body:decrypt(campaign.encryptedBody),parameters:[],purpose:'WHATSAPP_BULK',messageId:message.id,bulkClaimToken:message.claimToken!,...(attachment?{attachment}:{})});
    if(!result.id)throw new UncertainDelivery('WhatsApp returned no submission identifier.');
    await finishAttempt(message,'SUBMITTED',null,result.id);
  }catch(error){
    if(error instanceof AppError&&['DISCONNECTED','PAUSED','WORK_CANCELLED'].includes(error.code)){await releaseUnsent(message,error);return;}
    const uncertain=error instanceof UncertainDelivery||!(error instanceof AppError);
    await finishAttempt(message,uncertain?'UNCERTAIN':'FAILED',uncertain?'WhatsApp acceptance is uncertain. Check the selected account before confirming or retrying.':(error as AppError).message);
  }
}
async function recoverStaleMessages(){
  const stale=await db.whatsAppBulkMessage.findMany({where:{status:'PROCESSING',processingAt:{lt:new Date(Date.now()-5*60000)}},take:100});
  for(const message of stale){
    if(message.sendStartedAt)await finishAttempt(message,'UNCERTAIN','The worker stopped during submission. Verify this message in WhatsApp.');
    else await releaseUnsent(message,new AppError(409,'The worker stopped before sending.','WORK_CANCELLED'));
  }
}
export async function processBulkMessaging(providerOverride?:WhatsAppProvider){
  await ensureBulkMessagingStorage();await recoverStaleMessages();
  const senders=await db.sender.findMany({where:{provider:'WEB',status:'CONNECTED'},select:{id:true}});
  if(!senders.length)return;
  // Disconnected queues stay durable but must not consume the dispatch page.
  const campaigns=await db.whatsAppBulkCampaign.findMany({where:{senderId:{in:senders.map(sender=>sender.id)},status:'RUNNING',OR:[{nextSendAt:null},{nextSendAt:{lte:new Date()}}]},select:{id:true,senderId:true},orderBy:{createdAt:'asc'},take:20});
  const seen=new Set<string>();
  await Promise.all(campaigns.filter(campaign=>{if(seen.has(campaign.senderId))return false;seen.add(campaign.senderId);return true;}).map(campaign=>processCampaign(campaign.id,providerOverride)));
}
export async function receiveBulkMessagingReply(event:IncomingWhatsAppMessage){
  if(event.source==='AUTO_GREETING'||!FOLLOWUP_OPT_OUT_WORDS.includes(event.body.trim().toLowerCase().replace(/[.!?]+$/,'').trim()))return;
  const phone=normalizeBulkPhone(event.from);if(!phone)return;
  await ensureBulkMessagingStorage();
  const sender=await db.sender.findFirst({where:{id:event.accountId,provider:'WEB'},select:{id:true,organizationId:true,phone:true}});
  if(!sender||sender.phone===phone)return;
  await transact(async tx=>{
    const control=await lockAccount(tx,sender.id),key=optOutKey(sender.organizationId,sender.id,phone);
    await tx.setting.upsert({where:{key},create:{key,value:{at:Date.now()}},update:{value:{at:Date.now()}}});
    const followupKey=followupOptOutKey(sender.organizationId,sender.id,phone),previous=(await tx.setting.findUnique({where:{key:followupKey}}))?.value as {deletedAt?:number;latestInboundAt?:number}|null;
    await tx.setting.upsert({where:{key:followupKey},create:{key:followupKey,value:{deletedAt:Date.now(),latestInboundAt:event.timestamp,optedOut:true}},update:{value:{deletedAt:previous?.deletedAt||Date.now(),latestInboundAt:Math.max(previous?.latestInboundAt||0,event.timestamp||0),optedOut:true}}});
    const affected=await tx.whatsAppBulkMessage.findMany({where:{organizationId:sender.organizationId,senderId:sender.id,phone,status:{in:['PENDING','PROCESSING']}},select:{id:true,campaignId:true,sendStartedAt:true,status:true}});
    const stoppable=affected.filter(message=>message.status==='PENDING'||!message.sendStartedAt);
    if(stoppable.length)await tx.whatsAppBulkMessage.updateMany({where:{id:{in:stoppable.map(message=>message.id)}},data:{status:'SKIPPED',claimToken:null,error:'Recipient opted out.'}});
    if(control.activeMessageId&&stoppable.some(message=>message.id===control.activeMessageId))await saveControl(tx,sender.id,{...control,activeMessageId:null,claimToken:null});
    for(const id of new Set(affected.map(message=>message.campaignId)))await refreshCampaign(tx,id);
  });
}
