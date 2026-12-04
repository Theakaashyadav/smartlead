import { phoneSchema } from './validation';
import type { IncomingWhatsAppMessage } from './whatsapp-followup-shared';

type RecordValue=Record<string,unknown>;
type IncomingOptions={
  receivedAt?:number;
  resolvePhone?:(jid:string)=>Promise<string|null|undefined>;
  contactName?:(phone:string)=>string|undefined;
  isActive?:()=>boolean;
};
const object=(value:unknown):RecordValue=>value&&typeof value==='object'&&!Array.isArray(value)?value as RecordValue:{};
const text=(value:unknown,limit=8000)=>typeof value==='string'?value.replace(/\u0000/g,'').trim().slice(0,limit):'';
const name=(value:unknown)=>text(value,150).replace(/[\r\n\t]+/g,' ');
const identifier=(value:unknown)=>typeof value==='string'&&value.length>0&&value.length<=512&&!/[\u0000-\u001f]/.test(value)?value:null;
const AD_CONTEXT_TTL_MS=15*60000;
const AD_ASSOCIATION_WAIT_MS=750;
const MAX_AD_CONTEXTS=1000;
type AdContext={accountId:string;phone:string;ad:NonNullable<IncomingWhatsAppMessage['ad']>;expiresAt:number};
const adContexts=new Map<string,AdContext>();
const adWaiters=new Map<string,Set<(ad:IncomingWhatsAppMessage['ad'])=>void>>();
const contextKey=(accountId:string,phone:string)=>JSON.stringify([accountId,phone]);

function cachedAd(accountId:string,phone:string):IncomingWhatsAppMessage['ad']{
  const key=contextKey(accountId,phone),entry=adContexts.get(key);
  if(!entry)return undefined;
  if(entry.expiresAt<=Date.now()){adContexts.delete(key);return undefined;}
  return {...entry.ad};
}

function rememberAd(accountId:string,phone:string,ad:NonNullable<IncomingWhatsAppMessage['ad']>,sourceAt:number,receivedAt:number){
  const now=Date.now(),expiresAt=Math.min(sourceAt,receivedAt)+AD_CONTEXT_TTL_MS;
  if(expiresAt<=now)return false;
  for(const [key,entry] of adContexts)if(entry.expiresAt<=now)adContexts.delete(key);
  const key=contextKey(accountId,phone);
  adContexts.delete(key);adContexts.set(key,{accountId,phone,ad:{...ad},expiresAt});
  while(adContexts.size>MAX_AD_CONTEXTS)adContexts.delete(adContexts.keys().next().value!);
  for(const resolve of [...(adWaiters.get(key)||[])])resolve({...ad});
  return true;
}

export function clearIncomingAdContext(accountId?:string){
  for(const [key,entry] of adContexts)if(accountId===undefined||entry.accountId===accountId)adContexts.delete(key);
  for(const [key,waiters] of adWaiters){
    if(accountId!==undefined&&JSON.parse(key)[0]!==accountId)continue;
    for(const resolve of [...waiters])resolve(undefined);
  }
}

async function associateIncomingAd(event:IncomingWhatsAppMessage){
  // Inherited metadata must retain the greeting's original expiry. Ordinary
  // answers cannot extend an old advertisement's association indefinitely.
  if(event.ad)return event;
  const existing=cachedAd(event.accountId,event.from);
  if(existing)return {...event,ad:existing};
  // A Business automated ad greeting can be emitted just after the customer's
  // inquiry. Hold this one live event briefly, never read/replay chat history.
  if(adWaiters.size>=MAX_AD_CONTEXTS)return event;
  const key=contextKey(event.accountId,event.from);
  const ad=await new Promise<IncomingWhatsAppMessage['ad']>(resolve=>{
    const waiters=adWaiters.get(key)||new Set();
    let timer:ReturnType<typeof setTimeout>;
    const finish=(value:IncomingWhatsAppMessage['ad'])=>{clearTimeout(timer);waiters.delete(finish);if(!waiters.size&&adWaiters.get(key)===waiters)adWaiters.delete(key);resolve(value);};
    waiters.add(finish);adWaiters.set(key,waiters);
    timer=setTimeout(()=>finish(undefined),AD_ASSOCIATION_WAIT_MS);
  });
  return ad?{...event,ad}:event;
}

async function boundedLookup<T>(lookup:()=>Promise<T>,milliseconds=2000):Promise<T|undefined>{
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{return await Promise.race([Promise.resolve().then(lookup).catch(()=>undefined),new Promise<undefined>(resolve=>{timer=setTimeout(()=>resolve(undefined),milliseconds);})]);}
  finally{clearTimeout(timer);}
}

export function incomingPhoneFromJid(value:unknown):string|null{
  if(typeof value!=='string'||!/^\d+(?::\d+)?@(?:s\.whatsapp\.net|c\.us)$/.test(value))return null;
  const parsed=phoneSchema.safeParse(`+${value.split('@')[0].split(':')[0]}`);
  return parsed.success?parsed.data:null;
}

function timestamp(value:unknown):number|null{
  let seconds:number;
  try{seconds=Number(value);}catch{return null;}
  if(!Number.isFinite(seconds)||seconds<=0)return null;
  const milliseconds=seconds<1e12?seconds*1000:seconds;
  return Number.isSafeInteger(milliseconds)&&milliseconds<=Date.now()+5*60000?milliseconds:null;
}

function sourceURL(value:unknown){
  const raw=text(value,2048);
  try{const url=new URL(raw);return ['http:','https:'].includes(url.protocol)&&!url.username&&!url.password?raw:undefined;}catch{return undefined;}
}

const adSource=(value:unknown)=>/^(?:ad|ads|ctwa|click[_ -]?to[_ -]?whatsapp|(?:fb|ig|facebook|instagram)[_ -]?ads)$/i.test(text(value,100));

function adFromContext(contextValue:unknown,explicitCtwa=false):IncomingWhatsAppMessage['ad']{
  const context=object(contextValue);
  const external=object(context.externalAdReply);
  const quoted=object(context.quotedAd);
  const referral=object(context.referral);
  const details=Object.keys(external).length?external:Object.keys(referral).length?referral:context;
  const strongSignal=explicitCtwa&&Object.keys(context).length>0
    ||adSource(details.sourceType)||adSource(details.source_type)
    ||details.showAdAttribution===true||!!text(details.ctwaClid)
    ||!!text(context.ctwaSignals)||context.ctwaPayload instanceof Uint8Array&&context.ctwaPayload.length>0
    ||!!text(context.smbClientCampaignId)||!!text(context.smbServerCampaignId)
    ||adSource(context.entryPointConversionSource)||adSource(context.conversionSource)
    ||Object.keys(quoted).length>0;
  if(!strongSignal)return undefined;
  const id=text(details.sourceId||details.source_id||context.smbClientCampaignId||context.smbServerCampaignId,200);
  const title=text(details.title||details.headline||quoted.caption||quoted.advertiserName,300);
  const body=text(details.body||details.description||details.greetingMessageBody,2000);
  const url=sourceURL(details.sourceUrl||details.source_url||details.url);
  return {...(id?{id}:{}),...(title?{title}:{}),...(body?{body}:{}),...(url?{sourceUrl:url}:{})};
}

function automatedGreeting(contextValue:unknown,body:string){
  const context=object(contextValue),external=object(context.externalAdReply),details=Object.keys(external).length?external:context;
  return details.containsAutoReply===true||details.automatedGreetingMessageShown===true||context.isAutoReply===true||context.isAutomatedGreeting===true
    ||!!body&&text(details.greetingMessageBody)===body;
}

function contentAd(content:RecordValue,depth=0,automatedBody?:string):IncomingWhatsAppMessage['ad']{
  for(const value of [content,...Object.values(content)]){
    const node=object(value);
    const context=object(node.contextInfo);
    const ad=adFromContext(context);
    if(ad&&(automatedBody===undefined||automatedGreeting(context,automatedBody)))return ad;
    if(automatedBody===undefined&&depth<2&&context.quotedMessage){const quoted=contentAd(object(context.quotedMessage),depth+1);if(quoted)return quoted;}
  }
  return undefined;
}

function unwrap(value:unknown):RecordValue|null{
  let content=object(value);
  for(let depth=0;depth<5;depth++){
    if(content.editedMessage||content.protocolMessage||content.reactionMessage||content.senderKeyDistributionMessage||content.pollUpdateMessage||content.keepInChatMessage||content.groupStatusMessage||content.groupStatusMessageV2)return null;
    const wrapped=content.ephemeralMessage||content.viewOnceMessage||content.viewOnceMessageV2||content.viewOnceMessageV2Extension||content.documentWithCaptionMessage;
    if(!wrapped)return content;
    content=object(object(wrapped).message);
  }
  return null;
}

function messageBody(content:RecordValue){
  if(typeof content.conversation==='string')return text(content.conversation);
  for(const [key,fields] of [
    ['extendedTextMessage',['text']],['imageMessage',['caption']],['videoMessage',['caption']],['documentMessage',['caption']],
    ['buttonsResponseMessage',['selectedDisplayText','selectedButtonId']],['templateButtonReplyMessage',['selectedDisplayText','selectedId']],['listResponseMessage',['title']],
  ] as const){
    const node=object(content[key]);
    for(const field of fields){const value=text(node[field]);if(value)return value;}
  }
  const list=object(object(content.listResponseMessage).singleSelectReply);
  return text(list.selectedRowId)||text(object(object(content.interactiveResponseMessage).body).text);
}

const mediaKeys=['imageMessage','videoMessage','audioMessage','documentMessage','stickerMessage','ptvMessage','contactMessage','contactsArrayMessage','locationMessage','liveLocationMessage'];
function displayName(phone:string,...values:unknown[]){
  for(const value of values){const candidate=name(value);if(candidate&&candidate!==phone&&candidate!==phone.replace('+',''))return candidate;}
  return null;
}

export async function normalizeSocketIncomingMessage(accountId:string,value:unknown,options:IncomingOptions={}):Promise<IncomingWhatsAppMessage|null>{
  const message=object(value),key=object(message.key);
  const remote=text(key.remoteJid,200);
  if(key.fromMe||message.broadcast||message.multicast||message.ignore||message.isGroupHistoryMessage||message.messageStubType||!/^\d+(?::\d+)?@(?:s\.whatsapp\.net|c\.us|lid)$/.test(remote))return null;
  const messageId=identifier(key.id),sentAt=timestamp(message.messageTimestamp);
  if(!messageId||!sentAt)return null;
  const content=unwrap(message.message);
  if(!content)return null;
  const body=messageBody(content),hasMedia=mediaKeys.some(key=>!!content[key]);
  if(!body&&!hasMedia)return null;
  let from=incomingPhoneFromJid(remote)||incomingPhoneFromJid(key.remoteJidAlt);
  if(!from&&remote.endsWith('@lid')&&options.resolvePhone)from=incomingPhoneFromJid(await boundedLookup(()=>options.resolvePhone!(remote)));
  if(!from)return null;
  const explicitAd=contentAd(content);
  if(explicitAd)rememberAd(accountId,from,explicitAd,sentAt,options.receivedAt??Date.now());
  const ad=explicitAd||cachedAd(accountId,from);
  return {accountId,messageId,from,name:displayName(from,options.contactName?.(from),message.pushName),body,timestamp:sentAt,receivedAt:options.receivedAt??Date.now(),hasMedia,...(ad?{ad}:{})};
}

export async function normalizeWebIncomingMessage(accountId:string,value:unknown,options:IncomingOptions={}):Promise<IncomingWhatsAppMessage|null>{
  const message=object(value),raw=object(message.rawData||message._data),id=object(message.id);
  const remote=text(message.from,200);
  if(message.fromMe||id.fromMe||message.broadcast||message.isStatus||message.author||raw.isNewMsg===false||!/^\d+(?::\d+)?@(?:c\.us|s\.whatsapp\.net|lid)$/.test(remote))return null;
  if(['revoked','protocol','ciphertext','e2e_notification','notification','gp2','reaction','poll_creation','poll_update','call_log','unknown'].includes(text(message.type)))return null;
  if(message.latestEditSenderTimestampMs||raw.latestEditSenderTimestampMs)return null;
  const rawId=typeof id._serialized==='string'?id._serialized:typeof id.$1==='string'?id.$1:undefined;
  const serialized=rawId?.replace(/^(?:true|false)_[^_]+_/,'');
  const messageId=identifier(id.id||serialized),sentAt=timestamp(message.timestamp);
  if(!messageId||!sentAt)return null;
  let from=incomingPhoneFromJid(remote);
  if(!from&&remote.endsWith('@lid')&&options.resolvePhone)from=incomingPhoneFromJid(await boundedLookup(()=>options.resolvePhone!(remote)));
  if(!from)return null;
  let contact:RecordValue={};
  if(typeof message.getContact==='function')contact=object(await boundedLookup(()=>(message.getContact as ()=>Promise<unknown>).call(value)));
  const body=text(message.body||message.selectedButtonId||message.selectedRowId),hasMedia=message.hasMedia===true||['location','vcard','multi_vcard'].includes(text(message.type));
  if(!body&&!hasMedia)return null;
  const explicitAd=adFromContext(raw.ctwaContext,true)||adFromContext({referral:raw.referral})||adFromContext(raw.contextInfo)||adFromContext(raw.linkPreview)||contentAd(raw);
  if(explicitAd)rememberAd(accountId,from,explicitAd,sentAt,options.receivedAt??Date.now());
  const ad=explicitAd||cachedAd(accountId,from);
  return {accountId,messageId,from,name:displayName(from,contact.name,contact.pushname,contact.verifiedName,raw.notifyName),body,timestamp:sentAt,receivedAt:options.receivedAt??Date.now(),hasMedia,...(ad?{ad}:{})};
}

export async function captureSocketAutomatedAdContext(accountId:string,value:unknown,options:IncomingOptions={}):Promise<boolean>{
  const message=object(value),key=object(message.key),remote=text(key.remoteJid,200);
  if(!key.fromMe||message.broadcast||message.multicast||message.ignore||message.isGroupHistoryMessage||message.messageStubType||!/^\d+(?::\d+)?@(?:s\.whatsapp\.net|c\.us|lid)$/.test(remote))return false;
  const sentAt=timestamp(message.messageTimestamp),content=unwrap(message.message);
  if(!sentAt||!content)return false;
  const ad=contentAd(content,0,messageBody(content));
  if(!ad)return false;
  let phone=incomingPhoneFromJid(remote)||incomingPhoneFromJid(key.remoteJidAlt);
  if(!phone&&remote.endsWith('@lid')&&options.resolvePhone)phone=incomingPhoneFromJid(await boundedLookup(()=>options.resolvePhone!(remote)));
  if(!phone||options.isActive&&!options.isActive())return false;
  return rememberAd(accountId,phone,ad,sentAt,options.receivedAt??Date.now());
}

export async function captureWebAutomatedAdContext(accountId:string,value:unknown,options:IncomingOptions={}):Promise<boolean>{
  const message=object(value),raw=object(message.rawData||message._data),id=object(message.id);
  const remote=text(message.to||id.remote,200);
  if(!(message.fromMe||id.fromMe)||message.broadcast||message.isStatus||message.author||raw.isNewMsg===false||!/^\d+(?::\d+)?@(?:c\.us|s\.whatsapp\.net|lid)$/.test(remote))return false;
  if(message.latestEditSenderTimestampMs||raw.latestEditSenderTimestampMs)return false;
  const sentAt=timestamp(message.timestamp),body=text(message.body);
  if(!sentAt)return false;
  let ad:IncomingWhatsAppMessage['ad'];
  for(const [context,explicit] of [[raw.ctwaContext,true],[raw.contextInfo,false],[raw.linkPreview,false]] as const){
    const possible=adFromContext(context,explicit);
    if(possible&&(automatedGreeting(context,body)||automatedGreeting(raw,body))){ad=possible;break;}
  }
  if(!ad)return false;
  let phone=incomingPhoneFromJid(remote);
  if(!phone&&remote.endsWith('@lid')&&options.resolvePhone)phone=incomingPhoneFromJid(await boundedLookup(()=>options.resolvePhone!(remote)));
  if(!phone||options.isActive&&!options.isActive())return false;
  return rememberAd(accountId,phone,ad,sentAt,options.receivedAt??Date.now());
}

// Resolve the workflow lazily: it uses whatsappProvider for its durable outbox,
// while these event handlers are installed by the same provider modules.
export async function persistIncomingMessage(event:IncomingWhatsAppMessage,isActive:()=>boolean){
  if(!isActive())return;
  event=await associateIncomingAd(event);
  if(!isActive())return;
  const {receiveFollowupMessage}=await import('./whatsapp-followup');
  // The workflow deduplicates the original stanza ID. A lost database response
  // can therefore be retried without producing another greeting or question.
  for(let attempt=0;attempt<3&&isActive();attempt++){
    try{await receiveFollowupMessage(event);return;}
    catch(error){if(attempt===2)throw error;await new Promise(resolve=>setTimeout(resolve,150*(attempt+1)));}
  }
}

const incomingWebClients=new WeakSet<object>();
export function attachWebIncomingMessages(accountId:string,client:import('whatsapp-web.js').Client,isActive:()=>boolean){
  if(incomingWebClients.has(client)||typeof client.on!=='function')return;
  incomingWebClients.add(client);
  let incoming=Promise.resolve();
  const resolvePhone=async(jid:string)=>{const mappings=await client.getContactLidAndPhone([jid]);return mappings.find(mapping=>mapping.lid===jid)?.pn;};
  client.on('message_create',message=>{
    const receivedAt=Date.now();
    if(!isActive())return;
    void captureWebAutomatedAdContext(accountId,message,{receivedAt,resolvePhone,isActive}).catch(()=>{console.error(JSON.stringify({event:'whatsapp_ad_context_capture_failed',transport:'browser'}));});
  });
  client.on('message',message=>{
    const receivedAt=Date.now();
    incoming=incoming.then(async()=>{
      if(!isActive())return;
      const event=await normalizeWebIncomingMessage(accountId,message,{receivedAt,resolvePhone});
      if(event)await persistIncomingMessage(event,isActive);
    }).catch(()=>{console.error(JSON.stringify({event:'whatsapp_incoming_capture_failed',transport:'browser'}));});
  });
}
