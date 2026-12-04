import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import type {proto,WAMessageContent,WAMessageKey,WAMediaUploadFunction} from 'baileys';
import {db} from './db';
import {AppError,decrypt,encrypt} from './security';
import type {SendInput} from './whatsapp';

type PollPayload={kind:'POLL';options:string[];socket?:{key:WAMessageKey;message:string;creatorJids:string[]};web?:{secret:string;providerMessageId?:string}};
const normalizedJid=(jid:string)=>jid.replace(/:\d+@/,'@').replace('@c.us','@s.whatsapp.net');
const validJid=(jid:string)=>/^\d+@(?:s\.whatsapp\.net|lid)$/.test(jid);
const object=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
export function validateFollowupPoll(body:string,options:string[]){
  if(!body.trim()||Array.from(body).length>255||!Array.isArray(options)||options.length<2||options.length>12||options.some(option=>typeof option!=='string'||!option.trim()||option!==option.trim()||Array.from(option).length>100)||new Set(options.map(option=>option.toLocaleLowerCase())).size!==options.length)throw new AppError(400,'Use a question of up to 255 characters and 2–12 different options of up to 100 characters.');
}
export function readFollowupPollPayload(value:string|null|undefined):PollPayload|null{
  if(!value)return null;
  try{const payload=JSON.parse(decrypt(value));return payload?.kind==='POLL'&&Array.isArray(payload.options)&&payload.options.every((option:unknown)=>typeof option==='string')?payload:null;}catch{return null;}
}
async function processingPoll(input:SendInput,senderId:string){
  if(input.purpose!=='WHATSAPP_FOLLOWUP'||!input.messageId||!input.poll)throw new AppError(400,'Poll questions require a follow-up outbox message.');
  validateFollowupPoll(input.body,input.poll.options);
  const row=await db.whatsAppFollowupMessage.findFirst({where:{id:input.messageId,senderId,status:'PROCESSING',...(input.followupClaimToken===undefined?{}:{claimToken:input.followupClaimToken})}});
  if(!row)throw new AppError(409,'This question no longer owns its send.','WORK_CANCELLED');
  const payload=readFollowupPollPayload(row.encryptedPayload);
  if(row.kind!=='QUESTION'||row.recipient!==input.to||!payload||JSON.stringify(payload.options)!==JSON.stringify(input.poll.options))throw new AppError(409,'This question changed before it could be sent.','WORK_CANCELLED');
  return {row,payload};
}
export async function reserveSocketFollowupPoll(input:SendInput,senderId:string,providerMessageId:string,jid:string,ownJids:string[],upload:WAMediaUploadFunction){
  const {row,payload}=await processingPoll(input,senderId);
  const {generateWAMessageContent,proto}=await import('baileys');
  const secret=randomBytes(32),poll={name:input.body,values:input.poll!.options,selectableCount:1,messageSecret:secret};
  const content=await generateWAMessageContent({poll},{upload});
  const key={id:providerMessageId.slice(`socket:${senderId}:`.length),remoteJid:jid,fromMe:true};
  const creatorJids=[...new Set(ownJids.map(normalizedJid).filter(validJid))];
  if(!creatorJids.length)throw new AppError(409,'The linked WhatsApp identity is unavailable.','DISCONNECTED');
  delete payload.web;
  const changed=await db.whatsAppFollowupMessage.updateMany({where:{id:row.id,senderId,status:'PROCESSING',claimToken:row.claimToken},data:{providerMessageId,encryptedPayload:encrypt(JSON.stringify({...payload,socket:{key,message:Buffer.from(proto.Message.encode(content).finish()).toString('base64'),creatorJids}}))}});
  if(!changed.count)throw new AppError(409,'This question no longer owns its send.','WORK_CANCELLED');
  return {poll,content};
}
export async function reserveWebFollowupPoll(input:SendInput,senderId:string){
  const {row,payload}=await processingPoll(input,senderId),secret=randomBytes(32);
  delete payload.socket;
  const changed=await db.whatsAppFollowupMessage.updateMany({where:{id:row.id,senderId,status:'PROCESSING',claimToken:row.claimToken},data:{providerMessageId:null,encryptedPayload:encrypt(JSON.stringify({...payload,web:{secret:secret.toString('base64')}}))}});
  if(!changed.count)throw new AppError(409,'This question no longer owns its send.','WORK_CANCELLED');
  return [...secret];
}
async function currentPoll(senderId:string,providerMessageId:string,phone?:string){
  const row=await db.whatsAppFollowupMessage.findFirst({where:{senderId,providerMessageId,kind:'QUESTION',status:{in:['PROCESSING','SUBMITTED','UNCERTAIN']},...(phone?{recipient:phone}:{})}});
  if(!row)return null;
  const conversation=await db.whatsAppFollowupConversation.findFirst({where:{id:row.conversationId,senderId,phone:row.recipient}});
  if(!conversation||conversation.questionIndex!==row.questionIndex||['COMPLETED','OPTED_OUT'].includes(conversation.status))return null;
  return {row,conversation,payload:readFollowupPollPayload(row.encryptedPayload)};
}
export async function restoredSocketFollowupPoll(senderId:string,stanzaId:string,jid?:string|null,ownJids?:string[]):Promise<WAMessageContent|undefined>{
  const saved=await currentPoll(senderId,`socket:${senderId}:${stanzaId}`);
  const context=saved?.payload?.socket;
  if(!saved||!context||context.key.id!==stanzaId||jid&&normalizedJid(jid)!==normalizedJid(context.key.remoteJid||''))return;
  if(ownJids&&!context.creatorJids.some(jid=>ownJids.map(normalizedJid).includes(jid)))return;
  if(saved.conversation.status==='PAUSED'||!(await db.whatsAppFollowupRule.findFirst({where:{id:saved.conversation.ruleId,senderId,enabled:true},select:{id:true}})))return;
  try{const {proto}=await import('baileys');return proto.Message.decode(Buffer.from(context.message,'base64'));}catch{return;}
}
export async function decodeSocketFollowupPollVote(senderId:string,providerMessageId:string,phone:string,vote:proto.Message.IPollEncValue,voterJids:string[],ownJids:string[]):Promise<string|null>{
  const saved=await currentPoll(senderId,providerMessageId,phone),context=saved?.payload?.socket;
  if(!saved?.payload||!context)return null;
  const currentOwn=new Set(ownJids.map(normalizedJid).filter(validJid));
  if(!context.creatorJids.some(jid=>currentOwn.has(jid)))return null;
  const {decryptPollVote,proto}=await import('baileys');
  let content:WAMessageContent;
  try{content=proto.Message.decode(Buffer.from(context.message,'base64'));}catch{return null;}
  const secret=content.messageContextInfo?.messageSecret;
  if(!secret||secret.length!==32)return null;
  const voters=[...new Set(voterJids.map(normalizedJid).filter(validJid))].slice(0,3);
  for(const creator of context.creatorJids.slice(0,2))for(const voter of voters)try{
    const decoded=decryptPollVote(vote,{pollCreatorJid:creator,pollMsgId:context.key.id!,pollEncKey:secret,voterJid:voter});
    if(decoded.selectedOptions?.length!==1)return null;
    const selected=Buffer.from(decoded.selectedOptions[0]);
    return saved.payload.options.find(option=>createHash('sha256').update(option).digest().equals(selected))||null;
  }catch{/* PN/LID alternatives refer only to this bound direct-chat identity. */}
  return null;
}
function webSecret(value:unknown){
  if(value instanceof Uint8Array||Array.isArray(value)){const result=Buffer.from(value as Uint8Array);return result.length===32?result:null;}
  return null;
}
export function webPollMessageId(value:unknown):string|null{
  const message=object(value),id=object(message.id),key=object(message.parentMsgKey);
  const candidate=id._serialized||id.$1||key._serialized||key.$1;
  return typeof candidate==='string'&&candidate.startsWith('true_')&&candidate.length<=512?candidate:null;
}
// whatsapp-web.js allocates its own key. Bind its own local creation event to
// the pre-persisted secret, never to a similar question title or a chat scan.
export async function bindWebFollowupPoll(senderId:string,phone:string,messageValue:unknown,isActive:()=>boolean=()=>true){
  const message=object(messageValue),raw=object(message.rawData||message._data),providerMessageId=webPollMessageId(messageValue);
  const secret=webSecret(message.messageSecret||raw.messageSecret);
  if(!providerMessageId||!isActive())return null;
  let saved=await currentPoll(senderId,providerMessageId,phone);
  if(!saved){
    if(!secret)return null;
    const pending=await db.whatsAppFollowupMessage.findMany({where:{senderId,recipient:phone,kind:'QUESTION',status:'PROCESSING'},orderBy:{createdAt:'desc'},take:2});
    for(const row of pending){
      const payload=readFollowupPollPayload(row.encryptedPayload),expected=payload?.web&&Buffer.from(payload.web.secret,'base64');
      if(!payload?.web||!expected||expected.length!==32||!timingSafeEqual(secret,expected))continue;
      if(!isActive())return null;
      await db.whatsAppFollowupMessage.updateMany({where:{id:row.id,senderId,status:'PROCESSING',claimToken:row.claimToken,providerMessageId:row.providerMessageId},data:{providerMessageId,encryptedPayload:encrypt(JSON.stringify({...payload,web:{...payload.web,providerMessageId}}))}});
      // The local creation callback and send result may bind the same poll at
      // once. Adopt the winner only after rechecking its peer and secret below.
      saved=await currentPoll(senderId,providerMessageId,phone);
      break;
    }
  }
  const expected=saved?.payload?.web&&Buffer.from(saved.payload.web.secret,'base64');
  return expected?.length===32&&(!secret||timingSafeEqual(expected,secret))?saved:null;
}
export async function selectedWebFollowupPollOption(senderId:string,phone:string,message:unknown,selected:unknown,isActive:()=>boolean=()=>true){
  const saved=await bindWebFollowupPoll(senderId,phone,message,isActive);
  if(!saved?.payload||!Array.isArray(selected)||selected.length!==1)return null;
  const option=object(selected[0]),index=option.localId??option.id;
  const byIndex=Number.isInteger(index)?saved.payload.options[Number(index)]:undefined;
  const label=typeof option.name==='string'?option.name:byIndex;
  if(!label||byIndex&&byIndex!==label||!saved.payload.options.includes(label))return null;
  return {messageId:saved.row.providerMessageId!,option:label};
}
