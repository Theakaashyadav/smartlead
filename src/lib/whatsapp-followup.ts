import {z} from 'zod';
import {Prisma,type WhatsAppFollowupRule,type WhatsAppFollowupConversation,type WhatsAppFollowupMessage,type User} from '@/generated/mongo';
import {db,databaseTransaction} from './db';
import {AppError,audit,decrypt,encrypt,hash,opaqueToken} from './security';
import {phoneSchema,requiredWhatsappDestinationSchema,whatsappDestinationSchema} from './validation';
import {requireWhatsAppWorker} from './worker-status';
import {wakeWhatsAppWorker} from './whatsapp-worker-wake';
import {UncertainDelivery,whatsappProvider,type WhatsAppProvider} from './whatsapp';
import {ensureWhatsAppFollowupStorage} from './whatsapp-followup-storage';
import {recentWhatsAppAdContext,whatsappAdContextAction,whatsappAdEvidence,enrichWhatsAppAdConversations} from './whatsapp-ad-context';
import {FOLLOWUP_OPT_OUT_WORDS,normalizeFollowupTrigger,type FollowupConfig,type FollowupRule,type FollowupConversation,type FollowupConversationDetail,type FollowupState,type FollowupAnswer,type IncomingWhatsAppMessage} from './whatsapp-followup-shared';
export {ensureWhatsAppFollowupStorage} from './whatsapp-followup-storage';

type Tx=Prisma.TransactionClient;
type Snapshot=FollowupConfig&{revision:string;ruleName:string;testModeActivatedAt?:number|null};
type Conversation=WhatsAppFollowupConversation;
type Outgoing=WhatsAppFollowupMessage;
const json=(value:unknown)=>JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const customerKinds=new Set(['GREETING','QUESTION_PROMPT','QUESTION','REMINDER','CLARIFICATION','THANKS']);
const indexedCustomerKinds=new Set(['QUESTION_PROMPT','QUESTION','REMINDER','CLARIFICATION']);
const forwardKinds=new Set(['LEAD','LEAD_PART']);
const sharingKinds=new Set([...forwardKinds,'EXECUTIVE','OWNER']);
const disconnectedAccount=(kind:string)=>sharingKinds.has(kind)?'Reconnect the WhatsApp account used to share leads and notifications.':'Reconnect the WhatsApp account that receives leads and asks questions.';
const stopped=new Set(['PAUSED','OPTED_OUT']);
const windowMs=24*60*60000;
const optOut=(text:string)=>FOLLOWUP_OPT_OUT_WORDS.includes(text.trim().toLowerCase().replace(/[.!?]+$/,'').trim());
const questionSchema=z.object({id:z.string().trim().min(1).max(100),text:z.string().trim().min(1).max(500),options:z.array(z.string().trim().min(1).max(100)).min(2).max(12).optional()}).superRefine((question,ctx)=>{
  if(!question.options)return;
  if(question.text.length>255)ctx.addIssue({code:'custom',path:['text'],message:'Multiple-choice questions can contain up to 255 characters.'});
  if(new Set(question.options.map(option=>option.toLowerCase())).size!==question.options.length)ctx.addIssue({code:'custom',path:['options'],message:'Use a different label for each answer option.'});
  if(question.options.some(optOut))ctx.addIssue({code:'custom',path:['options'],message:'Answer options cannot use STOP or another opt-out phrase.'});
});
const recipientSchema=z.object({name:z.string().trim().min(1).max(100),phone:requiredWhatsappDestinationSchema,leadCount:z.number().int().min(1).max(1000)});
const immediateFields={greeting:'',completionMessage:'',questions:[],maxReminders:0 as const,reminderAfterMinutes:30};
const configSchema=z.preprocess(value=>value&&typeof value==='object'&&!Array.isArray(value)&&(value as {sendTiming?:unknown}).sendTiming==='IMMEDIATE'?{...value,...immediateFields}:value,z.object({
  accountId:z.string().trim().min(1).max(200),name:z.string().trim().min(1).max(100),fallbackProject:z.string().trim().min(1).max(120),
  sharingAccountId:z.string().trim().min(1).max(200).optional(),
  testMode:z.boolean().default(false),
  triggerMessage:z.string().trim().max(2000).default(''),
  greeting:z.string().trim().max(2000).default(''),completionMessage:z.string().trim().max(2000).default(''),
  questions:z.array(questionSchema).max(20).default([]),sendTiming:z.enum(['IMMEDIATE','AFTER_ANSWERS']),
  recipients:z.array(recipientSchema).min(1).max(100),executiveNotificationPhone:whatsappDestinationSchema.transform(value=>value||null),notificationPhone:whatsappDestinationSchema.transform(value=>value||null),
  adMappings:z.array(z.object({match:z.string().trim().min(1).max(500),project:z.string().trim().min(1).max(120)})).max(25).default([]),
  reminderAfterMinutes:z.number().int().min(5).max(720).default(30),maxReminders:z.union([z.literal(0),z.literal(1),z.literal(2)]).default(0),
}).superRefine((value,ctx)=>{
  if(value.sendTiming==='AFTER_ANSWERS'){
    if(!value.greeting)ctx.addIssue({code:'custom',path:['greeting'],message:'Write the greeting that new leads should receive.'});
    if(!value.questions.length)ctx.addIssue({code:'custom',path:['questions'],message:'Add at least one question before sharing leads after answers.'});
  }
  if(new Set(value.questions.map(q=>q.id)).size!==value.questions.length)ctx.addIssue({code:'custom',path:['questions'],message:'Use a different ID for each question.'});
  if(new Set(value.recipients.map(r=>r.phone)).size!==value.recipients.length)ctx.addIssue({code:'custom',path:['recipients'],message:'Select each recipient only once.'});
  for(const key of ['executiveNotificationPhone','notificationPhone'] as const)if(value[key]&&value.recipients.some(r=>r.phone===value[key]))ctx.addIssue({code:'custom',path:[key],message:'Choose notifications separately from lead recipients.'});
}));

async function transact<T>(work:(tx:Tx)=>Promise<T>):Promise<T>{
  for(let attempt=0;attempt<5;attempt++)try{return await databaseTransaction(work);}catch(error){
    if(!['P2034','P1008','P2028','P2002'].includes((error as {code?:string}).code||'')||attempt===4)throw error;
    await new Promise(resolve=>setTimeout(resolve,30*(attempt+1)));
  }
  throw new Error('Follow-up transaction retry exhausted');
}
const snapshot=(value:Prisma.JsonValue)=>{const config=value as unknown as Snapshot;return {...config,sharingAccountId:config.sharingAccountId||config.accountId,testMode:config.testMode===true};};
const senderFor=(conversation:Conversation,kind:string)=>sharingKinds.has(kind)?snapshot(conversation.config).sharingAccountId||conversation.senderId:conversation.senderId;
async function lockAccount(tx:Tx,senderId:string){
  const key=`whatsapp-followup-account:${senderId}`;
  await tx.setting.upsert({where:{key},create:{key,value:{revision:opaqueToken()}},update:{value:{revision:opaqueToken()}}});
}
async function uniqueTrigger(tx:Tx,accountId:string,triggerMessage:string,exceptId?:string){
  const rules=await tx.whatsAppFollowupRule.findMany({where:{senderId:accountId,...(exceptId?{id:{not:exceptId}}:{})}});
  if(rules.some(rule=>normalizeFollowupTrigger(snapshot(rule.config).triggerMessage||'')===normalizeFollowupTrigger(triggerMessage)))throw new AppError(409,'Another follow-up on this WhatsApp account uses this automatic message. Use a unique message for each follow-up.');
}
const contactDeletionKey=(organizationId:string,senderId:string,phone:string)=>`whatsapp-followup-deleted-contact:${hash(`${organizationId}:${senderId}:${phone}`)}`;
type DeletedContact={deletedAt:number;latestInboundAt:number;optedOut:boolean};
async function rememberDeletedContacts(tx:Tx,conversations:Conversation[]){
  for(const conversation of conversations){
    const key=contactDeletionKey(conversation.organizationId,conversation.senderId,conversation.phone);
    const previous=(await tx.setting.findUnique({where:{key}}))?.value as DeletedContact|null;
    await tx.setting.upsert({where:{key},create:{key,value:{deletedAt:Date.now(),latestInboundAt:conversation.lastInboundAt.getTime(),optedOut:conversation.status==='OPTED_OUT'}},update:{value:{deletedAt:Date.now(),latestInboundAt:Math.max(previous?.latestInboundAt||0,conversation.lastInboundAt.getTime()),optedOut:previous?.optedOut===true||conversation.status==='OPTED_OUT'}}});
  }
}
async function deleteConversations(tx:Tx,where:Prisma.WhatsAppFollowupConversationWhereInput,organizationId:string){
  const conversations=await tx.whatsAppFollowupConversation.findMany({where});
  const conversationIds=conversations.map(conversation=>conversation.id);
  if(!conversationIds.length)return 0;
  const messageWhere={organizationId,conversationId:{in:conversationIds}};
  if(await tx.whatsAppFollowupMessage.findFirst({where:{...messageWhere,status:'PROCESSING',sendStartedAt:{not:null}},select:{id:true}}))throw new AppError(409,'A follow-up message is being sent. Wait for it to finish, then delete again.','FOLLOWUP_BUSY');
  // These deletes conflict with the worker's final conversation/message writes:
  // either its send starts first and deletion waits, or deletion revokes it.
  await rememberDeletedContacts(tx,conversations);
  const messages=await tx.whatsAppFollowupMessage.findMany({where:messageWhere,select:{id:true}});
  if(messages.length)await tx.job.deleteMany({where:{organizationId,type:'WHATSAPP_FOLLOWUP',entityId:{in:messages.map(message=>message.id)}}});
  await tx.whatsAppFollowupIncoming.deleteMany({where:messageWhere});
  await tx.whatsAppFollowupMessage.deleteMany({where:messageWhere});
  await tx.whatsAppFollowupConversation.deleteMany({where:{organizationId,id:{in:conversationIds}}});
  return conversations.length;
}
const answers=(conversation:Conversation)=>(conversation.answers||[]) as unknown as FollowupAnswer[];
const cleanName=(name:string|null|undefined,phone:string)=>(name||'').replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,150)||phone;
function render(text:string,conversation:Pick<Conversation,'name'|'project'|'phone'>){return text.replaceAll('{name}',conversation.name===conversation.phone?'there':conversation.name).replaceAll('{project}',conversation.project).replaceAll('{phone}',conversation.phone);}
function projectFor(config:FollowupConfig,ad:IncomingWhatsAppMessage['ad']){
  return ad?whatsappAdEvidence(ad,config).project||config.fallbackProject:config.fallbackProject;
}
const messageId=(conversationId:string,stage:string)=>hash(`whatsapp-followup:${conversationId}:${stage}`);
async function kick(tx:Tx,message:Outgoing){
  if(message.status!=='QUEUED')return;
  if(message.dependsOnId&&(await tx.whatsAppFollowupMessage.findUnique({where:{id:message.dependsOnId},select:{status:true}}))?.status!=='SUBMITTED')return;
  const key=`whatsapp-followup:${message.id}`;
  const job=await tx.job.findUnique({where:{key}});
  if(!job)await tx.job.create({data:{key,type:'WHATSAPP_FOLLOWUP',entityId:message.id,organizationId:message.organizationId}});
  else if(job.status!=='PROCESSING')await tx.job.update({where:{id:job.id},data:{status:'PENDING',runAt:new Date(),error:null,lockedAt:null,lockToken:null,attempts:0}});
}
type PollPayload={kind:'POLL';options:string[]};
function pollPayload(message:Outgoing):PollPayload|null{
  if(!message.encryptedPayload)return null;
  const value=JSON.parse(decrypt(message.encryptedPayload)) as Partial<PollPayload>;
  return value.kind==='POLL'&&Array.isArray(value.options)&&value.options.every(option=>typeof option==='string')?{kind:'POLL',options:value.options}:null;
}
function activityBody(message:Outgoing){
  const body=decrypt(message.encryptedBody),poll=message.kind==='QUESTION'?pollPayload(message):null;
  return poll?`${body}\n\n${poll.options.map((option,index)=>`${index+1}. ${option}`).join('\n')}`:body;
}
function selectedOption(options:string[],text:string){
  const value=text.trim();
  return options.find(option=>option.toLowerCase()===value.toLowerCase())||(/^\d+$/.test(value)?options[Number(value)-1]:undefined);
}
async function queue(tx:Tx,conversation:Conversation,stage:string,kind:string,body:string,recipient=conversation.phone,questionIndex:number|null=null,dependsOnId:string|null=null,payload?:PollPayload){
  const id=messageId(conversation.id,stage);
  const message=await tx.whatsAppFollowupMessage.upsert({where:{id},create:{id,organizationId:conversation.organizationId,conversationId:conversation.id,senderId:senderFor(conversation,kind),kind,questionIndex,recipient,encryptedBody:encrypt(body),dependsOnId,...(payload?{encryptedPayload:encrypt(JSON.stringify(payload))}:{})},update:{}});
  await kick(tx,message);return message;
}
async function queueQuestion(tx:Tx,conversation:Conversation,index:number,dependsOnId:string|null=null){
  const question=snapshot(conversation.config).questions[index];
  const body=render(question.text,conversation);
  let preceding=dependsOnId;
  if(question.options&&body.length>255)preceding=(await queue(tx,conversation,`question-prompt:${index}`,'QUESTION_PROMPT',body,conversation.phone,index,preceding)).id;
  return queue(tx,conversation,`question:${index}`,'QUESTION',question.options&&body.length>255?`Question ${index+1}: choose one answer`:body,conversation.phone,index,preceding,question.options?{kind:'POLL',options:question.options}:undefined);
}
async function cancelQueued(tx:Tx,conversationId:string,onlyCustomer=false,questionIndex?:number){
  const where={conversationId,status:'QUEUED',...(onlyCustomer?{kind:{in:[...customerKinds]}}:{}),...(questionIndex===undefined?{}:{questionIndex})};
  const messages=await tx.whatsAppFollowupMessage.findMany({where,select:{id:true}});
  await tx.whatsAppFollowupMessage.updateMany({where,data:{status:'CANCELLED',error:null}});
  if(messages.length)await tx.job.updateMany({where:{type:'WHATSAPP_FOLLOWUP',entityId:{in:messages.map(m=>m.id)},status:{in:['PENDING','DEAD']}},data:{status:'COMPLETED',error:null,lockedAt:null,lockToken:null}});
}
function leadBody(conversation:Conversation,config:Snapshot){
  const base=`Hello, you got a new lead\nProject – *${conversation.project}*\nName: *${conversation.name}*\nPhone: *${conversation.phone}*`;
  if(config.sendTiming==='IMMEDIATE')return base;
  const purpose=conversation.ad?whatsappAdEvidence(conversation.ad as IncomingWhatsAppMessage['ad']&{},config).purpose:null;
  const enquiry=purpose&&purpose.trim().toLowerCase()!==conversation.project.trim().toLowerCase()?`\nEnquiry: ${purpose}`:'';
  return `${base}${enquiry}\n\n${answers(conversation).map(answer=>`${answer.question}\n${answer.answer}`).join('\n\n')}`;
}
async function queueForward(tx:Tx,conversation:Conversation){
  if(conversation.forwardStatus!=='NOT_READY')return;
  const config=snapshot(conversation.config);
  // A revision has its own rotation; editing a flow never redirects an older lead.
  const key=`whatsapp-followup-cursor:${conversation.ruleId}:${config.revision}`;
  const saved=await tx.setting.findUnique({where:{key}});
  const cursor=Number((saved?.value as {cursor?:number}|null)?.cursor||0);
  const total=config.recipients.reduce((sum,r)=>sum+r.leadCount,0);
  let position=cursor%total;
  const recipient=config.recipients.find(person=>{if(position<person.leadCount)return true;position-=person.leadCount;return false;})!;
  await tx.setting.upsert({where:{key},create:{key,value:{cursor:(cursor+1)%total}},update:{value:{cursor:(cursor+1)%total}}});
  await tx.whatsAppFollowupRule.update({where:{id:conversation.ruleId},data:{cursor:{increment:1},version:{increment:1}}});
  const updated=await tx.whatsAppFollowupConversation.update({where:{id:conversation.id},data:{recipient:json(recipient),forwardStatus:'QUEUED'}});
  const text=Array.from(leadBody(updated,config)),parts:string[]=[];
  for(let offset=0;offset<text.length;offset+=3500)parts.push(text.slice(offset,offset+3500).join(''));
  let previous:string|null=null;
  for(const [index,part] of parts.entries()){
    const lead=await queue(tx,updated,index===0?'lead':`lead-part:${index}`,index===0?'LEAD':'LEAD_PART',parts.length===1?part:`[Lead details ${index+1}/${parts.length}]\n${part}`,recipient.phone,null,previous);
    previous=lead.id;
  }
  if(config.executiveNotificationPhone){const notification=await queue(tx,updated,'executive','EXECUTIVE',`New lead (${conversation.name}) shared to (${recipient.name}).`,config.executiveNotificationPhone,null,previous);previous=notification.id;}
  if(config.notificationPhone)await queue(tx,updated,'owner','OWNER',`New lead (${conversation.name}, ${conversation.phone}) shared to (${recipient.name})${config.executiveNotificationPhone?' and executive also updated':''}.`,config.notificationPhone,null,previous);
}
async function consumeAnswer(tx:Tx,conversation:Conversation){
  if(conversation.status!=='WAITING_ANSWER')return conversation;
  const incoming=await tx.whatsAppFollowupIncoming.findFirst({where:{conversationId:conversation.id,questionIndex:conversation.questionIndex,processed:false},orderBy:[{receivedAt:'asc'},{id:'asc'}]});
  if(!incoming)return conversation;
  const text=decrypt(incoming.encryptedBody).trim();
  const config=snapshot(conversation.config),question=config.questions[conversation.questionIndex];
  if(!question)return conversation;
  const answer=question.options?selectedOption(question.options,text):text;
  if(!answer){
    await tx.whatsAppFollowupIncoming.update({where:{id:incoming.id},data:{processed:true}});
    if(question.options||incoming.hasMedia)await queue(tx,conversation,`clarification:${conversation.questionIndex}`,'CLARIFICATION',question.options?`Please select one answer in the question above, or reply with its number.\n${question.options.map((option,index)=>`${index+1}. ${option}`).join('\n')}`:'Please reply in text so I can save your answer to this question.',conversation.phone,conversation.questionIndex);
    return consumeAnswer(tx,conversation);
  }
  await tx.whatsAppFollowupIncoming.updateMany({where:{conversationId:conversation.id,questionIndex:conversation.questionIndex,processed:false},data:{processed:true}});
  const next=[...answers(conversation),{questionId:question.id,question:question.text,answer,answeredAt:incoming.timestamp.toISOString()}];
  const index=conversation.questionIndex+1,complete=index>=config.questions.length;
  await cancelQueued(tx,conversation.id,true,conversation.questionIndex);
  const updated=await tx.whatsAppFollowupConversation.update({where:{id:conversation.id},data:{answers:json(next),questionIndex:index,status:complete?'COMPLETED':'ASKING',questionSentAt:null,error:null,version:{increment:1},...(complete?{completedAt:new Date()}: {})}});
  if(complete){
    if(config.completionMessage)await queue(tx,updated,'thanks','THANKS',render(config.completionMessage,updated));
    if(config.sendTiming==='AFTER_ANSWERS')await queueForward(tx,updated);
  }else await queueQuestion(tx,updated,index);
  return updated;
}

export async function receiveFollowupMessage(event:IncomingWhatsAppMessage){
  const from=phoneSchema.safeParse(event.from);
  if(event.from.includes('@')||!from.success||!event.messageId||!Number.isFinite(event.timestamp)||event.timestamp>Date.now()+300000)return;
  const greetingEvent=event.source==='AUTO_GREETING';
  if(greetingEvent&&(event.timestamp<Date.now()-15*60000||event.choice||!event.triggerMessage))return;
  if(event.choice&&(typeof event.choice.messageId!=='string'||!event.choice.messageId||typeof event.choice.option!=='string'))return;
  await ensureWhatsAppFollowupStorage();
  const sender=await db.sender.findFirst({where:{id:event.accountId,provider:'WEB',status:{notIn:['DISCONNECTED','DISCONNECTING']}}});
  if(!sender||sender.phone===from.data)return;
  if(!event.ad&&!event.choice){const ad=await recentWhatsAppAdContext(sender.id,from.data,event.timestamp);if(ad)event={...event,ad};}
  const incomingId=hash(`${sender.id}:${greetingEvent?'auto-greeting:':''}${event.messageId}`);
  const observed=new Date(Math.min(event.receivedAt||Date.now(),Date.now()));
  const timestamp=new Date(event.timestamp);
  await transact(async tx=>{
    await lockAccount(tx,sender.id);
    const rules=await tx.whatsAppFollowupRule.findMany({where:{senderId:sender.id,organizationId:sender.organizationId}});
    if(!rules.length||await tx.whatsAppFollowupIncoming.findUnique({where:{id:incomingId},select:{id:true}}))return;
    const where={senderId:sender.id,organizationId:sender.organizationId,phone:from.data};
    const active=await tx.whatsAppFollowupConversation.findFirst({where:{...where,status:{not:'COMPLETED'}},orderBy:{startedAt:'desc'}});
    const stopRequested=!greetingEvent&&optOut(event.body);
    // A business greeting can enroll a lead, but can never answer a question or
    // move an ongoing lead into a different advertisement's flow.
    if(greetingEvent&&active)return;
    const trigger=normalizeFollowupTrigger(event.triggerMessage||'');
    const matching=trigger?rules.filter(rule=>rule.enabled&&normalizeFollowupTrigger(snapshot(rule.config).triggerMessage||'')===trigger):[];
    const testing=!trigger&&!greetingEvent&&!event.choice?rules.filter(rule=>{
      const config=snapshot(rule.config);
      return rule.enabled&&config.testMode&&observed.getTime()>=(config.testModeActivatedAt??rule.activatedAt?.getTime()??0);
    }):[];
    const selected=matching.length===1?matching[0]:testing.length===1?testing[0]:undefined;
    if(!active&&(greetingEvent||trigger)&&!selected)return;
    const latest=active||await tx.whatsAppFollowupConversation.findFirst({where,orderBy:{startedAt:'desc'}});
    const rule=active?rules.find(rule=>rule.id===active.ruleId):selected||rules.find(rule=>rule.id===latest?.ruleId);
    if(!rule)return;
    await tx.whatsAppFollowupRule.update({where:{id:rule.id},data:{version:{increment:1}}});
    let conversation=active||(latest?.ruleId===rule.id?latest:null);
    const savedConfig=snapshot(rule.config),config=savedConfig.sendTiming==='IMMEDIATE'?{...savedConfig,...immediateFields}:savedConfig;
    let choiceAnswer:string|undefined;
    if(event.choice){
      // Poll updates never start/restart a conversation. Only the current poll
      // for this exact account and customer may provide an answer.
      if(!conversation)return;
      if(!stopRequested){
        const question=snapshot(conversation.config).questions[conversation.questionIndex];
        const poll=await tx.whatsAppFollowupMessage.findFirst({where:{organizationId:conversation.organizationId,senderId:sender.id,conversationId:conversation.id,recipient:from.data,kind:'QUESTION',questionIndex:conversation.questionIndex,providerMessageId:event.choice.messageId,status:{in:['PROCESSING','SUBMITTED','UNCERTAIN']}}});
        if(!question?.options||!poll)return;
        const payload=pollPayload(poll);
        choiceAnswer=question.options.find(option=>option.toLowerCase()===event.choice!.option.trim().toLowerCase());
        if(!choiceAnswer||!payload?.options.includes(choiceAnswer))return;
      }
    }
    const testInquiry=!greetingEvent&&config.testMode&&observed.getTime()>=(config.testModeActivatedAt??rule.activatedAt?.getTime()??0);
    // A finished test can be repeated once every queued send or review is settled.
    // Active, paused, and opted-out conversations always keep their current flow.
    const repeat=!event.choice&&conversation?.status==='COMPLETED'&&(testInquiry
      ?observed.getTime()>=Math.max((conversation.completedAt||conversation.lastInboundAt).getTime(),conversation.lastOutboundAt?.getTime()||0)&&!await tx.whatsAppFollowupMessage.findFirst({where:{conversationId:conversation.id,status:{notIn:['SUBMITTED','CANCELLED']}},select:{id:true}})
      :selected?.id===rule.id&&event.timestamp-conversation.lastInboundAt.getTime()>=windowMs);
    const creating=!conversation||!!repeat;
    if(creating){
      if(!rule.enabled||selected?.id!==rule.id||!rule.activatedAt||event.timestamp+999<rule.activatedAt.getTime())return;
      const deleted=(await tx.setting.findUnique({where:{key:contactDeletionKey(sender.organizationId,sender.id,from.data)}}))?.value as DeletedContact|null;
      if(deleted&&(deleted.optedOut||event.timestamp<=Math.max(deleted.deletedAt,deleted.latestInboundAt)||observed.getTime()<=deleted.deletedAt))return;
      if(await tx.whatsAppFollowupConversation.findFirst({where:{...where,status:'OPTED_OUT'},select:{id:true}}))return;
      conversation=await tx.whatsAppFollowupConversation.create({data:{id:hash(`${rule.id}:${event.messageId}`),organizationId:sender.organizationId,ruleId:rule.id,senderId:sender.id,phone:from.data,name:cleanName(event.name,from.data),project:projectFor(config,event.ad),ad:event.ad?json(whatsappAdEvidence(event.ad,config).ad):null,config:json(config),answers:[],lastInboundAt:timestamp,startedAt:observed,...(config.sendTiming==='IMMEDIATE'?{status:'COMPLETED',completedAt:observed}:{})}});
    }
    if(!conversation)return;
    if(greetingEvent&&!creating)return;
    await tx.whatsAppFollowupConversation.update({where:{id:conversation.id},data:{version:{increment:1}}});
    let eligible:number|null=null;
    const waiting=conversation.status==='WAITING_ANSWER'||conversation.status==='PAUSED'&&conversation.resumeStatus==='WAITING_ANSWER';
    if(!creating&&waiting&&(!conversation.questionSentAt||observed>=conversation.questionSentAt))eligible=conversation.questionIndex;
    else if(!creating&&(['ASKING','NEEDS_REVIEW'].includes(conversation.status)||conversation.status==='PAUSED'&&['ASKING','NEEDS_REVIEW'].includes(conversation.resumeStatus||''))){
      const sending=await tx.whatsAppFollowupMessage.findFirst({where:{conversationId:conversation.id,kind:'QUESTION',questionIndex:conversation.questionIndex,status:{in:['PROCESSING','UNCERTAIN']}}});
      if(sending?.sendStartedAt&&observed>=sending.sendStartedAt)eligible=conversation.questionIndex;
    }
    if(event.choice&&!stopRequested&&eligible===null)return;
    await tx.whatsAppFollowupIncoming.create({data:{id:incomingId,organizationId:conversation.organizationId,conversationId:conversation.id,senderId:sender.id,providerMessageId:`${greetingEvent?'auto-greeting:':''}${event.messageId}`,encryptedBody:encrypt((greetingEvent?event.triggerMessage!:choiceAnswer??event.body).slice(0,8000)),hasMedia:event.hasMedia,questionIndex:eligible,processed:creating||eligible===null,timestamp,receivedAt:observed}});
    const lastInboundAt=timestamp>conversation.lastInboundAt?timestamp:conversation.lastInboundAt;
    conversation=await tx.whatsAppFollowupConversation.update({where:{id:conversation.id},data:{lastInboundAt,...(event.name?{name:cleanName(event.name,from.data)}:{})}});
    if(stopRequested){
      await tx.whatsAppFollowupConversation.update({where:{id:conversation.id},data:{status:'OPTED_OUT',resumeStatus:null,error:null}});await cancelQueued(tx,conversation.id);return;
    }
    if(creating){
      const config=snapshot(conversation.config);
      if(config.sendTiming==='IMMEDIATE')await queueForward(tx,conversation);
      else{
        const greeting=await queue(tx,conversation,'greeting','GREETING',`${render(config.greeting,conversation)}\n\nReply STOP to stop automatic messages.`);
        await queueQuestion(tx,conversation,0,greeting.id);
      }
    }else if(rule.enabled&&!stopped.has(conversation.status)){
      await consumeAnswer(tx,conversation);
      for(const message of await tx.whatsAppFollowupMessage.findMany({where:{conversationId:conversation.id,status:'QUEUED'}}))await kick(tx,message);
    }
  });
  wakeWhatsAppWorker();
}

async function context(id:string,organizationId?:string){
  const message=await db.whatsAppFollowupMessage.findFirst({where:{id,...(organizationId?{organizationId}: {})}});
  if(!message)return null;
  const [conversation,sender]=await Promise.all([db.whatsAppFollowupConversation.findFirst({where:{id:message.conversationId,organizationId:message.organizationId}}),db.sender.findFirst({where:{id:message.senderId,organizationId:message.organizationId,provider:'WEB'}})]);
  if(!conversation||!sender||senderFor(conversation,message.kind)!==sender.id)return null;
  const rule=await db.whatsAppFollowupRule.findFirst({where:{id:conversation.ruleId,organizationId:conversation.organizationId,senderId:conversation.senderId}});
  return rule?{message,conversation,sender,rule}:null;
}
async function gates(state:NonNullable<Awaited<ReturnType<typeof context>>>){
  const {message,conversation,rule,sender}=state;
  if(stopped.has(conversation.status)||!rule.enabled)throw new AppError(409,'This follow-up is paused.','PAUSED');
  if(sender.status!=='CONNECTED')throw new AppError(409,disconnectedAccount(message.kind),'DISCONNECTED');
  if(customerKinds.has(message.kind)){
    if(conversation.status==='NEEDS_REVIEW')throw new AppError(409,'Review the uncertain message before continuing.','PAUSED');
    if(Date.now()-conversation.lastInboundAt.getTime()>=windowMs)throw new AppError(409,'Waiting for a new customer message before continuing this conversation.','PAUSED');
    if(indexedCustomerKinds.has(message.kind)&&message.questionIndex!==conversation.questionIndex)throw new AppError(409,'This question is no longer current.','WORK_CANCELLED');
    if(['REMINDER','CLARIFICATION'].includes(message.kind)&&conversation.status!=='WAITING_ANSWER')throw new AppError(409,'This reminder is no longer needed.','WORK_CANCELLED');
  }
  if(message.dependsOnId&&(await db.whatsAppFollowupMessage.findUnique({where:{id:message.dependsOnId},select:{status:true}}))?.status!=='SUBMITTED')throw new AppError(409,'Waiting for the preceding message to be confirmed.','PAUSED');
}
export async function assertFollowupSubmission(id:string,senderId:string,expectedClaimToken?:string){
  const state=await context(id);
  if(!state||state.message.senderId!==senderId||state.message.status!=='PROCESSING')throw new AppError(409,'This follow-up message was cancelled.','WORK_CANCELLED');
  if(expectedClaimToken&&state.message.claimToken!==expectedClaimToken)throw new AppError(409,'The worker lost ownership of this follow-up message.','WORK_CANCELLED');
  if(state.message.claimToken?.startsWith('job:')&&!await db.job.findFirst({where:{type:'WHATSAPP_FOLLOWUP',entityId:id,organizationId:state.message.organizationId,status:'PROCESSING',lockToken:state.message.claimToken.slice(4)},select:{id:true}}))throw new AppError(409,'The worker lost ownership of this follow-up message.','WORK_CANCELLED');
  await gates(state);
  await transact(async tx=>{
    const conversation=await tx.whatsAppFollowupConversation.findUnique({where:{id:state.conversation.id}});
    const rule=await tx.whatsAppFollowupRule.findUnique({where:{id:state.rule.id}});
    if(!conversation||!rule||rule.organizationId!==state.message.organizationId||rule.senderId!==conversation.senderId||senderFor(conversation,state.message.kind)!==senderId)throw new AppError(409,'This follow-up message was cancelled.','WORK_CANCELLED');
    if(stopped.has(conversation.status)||!rule.enabled)throw new AppError(409,'This follow-up is paused.','PAUSED');
    if(customerKinds.has(state.message.kind)){
      if(conversation.status==='NEEDS_REVIEW'||Date.now()-conversation.lastInboundAt.getTime()>=windowMs)throw new AppError(409,'This conversation is waiting for review or a new customer reply.','PAUSED');
      if(indexedCustomerKinds.has(state.message.kind)&&state.message.questionIndex!==conversation.questionIndex)throw new AppError(409,'This question is no longer current.','WORK_CANCELLED');
      if(['REMINDER','CLARIFICATION'].includes(state.message.kind)&&conversation.status!=='WAITING_ANSWER')throw new AppError(409,'This reminder is no longer needed.','WORK_CANCELLED');
    }
    if((await tx.sender.findFirst({where:{id:senderId,organizationId:state.message.organizationId,provider:'WEB'},select:{status:true}}))?.status!=='CONNECTED')throw new AppError(409,disconnectedAccount(state.message.kind),'DISCONNECTED');
    if(state.message.claimToken?.startsWith('job:')&&!(await tx.job.updateMany({where:{type:'WHATSAPP_FOLLOWUP',entityId:id,status:'PROCESSING',lockToken:state.message.claimToken.slice(4)},data:{lockedAt:new Date()}})).count)throw new AppError(409,'The worker lost ownership of this follow-up message.','WORK_CANCELLED');
    await tx.whatsAppFollowupConversation.update({where:{id:conversation.id},data:{version:{increment:1}}});
    await tx.whatsAppFollowupRule.update({where:{id:rule.id},data:{version:{increment:1}}});
    const changed=await tx.whatsAppFollowupMessage.updateMany({where:{id,senderId,status:'PROCESSING',claimToken:state.message.claimToken},data:{sendStartedAt:state.message.sendStartedAt||new Date()}});
    if(!changed.count)throw new AppError(409,'This follow-up no longer owns its send.','WORK_CANCELLED');
  });
}
async function submitted(tx:Tx,message:Outgoing,providerMessageId:string|null,manual=false){
  await tx.whatsAppFollowupMessage.update({where:{id:message.id},data:{status:'SUBMITTED',providerMessageId:providerMessageId??message.providerMessageId,submittedAt:new Date(),claimToken:null,error:null,...(manual?{manualResolution:'SENT'}:{})}});
  let conversation=await tx.whatsAppFollowupConversation.update({where:{id:message.conversationId},data:{lastOutboundAt:new Date(),version:{increment:1}}});
  if(forwardKinds.has(message.kind)){
    const remaining=await tx.whatsAppFollowupMessage.count({where:{conversationId:conversation.id,kind:{in:[...forwardKinds]},status:{not:'SUBMITTED'}}});
    conversation=await tx.whatsAppFollowupConversation.update({where:{id:conversation.id},data:{forwardStatus:remaining?'QUEUED':'SUBMITTED'}});
  }
  if(message.kind==='QUESTION'&&message.questionIndex===conversation.questionIndex&&conversation.status!=='OPTED_OUT'){
    conversation=await tx.whatsAppFollowupConversation.update({where:{id:conversation.id},data:{questionSentAt:message.sendStartedAt||message.submittedAt||new Date(),error:null,...(conversation.status==='PAUSED'?{resumeStatus:'WAITING_ANSWER'}:{status:'WAITING_ANSWER'})}});
    const rule=await tx.whatsAppFollowupRule.findUnique({where:{id:conversation.ruleId}});
    if(rule?.enabled&&conversation.status==='WAITING_ANSWER')await consumeAnswer(tx,conversation);
  }
  if(!stopped.has(conversation.status))for(const child of await tx.whatsAppFollowupMessage.findMany({where:{dependsOnId:message.id,status:'QUEUED'}}))await kick(tx,child);
  const outstanding=await tx.whatsAppFollowupMessage.findFirst({where:{conversationId:conversation.id,status:{in:['UNCERTAIN','FAILED']}},select:{error:true}});
  await tx.whatsAppFollowupConversation.update({where:{id:conversation.id},data:{error:outstanding?.error||null}});
}
async function uncertain(message:Outgoing,error:string,status:'UNCERTAIN'|'FAILED'='UNCERTAIN'){
  await transact(async tx=>{
    const changed=await tx.whatsAppFollowupMessage.updateMany({where:{id:message.id,status:'PROCESSING',claimToken:message.claimToken},data:{status,error,claimToken:null}});
    if(!changed.count)return;
    if(customerKinds.has(message.kind))await tx.whatsAppFollowupConversation.updateMany({where:{id:message.conversationId,status:{notIn:['PAUSED','OPTED_OUT']}},data:{status:'NEEDS_REVIEW',error}});
    else if(forwardKinds.has(message.kind))await tx.whatsAppFollowupConversation.update({where:{id:message.conversationId},data:{forwardStatus:status==='UNCERTAIN'?'UNCERTAIN':'FAILED',error}});
    else await tx.whatsAppFollowupConversation.update({where:{id:message.conversationId},data:{error}});
  });
}
export async function dispatchFollowupMessage(id:string,organizationId:string,providerOverride?:WhatsAppProvider,beforeSend?:()=>Promise<void>,jobClaimToken?:string){
  await ensureWhatsAppFollowupStorage();
  let state=await context(id,organizationId);
  if(!state||['SUBMITTED','CANCELLED','UNCERTAIN','FAILED'].includes(state.message.status))return;
  if(state.message.status==='PROCESSING'){
    if(state.message.processingAt&&Date.now()-state.message.processingAt.getTime()>=5*60000)await uncertain(state.message,'The worker stopped during submission. Check WhatsApp before confirming or retrying.');
    return;
  }
  try{await gates(state);}catch(error){if(error instanceof AppError&&error.code==='WORK_CANCELLED'){await db.whatsAppFollowupMessage.updateMany({where:{id,status:'QUEUED'},data:{status:'CANCELLED'}});return;}throw error;}
  await beforeSend?.();
  state=await context(id,organizationId);
  if(!state||state.message.status!=='QUEUED')return;
  await gates(state);
  const token=jobClaimToken?`job:${jobClaimToken}`:`direct:${opaqueToken()}`;
  const claimed=await db.whatsAppFollowupMessage.updateMany({where:{id,status:'QUEUED'},data:{status:'PROCESSING',processingAt:new Date(),sendStartedAt:null,claimToken:token,attemptCount:{increment:1},error:null}});
  if(!claimed.count)return;
  const message=await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id}});
  try{
    const provider=providerOverride||whatsappProvider(state.sender);
    const poll=message.kind==='QUESTION'?pollPayload(message):null;
    const result=await provider.sendMessage({to:message.recipient,body:decrypt(message.encryptedBody),parameters:[],messageId:id,purpose:'WHATSAPP_FOLLOWUP',followupClaimToken:token,...(poll?{poll:{options:poll.options}}:{})});
    if(!result.id)throw new UncertainDelivery('WhatsApp returned no submission identifier.');
    await transact(async tx=>{
      const current=await tx.whatsAppFollowupMessage.findFirst({where:{id,status:'PROCESSING',claimToken:token}});
      if(current)await submitted(tx,current,result.id);
    });
  }catch(error){
    if(error instanceof AppError&&['DISCONNECTED','PAUSED','WORK_CANCELLED'].includes(error.code)){
      const current=await context(id,organizationId);
      const obsolete=!current||current.conversation.status==='OPTED_OUT'||indexedCustomerKinds.has(message.kind)&&current.conversation.questionIndex!==message.questionIndex;
      await db.whatsAppFollowupMessage.updateMany({where:{id,status:'PROCESSING',claimToken:token},data:{status:obsolete?'CANCELLED':'QUEUED',claimToken:null,error:error.message}});throw error;
    }
    const ambiguous=error instanceof UncertainDelivery||!(error instanceof AppError);
    await uncertain(message,ambiguous?'WhatsApp acceptance is uncertain. Check the linked account before confirming or retrying.':(error as AppError).message,ambiguous?'UNCERTAIN':'FAILED');
  }
}

let maintenanceCursor:string|undefined;
export async function maintainWhatsAppFollowups(){
  await ensureWhatsAppFollowupStorage();
  for(const message of await db.whatsAppFollowupMessage.findMany({where:{status:'PROCESSING',processingAt:{lt:new Date(Date.now()-5*60000)}},take:100}))await uncertain(message,'The worker stopped during submission. Verify this message in WhatsApp.');
  const batch=await db.whatsAppFollowupConversation.findMany({where:{status:{in:['ASKING','WAITING_ANSWER']},...(maintenanceCursor?{id:{gt:maintenanceCursor}}:{})},orderBy:{id:'asc'},take:100});
  maintenanceCursor=batch.length?batch[batch.length-1].id:undefined;
  for(const entry of batch)await transact(async tx=>{
    let conversation=await tx.whatsAppFollowupConversation.findUnique({where:{id:entry.id}});
    if(!conversation||!['ASKING','WAITING_ANSWER'].includes(conversation.status))return;
    const rule=await tx.whatsAppFollowupRule.findUnique({where:{id:conversation.ruleId}});
    if(!rule?.enabled)return;
    await tx.whatsAppFollowupConversation.update({where:{id:conversation.id},data:{version:{increment:1}}});
    conversation=await consumeAnswer(tx,conversation);
    for(const message of await tx.whatsAppFollowupMessage.findMany({where:{conversationId:conversation.id,status:'QUEUED'}}))await kick(tx,message);
    const config=snapshot(conversation.config);
    if(conversation.status!=='WAITING_ANSWER'||!config.maxReminders||Date.now()-conversation.lastInboundAt.getTime()>=windowMs)return;
    const reminders=await tx.whatsAppFollowupMessage.findMany({where:{conversationId:conversation.id,kind:'REMINDER',questionIndex:conversation.questionIndex},orderBy:{createdAt:'desc'}});
    if(reminders.length>=config.maxReminders||reminders.some(m=>['QUEUED','PROCESSING','UNCERTAIN','FAILED'].includes(m.status)))return;
    const last=Math.max(conversation.lastInboundAt.getTime(),conversation.questionSentAt?.getTime()||0,reminders[0]?.submittedAt?.getTime()||0);
    if(Date.now()-last<config.reminderAfterMinutes*60000)return;
    const question=config.questions[conversation.questionIndex];
    const options=question.options?`\nSelect an answer in the question above, or reply with its number.\n${question.options.map((option,index)=>`${index+1}. ${option}`).join('\n')}`:'';
    await queue(tx,conversation,`reminder:${conversation.questionIndex}:${reminders.length}`,'REMINDER',`Just following up about ${conversation.project}.\n${render(question.text,conversation)}${options}\nReply STOP to stop automatic messages.`,conversation.phone,conversation.questionIndex,messageId(conversation.id,`question:${conversation.questionIndex}`));
  });
}

async function publicRule(rule:WhatsAppFollowupRule):Promise<FollowupRule>{
  const config=configSchema.parse(rule.config);
  return {...config,sharingAccountId:config.sharingAccountId||rule.senderId,id:rule.id,enabled:rule.enabled,activatedAt:rule.activatedAt?.toISOString()||null,createdAt:rule.createdAt.toISOString(),updatedAt:rule.updatedAt.toISOString(),conversationCount:await db.whatsAppFollowupConversation.count({where:{ruleId:rule.id}})};
}
async function publicConversation(conversation:Conversation):Promise<FollowupConversation>{
  const config=snapshot(conversation.config);
  const ad=conversation.ad?whatsappAdEvidence(conversation.ad as IncomingWhatsAppMessage['ad']&{},config).ad:undefined;
  return {id:conversation.id,ruleId:conversation.ruleId,ruleName:config.ruleName,accountId:conversation.senderId,sharingAccountId:config.sharingAccountId||conversation.senderId,name:conversation.name,phone:conversation.phone,project:conversation.project,status:conversation.status as FollowupConversation['status'],forwardStatus:conversation.forwardStatus as FollowupConversation['forwardStatus'],questionIndex:conversation.questionIndex,questions:config.questions,answers:answers(conversation),recipient:conversation.recipient as {name:string;phone:string}|null,startedAt:conversation.startedAt.toISOString(),lastInboundAt:conversation.lastInboundAt.toISOString(),lastOutboundAt:conversation.lastOutboundAt?.toISOString()||null,ad,purpose:ad?.purpose||null,error:conversation.error};
}
async function conversationFor(id:string,organizationId:string){
  const conversation=await db.whatsAppFollowupConversation.findFirst({where:{id,organizationId}});
  if(!conversation)throw new AppError(404,'WhatsApp lead not found.');return conversation;
}
async function ruleFor(id:string,organizationId:string){const rule=await db.whatsAppFollowupRule.findFirst({where:{id,organizationId}});if(!rule)throw new AppError(404,'WhatsApp follow-up not found.');return rule;}
async function kickConversation(id:string,organizationId:string){
  await transact(async tx=>{
    const conversation=await tx.whatsAppFollowupConversation.findFirst({where:{id,organizationId}});
    if(!conversation||stopped.has(conversation.status))return;
    await lockAccount(tx,conversation.senderId);
    if(!await tx.whatsAppFollowupRule.findFirst({where:{id:conversation.ruleId,organizationId,enabled:true}}))return;
    await tx.whatsAppFollowupConversation.update({where:{id:conversation.id},data:{version:{increment:1}}});
    for(const message of await tx.whatsAppFollowupMessage.findMany({where:{conversationId:id,organizationId,status:'QUEUED'}}))await kick(tx,message);
  });
}
export async function whatsappFollowupAction(path:string[],method:string,request:Request,user:User){
  if(user.role!=='SUPER_ADMIN')throw new AppError(403,'Sign in with the administrator account to manage WhatsApp follow-ups.');
  await ensureWhatsAppFollowupStorage();
  const organizationId=user.organizationId;
  if(path[0]==='ad-contexts'&&method==='GET')return whatsappAdContextAction(path,request,organizationId);
  const input=async()=>{if(Number(request.headers.get('content-length')||0)>100000)throw new AppError(413,'Request is too large.');return request.json();};
  if(!path.length&&method==='GET'){
    const params=new URL(request.url).searchParams;
    const page=Math.floor(Math.max(1,Math.min(1000,Number(params.get('page'))||1)));
    const where={organizationId,...(params.get('ruleId')?{ruleId:params.get('ruleId')!}:{}),...(params.get('status')?{status:params.get('status')!}:{})};
    const [rules,conversations,total,summary,needsReview]=await Promise.all([db.whatsAppFollowupRule.findMany({where:{organizationId},orderBy:{createdAt:'asc'}}),db.whatsAppFollowupConversation.findMany({where,orderBy:{startedAt:'desc'},skip:(page-1)*25,take:25}),db.whatsAppFollowupConversation.count({where}),db.whatsAppFollowupConversation.groupBy({by:['status'],where:{organizationId},_count:true}),db.whatsAppFollowupConversation.count({where:{organizationId,OR:[{status:'NEEDS_REVIEW'},{forwardStatus:{in:['FAILED','UNCERTAIN']}},{error:{not:null}}]}})]);
    const count=(statuses:string[])=>summary.filter(s=>statuses.includes(s.status)).reduce((sum,s)=>sum+s._count,0);
    return {rules:await Promise.all(rules.map(publicRule)),conversations:await Promise.all(conversations.map(publicConversation)),total,page,pageSize:25,summary:{total:count(summary.map(s=>s.status)),waiting:count(['ASKING','WAITING_ANSWER']),completed:count(['COMPLETED']),needsReview}} satisfies FollowupState;
  }
  if(path.length===1&&method==='DELETE'){
    const rule=await ruleFor(path[0],organizationId);
    const deletedLeads=await transact(async tx=>{
      await lockAccount(tx,rule.senderId);
      const current=await tx.whatsAppFollowupRule.findFirst({where:{id:rule.id,organizationId}});
      if(!current)throw new AppError(404,'WhatsApp follow-up not found.');
      const deleted=await deleteConversations(tx,{ruleId:current.id,organizationId},organizationId);
      await tx.setting.deleteMany({where:{key:{startsWith:`whatsapp-followup-cursor:${current.id}:`}}});
      await tx.whatsAppFollowupRule.delete({where:{id:current.id}});
      await tx.auditLog.create({data:{userId:user.id,action:'DELETE_WHATSAPP_FOLLOWUP',entityType:'whatsapp-followup',entityId:current.id}});
      return deleted;
    });
    return {deleted:true,deletedLeads};
  }
  if(path[0]==='conversations'&&path.length===2&&method==='DELETE'){
    const conversation=await conversationFor(path[1],organizationId);
    await transact(async tx=>{
      await lockAccount(tx,conversation.senderId);
      if(!await deleteConversations(tx,{id:conversation.id,organizationId},organizationId))throw new AppError(404,'WhatsApp lead not found.');
      await tx.auditLog.create({data:{userId:user.id,action:'DELETE_WHATSAPP_FOLLOWUP_LEAD',entityType:'whatsapp-conversation',entityId:conversation.id}});
    });
    return {deleted:true};
  }
  if(!path.length&&method==='POST'||path.length===1&&method==='PUT'){
    const body=await input(),config=configSchema.parse(body);
    if(!normalizeFollowupTrigger(config.triggerMessage))throw new AppError(400,'Paste the unique automatic ad message for this follow-up.');
    const account=await db.sender.findFirst({where:{id:config.accountId,organizationId,provider:'WEB'}});
    if(!account)throw new AppError(404,'Receiving WhatsApp account not found.');
    const existing=path[0]?await ruleFor(path[0],organizationId):null;
    if(existing&&existing.senderId!==config.accountId)throw new AppError(400,'An existing setup keeps its receiving WhatsApp account. Create a setup for the other receiving account.');
    const rule=await transact(async tx=>{
      await lockAccount(tx,config.accountId);
      await uniqueTrigger(tx,config.accountId,config.triggerMessage,existing?.id);
      const current=existing?await tx.whatsAppFollowupRule.findFirst({where:{id:existing.id,organizationId}}):null;
      if(existing&&!current)throw new AppError(404,'WhatsApp follow-up not found.');
      const previous=current?snapshot(current.config):null;
      const sharingAccountId=config.sharingAccountId||previous?.sharingAccountId||config.accountId;
      if(!await tx.sender.findFirst({where:{id:sharingAccountId,organizationId,provider:'WEB'},select:{id:true}}))throw new AppError(404,'Sharing WhatsApp account not found.');
      const savedConfig={...config,sharingAccountId};
      if(!current)return tx.whatsAppFollowupRule.create({data:{organizationId,senderId:config.accountId,name:config.name,config:json({...savedConfig,testModeActivatedAt:config.testMode?Date.now():null,revision:opaqueToken(),ruleName:config.name})}});
      const testMode=Object.hasOwn(body,'testMode')?config.testMode:previous!.testMode;
      const testModeActivatedAt=testMode?(previous!.testMode?previous!.testModeActivatedAt??current.activatedAt?.getTime()??Date.now():Date.now()):null;
      return tx.whatsAppFollowupRule.update({where:{id:current.id},data:{name:config.name,config:json({...savedConfig,testMode,testModeActivatedAt,revision:opaqueToken(),ruleName:config.name}),version:{increment:1}}});
    });
    await audit(user.id,existing?'UPDATE_WHATSAPP_FOLLOWUP':'CREATE_WHATSAPP_FOLLOWUP','whatsapp-followup',rule.id);return publicRule(rule);
  }
  if(path.length===2&&path[1]==='test-mode'&&method==='PUT'){
    const {testMode}=z.object({testMode:z.boolean()}).strict().parse(await input());
    const updated=await transact(async tx=>{
      const rule=await tx.whatsAppFollowupRule.findFirst({where:{id:path[0],organizationId}});
      if(!rule)throw new AppError(404,'WhatsApp follow-up not found.');
      await lockAccount(tx,rule.senderId);
      const previous=snapshot(rule.config);
      const testModeActivatedAt=testMode?(previous.testMode?previous.testModeActivatedAt??rule.activatedAt?.getTime()??Date.now():Date.now()):null;
      return tx.whatsAppFollowupRule.update({where:{id:rule.id},data:{config:json({...previous,testMode,testModeActivatedAt}),version:{increment:1}}});
    });
    await audit(user.id,testMode?'ENABLE_WHATSAPP_FOLLOWUP_TEST_MODE':'DISABLE_WHATSAPP_FOLLOWUP_TEST_MODE','whatsapp-followup',updated.id);return publicRule(updated);
  }
  if(path.length===2&&path[1]==='enabled'&&method==='PUT'){
    const rule=await ruleFor(path[0],organizationId),{enabled}=z.object({enabled:z.boolean()}).parse(await input());
    if(enabled)await requireWhatsAppWorker();
    const updated=await transact(async tx=>{
      await lockAccount(tx,rule.senderId);
      const current=await tx.whatsAppFollowupRule.findFirst({where:{id:rule.id,organizationId}});
      if(!current)throw new AppError(404,'WhatsApp follow-up not found.');
      if(enabled){
        const config=snapshot(current.config);
        if(!normalizeFollowupTrigger(config.triggerMessage||''))throw new AppError(400,'Edit this follow-up and paste its automatic ad message before activating it.');
        const accountIds=[...new Set([current.senderId,config.sharingAccountId||current.senderId])];
        const accounts=await tx.sender.findMany({where:{id:{in:accountIds},organizationId,provider:'WEB'},select:{id:true,status:true}});
        if(accounts.length!==accountIds.length)throw new AppError(404,'A selected WhatsApp account is no longer available.');
        if(accounts.some(account=>account.status!=='CONNECTED'))throw new AppError(409,'Connect the receiving and sharing WhatsApp accounts before activating follow-up.');
      }
      return tx.whatsAppFollowupRule.update({where:{id:current.id},data:{enabled,...(enabled&&!current.enabled?{activatedAt:new Date()}:{}),version:{increment:1}}});
    });
    if(enabled)for(const conversation of await db.whatsAppFollowupConversation.findMany({where:{ruleId:rule.id,status:{notIn:['PAUSED','OPTED_OUT']}},take:500}))await kickConversation(conversation.id,organizationId);
    await audit(user.id,enabled?'ACTIVATE_WHATSAPP_FOLLOWUP':'PAUSE_WHATSAPP_FOLLOWUP','whatsapp-followup',rule.id);wakeWhatsAppWorker();return publicRule(updated);
  }
  if(path[0]==='conversations'&&path.length===2&&method==='GET'){
    let conversation=await conversationFor(path[1],organizationId);
    const adContext=await db.whatsAppAdContext.findFirst({where:{organizationId,senderId:conversation.senderId,phone:conversation.phone,expiresAt:{gt:new Date()}}});
    if(adContext){await enrichWhatsAppAdConversations(adContext);conversation=await conversationFor(path[1],organizationId);}
    const [incoming,outgoing]=await Promise.all([db.whatsAppFollowupIncoming.findMany({where:{conversationId:conversation.id,organizationId},orderBy:{receivedAt:'desc'},take:100}),db.whatsAppFollowupMessage.findMany({where:{conversationId:conversation.id,organizationId},orderBy:{createdAt:'desc'},take:100})]);
    return {...await publicConversation(conversation),messages:[...incoming.map(m=>({id:m.id,direction:m.providerMessageId.startsWith('auto-greeting:')?'OUT' as const:'IN' as const,kind:m.providerMessageId.startsWith('auto-greeting:')?'AUTO_GREETING':m.hasMedia&&!decrypt(m.encryptedBody)?'MEDIA':'REPLY',body:decrypt(m.encryptedBody)||'[Media reply received]',status:'RECEIVED',recipient:conversation.phone,createdAt:m.receivedAt.toISOString(),error:null})),...outgoing.map(m=>({id:m.id,direction:'OUT' as const,kind:m.kind,body:activityBody(m),status:m.status,recipient:m.recipient,createdAt:m.createdAt.toISOString(),error:m.error,manuallyConfirmed:m.manualResolution==='SENT'}))].sort((a,b)=>a.createdAt.localeCompare(b.createdAt))} satisfies FollowupConversationDetail;
  }
  if(path[0]==='conversations'&&path[2]==='paused'&&path.length===3&&method==='PUT'){
    const {paused}=z.object({paused:z.boolean()}).parse(await input());
    const conversation=await conversationFor(path[1],organizationId);
    if(conversation.status==='OPTED_OUT')throw new AppError(409,'This contact opted out. Automatic messages cannot be resumed.');
    if(!paused&&conversation.status!=='PAUSED')throw new AppError(409,'Only manually paused leads can be resumed. Review uncertain messages separately.');
    const changed=await db.whatsAppFollowupConversation.updateMany({where:{id:conversation.id,organizationId,version:conversation.version,status:conversation.status},data:{version:{increment:1},...(paused?{status:'PAUSED',resumeStatus:conversation.status==='PAUSED'?conversation.resumeStatus:conversation.status}:{status:conversation.resumeStatus||'ASKING',resumeStatus:null})}});
    if(!changed.count)throw new AppError(409,'This lead changed while saving. Reload its latest status before trying again.');
    const updated=await conversationFor(conversation.id,organizationId);
    if(!paused)await kickConversation(conversation.id,organizationId);
    await audit(user.id,paused?'PAUSE_WHATSAPP_LEAD':'RESUME_WHATSAPP_LEAD','whatsapp-conversation',conversation.id);return publicConversation(updated);
  }
  if(path[0]==='messages'&&path[2]==='resolve'&&path.length===3&&method==='PUT'){
    const {resolution}=z.object({resolution:z.enum(['SENT','NOT_SENT'])}).parse(await input());
    const message=await db.whatsAppFollowupMessage.findFirst({where:{id:path[1],organizationId,status:{in:['UNCERTAIN','FAILED']}}});
    if(!message)throw new AppError(404,'Message awaiting review not found.');
    await transact(async tx=>{
      const current=await tx.whatsAppFollowupMessage.findFirst({where:{id:message.id,organizationId,status:{in:['UNCERTAIN','FAILED']}}});
      if(!current)throw new AppError(409,'This message was already resolved.');
      const conversation=await tx.whatsAppFollowupConversation.findUniqueOrThrow({where:{id:message.conversationId}});
      if(customerKinds.has(message.kind)&&(conversation.status==='NEEDS_REVIEW'||conversation.status==='PAUSED'&&conversation.resumeStatus==='NEEDS_REVIEW')){
        const restored=conversation.questionIndex>=snapshot(conversation.config).questions.length?'COMPLETED':message.kind==='QUESTION'?'ASKING':conversation.questionSentAt?'WAITING_ANSWER':'ASKING';
        await tx.whatsAppFollowupConversation.update({where:{id:conversation.id},data:{...(conversation.status==='PAUSED'?{resumeStatus:restored}:{status:restored}),error:null}});
      }
      if(resolution==='SENT')await submitted(tx,current,null,true);
      else{
        const poll=pollPayload(current);
        if(current.kind==='QUESTION')await tx.whatsAppFollowupIncoming.updateMany({where:{conversationId:current.conversationId,questionIndex:current.questionIndex,processed:false},data:{processed:true}});
        const retried=await tx.whatsAppFollowupMessage.update({where:{id:message.id},data:{status:'QUEUED',claimToken:null,providerMessageId:null,error:null,manualResolution:'NOT_SENT',...(poll?{encryptedPayload:encrypt(JSON.stringify(poll))}:{})}});
        if(forwardKinds.has(message.kind))await tx.whatsAppFollowupConversation.update({where:{id:conversation.id},data:{forwardStatus:'QUEUED',error:null}});
        await kick(tx,retried);
      }
    });
    await audit(user.id,resolution==='SENT'?'CONFIRM_WHATSAPP_FOLLOWUP_SENT':'RETRY_CONFIRMED_UNSENT_WHATSAPP_FOLLOWUP','whatsapp-followup-message',message.id);return {resolved:true};
  }
  throw new AppError(404,'WhatsApp follow-up endpoint not found.');
}
