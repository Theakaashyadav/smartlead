import { phoneSchema } from './validation';
import type { IncomingWhatsAppMessage } from './whatsapp-followup-shared';
import {hash} from './security';
import {bindWebFollowupPoll,decodeSocketFollowupPollVote,selectedWebFollowupPollOption} from './whatsapp-followup-polls';

type RecordValue=Record<string,unknown>;
type IncomingOptions={
  receivedAt?:number;
  resolvePhone?:(jid:string)=>Promise<string|null|undefined>;
  resolveName?:(jid:string)=>Promise<string|null|undefined>;
  contactName?:(phone:string)=>string|undefined;
  isActive?:()=>boolean;
  ownJids?:string[];
  history?:boolean;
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
const recentNames=new Map<string,{name:string;expiresAt:number}>();

function rememberName(accountId:string,phone:string,value:string|null){
  if(!value)return;
  const now=Date.now();
  for(const [key,entry] of recentNames)if(entry.expiresAt<=now)recentNames.delete(key);
  recentNames.set(contextKey(accountId,phone),{name:value,expiresAt:now+AD_CONTEXT_TTL_MS});
  while(recentNames.size>MAX_AD_CONTEXTS)recentNames.delete(recentNames.keys().next().value!);
}

async function greetingName(accountId:string,phone:string,remote:string,options:IncomingOptions){
  const saved=recentNames.get(contextKey(accountId,phone));
  const known=displayName(phone,options.contactName?.(phone),saved&&saved.expiresAt>Date.now()?saved.name:null);
  if(known||!options.resolveName)return known;
  return displayName(phone,await boundedLookup(()=>options.resolveName!(remote)));
}

function ownRecipient(phone:string,remote:string,options:IncomingOptions){
  return options.ownJids?.some(jid=>jid===remote||incomingPhoneFromJid(jid)===phone)===true;
}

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
  for(const key of recentNames.keys())if(accountId===undefined||JSON.parse(key)[0]===accountId)recentNames.delete(key);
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
  try{const url=new URL(raw);return ['http:','https:'].includes(url.protocol)&&!url.username&&!url.password&&!/\.svgz?\/?$/i.test(decodeURIComponent(url.pathname))?url.href:undefined;}catch{return undefined;}
}

const MAX_AD_THUMBNAIL=128*1024;
function creativeThumbnail(value:unknown):string|undefined{
  let bytes:Buffer;
  if(value instanceof Uint8Array){if(value.length>MAX_AD_THUMBNAIL)return;bytes=Buffer.from(value);}
  else if(Array.isArray(value)){
    if(value.length>MAX_AD_THUMBNAIL||!value.every(byte=>Number.isInteger(byte)&&byte>=0&&byte<=255))return;
    bytes=Buffer.from(value);
  }else if(typeof value==='string'){
    if(value.length>Math.ceil(MAX_AD_THUMBNAIL/3)*4+64)return;
    const base64=value.startsWith('data:')?value.match(/^data:image\/(?:jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/)?.[1]:value;
    if(!base64||!/^[A-Za-z0-9+/]+={0,2}$/.test(base64))return;
    bytes=Buffer.from(base64,'base64');
  }else{
    const buffer=object(value);
    if(buffer.type==='Buffer')return creativeThumbnail(buffer.data);
    const keys=Object.keys(buffer);
    return keys.length>0&&keys.length<=MAX_AD_THUMBNAIL&&keys.every((key,index)=>key===String(index))?creativeThumbnail(keys.map(key=>buffer[key])):undefined;
  }
  if(!bytes.length||bytes.length>MAX_AD_THUMBNAIL)return;
  const mime=bytes.length>=8&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))?'image/png':bytes.length>=4&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255?'image/jpeg':null;
  return mime?`data:${mime};base64,${bytes.toString('base64')}`:undefined;
}

type AdRecordInput={accountId:string;phone:string;ad:NonNullable<IncomingWhatsAppMessage['ad']>;providerMessageId:string;sourceTimestamp:number;receivedAt:number;name?:string|null;sourceKind:'INCOMING'|'AUTO_GREETING'|'HISTORY'|'CARD'};
async function recordAd(input:AdRecordInput){
  try{const {recordWhatsAppAdContext}=await import('./whatsapp-ad-context');await recordWhatsAppAdContext(input);}
  catch{console.error(JSON.stringify({event:'whatsapp_ad_context_persist_failed'}));}
}

const adSource=(value:unknown)=>/^(?:ad|ads|ctwa|click[_ -]?to[_ -]?whatsapp|(?:fb|ig|facebook|instagram)[_ -]?ads)$/i.test(text(value,100));

function adFromContext(contextValue:unknown,explicitCtwa=false,creativeNode?:RecordValue):IncomingWhatsAppMessage['ad']{
  const context=object(contextValue);
  const external=object(context.externalAdReply);
  const quoted=object(context.quotedAd);
  const referral=object(context.referral);
  const details=Object.keys(external).length?external:Object.keys(referral).length?referral:context;
  const media=details.mediaType??details.media_type??quoted.mediaType??(creativeNode?'IMAGE':undefined);
  const mediaType=media===1||typeof media==='string'&&media.toUpperCase()==='IMAGE'?'IMAGE':media===2||typeof media==='string'&&media.toUpperCase()==='VIDEO'?'VIDEO':undefined;
  const thumbnail=creativeThumbnail(details.thumbnail)||creativeThumbnail(details.jpegThumbnail)||creativeThumbnail(quoted.jpegThumbnail)||creativeThumbnail(creativeNode?.jpegThumbnail);
  const thumbnailUrl=sourceURL(details.thumbnailUrl||details.thumbnail_url||details.thumbnail);
  const imageUrl=sourceURL(details.originalImageUrl||details.original_image_url||details.imageUrl||details.image_url||(mediaType==='IMAGE'?(details.mediaUrl||details.media_url):undefined));
  const previewUrl=sourceURL(details.adPreviewUrl||details.previewUrl);
  const source=sourceURL(details.sourceUrl||details.source_url||details.url);
  const autoCreative=(details.containsAutoReply===true||details.automatedGreetingMessageShown===true)&&(!!text(details.sourceId||details.source_id)||!!thumbnail||!!thumbnailUrl||!!imageUrl||!!source&&/(^|\.)((?:facebook|instagram)\.com|fb\.me)$/i.test(new URL(source).hostname));
  const strongSignal=explicitCtwa&&Object.keys(context).length>0
    ||adSource(details.sourceType)||adSource(details.source_type)
    ||details.showAdAttribution===true||context.alwaysShowAdAttribution===true||autoCreative||!!text(details.ctwaClid)
    ||!!text(context.ctwaSignals)||context.ctwaPayload instanceof Uint8Array&&context.ctwaPayload.length>0
    ||!!text(context.smbClientCampaignId)||!!text(context.smbServerCampaignId)
    ||adSource(context.entryPointConversionSource)||adSource(context.conversionSource)
    ||Object.keys(quoted).length>0;
  if(!strongSignal)return undefined;
  const id=text(details.sourceId||details.source_id||context.smbClientCampaignId||context.smbServerCampaignId,200);
  const title=text(details.title||details.headline||quoted.advertiserName||quoted.caption,300);
  const descriptions=[details.body||details.description||details.greetingMessageBody,quoted.caption,creativeNode?.caption].map(value=>text(value,2000)).filter(Boolean);
  const body=[...new Set(descriptions)].join('\n').slice(0,2000);
  const sourceApp=text(details.sourceApp||details.source_app||context.entryPointConversionApp,100);
  return {...(id?{id}:{}),...(title?{title}:{}),...(body?{body}:{}),...(source?{sourceUrl:source}:{}),...(previewUrl?{previewUrl}:{}),...(imageUrl?{imageUrl}:{}),...(thumbnailUrl?{thumbnailUrl}:{}),...(thumbnail?{thumbnail}:{}),...(mediaType?{mediaType}:{}),...(sourceApp?{sourceApp}:{})};
}

function automatedGreeting(contextValue:unknown,body:string){
  const context=object(contextValue),external=object(context.externalAdReply),details=Object.keys(external).length?external:context;
  return details.containsAutoReply===true||details.automatedGreetingMessageShown===true||context.isAutoReply===true||context.isAutomatedGreeting===true
    ||!!body&&text(details.greetingMessageBody)===body;
}

function contextTriggerMessage(contextValue:unknown,explicitCtwa=false):string|undefined{
  const context=object(contextValue),external=object(context.externalAdReply),referral=object(context.referral);
  if(!adFromContext(context,explicitCtwa))return;
  const details=Object.keys(external).length?external:Object.keys(referral).length?referral:context;
  // Ad copy and titles are not the automated message sent by the business.
  return text(details.greetingMessageBody||context.greetingMessageBody,8000)||undefined;
}

function contentTriggerMessage(content:RecordValue,depth=0):string|undefined{
  for(const value of [content,...Object.values(content)]){
    const context=object(object(value).contextInfo);
    const trigger=contextTriggerMessage(context);
    if(trigger)return trigger;
    if(depth<2&&context.quotedMessage){const quoted=contentTriggerMessage(object(context.quotedMessage),depth+1);if(quoted)return quoted;}
  }
}

function contentAd(content:RecordValue,depth=0,automatedBody?:string):IncomingWhatsAppMessage['ad']{
  for(const value of [content,...Object.values(content)]){
    const node=object(value);
    const context=object(node.contextInfo);
    const ad=adFromContext(context,false,node===content.imageMessage?node:undefined);
    if(ad&&(automatedBody===undefined||automatedGreeting(context,automatedBody)))return ad;
    if(automatedBody===undefined&&depth<2&&context.quotedMessage){const quoted=contentAd(object(context.quotedMessage),depth+1);if(quoted)return quoted;}
  }
  return undefined;
}

function unwrap(value:unknown,allowPoll=false):RecordValue|null{
  let content=object(value);
  for(let depth=0;depth<5;depth++){
    if(content.editedMessage||content.protocolMessage||content.reactionMessage||content.senderKeyDistributionMessage||content.pollUpdateMessage&&!allowPoll||content.keepInChatMessage||content.groupStatusMessage||content.groupStatusMessageV2)return null;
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
  const content=unwrap(message.message,true);
  if(!content)return null;
  const poll=object(content.pollUpdateMessage),isPoll=!!content.pollUpdateMessage;
  const explicitAd=isPoll?undefined:contentAd(content);
  const body=messageBody(content),hasMedia=mediaKeys.some(key=>!!content[key]);
  if(!body&&!hasMedia&&!isPoll&&!explicitAd)return null;
  let from=incomingPhoneFromJid(remote)||incomingPhoneFromJid(key.remoteJidAlt);
  if(!from&&remote.endsWith('@lid')&&options.resolvePhone)from=incomingPhoneFromJid(await boundedLookup(()=>options.resolvePhone!(remote)));
  if(!from)return null;
  rememberName(accountId,from,displayName(from,options.contactName?.(from),message.pushName));
  if(isPoll){
    const parent=object(poll.pollCreationMessageKey),vote=object(poll.vote),parentId=identifier(parent.id);
    if(parent.fromMe!==true||!parentId||!(vote.encPayload instanceof Uint8Array)||!(vote.encIv instanceof Uint8Array)||vote.encPayload.length<16||vote.encIv.length!==12)return null;
    const providerMessageId=`socket:${accountId}:${parentId}`;
    const selected=await decodeSocketFollowupPollVote(accountId,providerMessageId,from,{encPayload:vote.encPayload,encIv:vote.encIv},[remote,text(key.remoteJidAlt,200),`${from.slice(1)}@s.whatsapp.net`],options.ownJids||[]);
    if(!selected||options.isActive&&!options.isActive())return null;
    return {accountId,messageId,from,name:displayName(from,options.contactName?.(from),message.pushName),body:selected,timestamp:timestamp(poll.senderTimestampMs)||sentAt,receivedAt:options.receivedAt??Date.now(),hasMedia:false,choice:{messageId:providerMessageId,option:selected}};
  }
  if(explicitAd){
    rememberAd(accountId,from,explicitAd,sentAt,options.receivedAt??Date.now());
    await recordAd({accountId,phone:from,ad:explicitAd,providerMessageId:`socket:${accountId}:${messageId}`,sourceTimestamp:sentAt,receivedAt:options.receivedAt??Date.now(),name:displayName(from,options.contactName?.(from),message.pushName),sourceKind:'INCOMING'});
  }
  if(!body&&!hasMedia)return null;
  const ad=explicitAd||cachedAd(accountId,from);
  const triggerMessage=contentTriggerMessage(content);
  return {accountId,messageId,from,name:displayName(from,options.contactName?.(from),message.pushName),body,timestamp:sentAt,receivedAt:options.receivedAt??Date.now(),hasMedia,...(ad?{ad}:{}),...(triggerMessage?{triggerMessage}:{})};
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
  rememberName(accountId,from,displayName(from,options.contactName?.(from),raw.notifyName));
  if(typeof message.getContact==='function')contact=object(await boundedLookup(()=>(message.getContact as ()=>Promise<unknown>).call(value)));
  rememberName(accountId,from,displayName(from,contact.name,contact.pushname,contact.verifiedName,raw.notifyName));
  const body=text(message.body||message.selectedButtonId||message.selectedRowId),hasMedia=message.hasMedia===true||['location','vcard','multi_vcard'].includes(text(message.type));
  const explicitAd=adFromContext(raw.ctwaContext,true)||adFromContext({referral:raw.referral})||adFromContext(raw.contextInfo)||adFromContext(raw.linkPreview)||contentAd(raw);
  if(explicitAd){
    rememberAd(accountId,from,explicitAd,sentAt,options.receivedAt??Date.now());
    await recordAd({accountId,phone:from,ad:explicitAd,providerMessageId:identifier(rawId)||`browser:${accountId}:${messageId}`,sourceTimestamp:sentAt,receivedAt:options.receivedAt??Date.now(),name:displayName(from,contact.name,contact.pushname,contact.verifiedName,raw.notifyName),sourceKind:'INCOMING'});
  }
  if(!body&&!hasMedia)return null;
  const ad=explicitAd||cachedAd(accountId,from);
  const triggerMessage=contextTriggerMessage(raw.ctwaContext,true)||contextTriggerMessage({referral:raw.referral})||contextTriggerMessage(raw.contextInfo)||contentTriggerMessage(raw);
  return {accountId,messageId,from,name:displayName(from,contact.name,contact.pushname,contact.verifiedName,raw.notifyName),body,timestamp:sentAt,receivedAt:options.receivedAt??Date.now(),hasMedia,...(ad?{ad}:{}),...(triggerMessage?{triggerMessage}:{})};
}

async function captureSocketAd(accountId:string,value:unknown,options:IncomingOptions,onlyAutomatic:boolean):Promise<boolean>{
  const message=object(value),key=object(message.key),remote=text(key.remoteJid,200);
  if(onlyAutomatic&&!key.fromMe||message.broadcast||message.multicast||message.ignore||message.isGroupHistoryMessage||message.messageStubType||!/^\d+(?::\d+)?@(?:s\.whatsapp\.net|c\.us|lid)$/.test(remote))return false;
  const sentAt=timestamp(message.messageTimestamp),content=unwrap(message.message);
  const messageId=identifier(key.id);
  if(!sentAt||!content||!messageId)return false;
  const automated=!!contentAd(content,0,messageBody(content));
  const ad=contentAd(content);
  if(onlyAutomatic&&!automated)return false;
  const body=text(content.conversation||object(content.extendedTextMessage).text);
  const receivedAt=options.receivedAt??Date.now();
  // Some Business greetings omit ad flags. The workflow still requires this
  // exact text to match an active rule before it can start a conversation.
  const liveGreeting=!onlyAutomatic&&key.fromMe===true&&!options.history&&!!body&&Math.min(sentAt,receivedAt)>Date.now()-AD_CONTEXT_TTL_MS;
  if(!ad&&!liveGreeting)return false;
  let phone=incomingPhoneFromJid(remote)||incomingPhoneFromJid(key.remoteJidAlt);
  if(!phone&&remote.endsWith('@lid')&&options.resolvePhone)phone=incomingPhoneFromJid(await boundedLookup(()=>options.resolvePhone!(remote)));
  if(!phone||ownRecipient(phone,remote,options)||options.isActive&&!options.isActive())return false;
  const sourceKind=options.history?'HISTORY':key.fromMe?(automated?'AUTO_GREETING':'CARD'):'INCOMING';
  const remembered=!!ad&&!options.history&&sourceKind!=='CARD'&&rememberAd(accountId,phone,ad,sentAt,receivedAt);
  if(ad)await recordAd({accountId,phone,ad,providerMessageId:`socket:${accountId}:${messageId}`,sourceTimestamp:sentAt,receivedAt,name:displayName(phone,options.contactName?.(phone),key.fromMe?null:message.pushName),sourceKind});
  if(liveGreeting)await persistIncomingMessage({accountId,messageId,from:phone,name:await greetingName(accountId,phone,remote,options),body:'',triggerMessage:body,source:'AUTO_GREETING',timestamp:sentAt,receivedAt,hasMedia:false,...(ad?{ad}:{})},options.isActive||(()=>true));
  return onlyAutomatic?remembered:true;
}

export function captureSocketAutomatedAdContext(accountId:string,value:unknown,options:IncomingOptions={}){return captureSocketAd(accountId,value,options,true);}
export function captureSocketAdMetadata(accountId:string,value:unknown,options:IncomingOptions={}){return captureSocketAd(accountId,value,options,false);}

async function captureWebAd(accountId:string,value:unknown,options:IncomingOptions,onlyAutomatic:boolean):Promise<boolean>{
  const message=object(value),raw=object(message.rawData||message._data),id=object(message.id);
  const fromMe=!!(message.fromMe||id.fromMe),history=options.history||raw.isNewMsg===false;
  const remote=text(fromMe?message.to||id.remote:message.from||id.remote,200);
  if(onlyAutomatic&&(!fromMe||history)||message.broadcast||message.isStatus||message.author||!/^\d+(?::\d+)?@(?:c\.us|s\.whatsapp\.net|lid)$/.test(remote))return false;
  if(message.latestEditSenderTimestampMs||raw.latestEditSenderTimestampMs)return false;
  const sentAt=timestamp(message.timestamp),body=text(message.body);
  const messageId=identifier(id._serialized||id.$1)||identifier(id.id);
  if(!sentAt||!messageId)return false;
  let ad:IncomingWhatsAppMessage['ad'],automated=false;
  for(const [context,explicit] of [[raw.ctwaContext,true],[raw.contextInfo,false],[raw.linkPreview,false],[{referral:raw.referral},false]] as const){
    const possible=adFromContext(context,explicit);
    if(possible){
      const isAutomated=automatedGreeting(context,body)||automatedGreeting(raw,body);
      if(!onlyAutomatic||isAutomated){ad=possible;automated=isAutomated;break;}
    }
  }
  if(!ad&&!onlyAutomatic){ad=contentAd(raw);automated=!!contentAd(raw,0,body);}
  const receivedAt=options.receivedAt??Date.now();
  const liveGreeting=!onlyAutomatic&&fromMe&&!history&&message.type==='chat'&&!!body&&Math.min(sentAt,receivedAt)>Date.now()-AD_CONTEXT_TTL_MS;
  if(!ad&&!liveGreeting)return false;
  let phone=incomingPhoneFromJid(remote);
  if(!phone&&remote.endsWith('@lid')&&options.resolvePhone)phone=incomingPhoneFromJid(await boundedLookup(()=>options.resolvePhone!(remote)));
  if(!phone||ownRecipient(phone,remote,options)||options.isActive&&!options.isActive())return false;
  const sourceKind=history?'HISTORY':fromMe?(automated?'AUTO_GREETING':'CARD'):'INCOMING';
  const remembered=!!ad&&!history&&sourceKind!=='CARD'&&rememberAd(accountId,phone,ad,sentAt,receivedAt);
  if(ad)await recordAd({accountId,phone,ad,providerMessageId:identifier(id._serialized||id.$1)||`browser:${accountId}:${messageId}`,sourceTimestamp:sentAt,receivedAt,name:displayName(phone,options.contactName?.(phone),fromMe?null:raw.notifyName),sourceKind});
  if(liveGreeting)await persistIncomingMessage({accountId,messageId:identifier(id.id)||messageId,from:phone,name:await greetingName(accountId,phone,remote,options),body:'',triggerMessage:body,source:'AUTO_GREETING',timestamp:sentAt,receivedAt,hasMedia:false,...(ad?{ad}:{})},options.isActive||(()=>true));
  return onlyAutomatic?remembered:true;
}

export function captureWebAutomatedAdContext(accountId:string,value:unknown,options:IncomingOptions={}){return captureWebAd(accountId,value,options,true);}
export function captureWebAdMetadata(accountId:string,value:unknown,options:IncomingOptions={}){return captureWebAd(accountId,value,options,false);}

export async function captureWebFollowupPoll(accountId:string,value:unknown,options:IncomingOptions={}):Promise<boolean>{
  const message=object(value),id=object(message.id),raw=object(message.rawData||message._data);
  if(message.type!=='poll_creation'||!(message.fromMe||id.fromMe)||raw.isNewMsg===false||options.isActive&&!options.isActive())return false;
  const remote=text(message.to||id.remote,200);
  let phone=incomingPhoneFromJid(remote);
  if(!phone&&remote.endsWith('@lid')&&options.resolvePhone)phone=incomingPhoneFromJid(await boundedLookup(()=>options.resolvePhone!(remote)));
  return !!phone&&!!await bindWebFollowupPoll(accountId,phone,value,options.isActive);
}

export async function normalizeWebPollVote(accountId:string,value:unknown,options:IncomingOptions={}):Promise<IncomingWhatsAppMessage|null>{
  const vote=object(value),parent=object(vote.parentMessage),parentKey=object(vote.parentMsgKey);
  const id=object(parent.id),raw=object(parent.rawData||parent._data);
  const voter=typeof vote.voter==='string'?vote.voter:text(object(vote.voter)._serialized,200);
  const sentAt=timestamp(vote.interractedAtTs);
  if(!sentAt||!/^\d+(?::\d+)?@(?:c\.us|s\.whatsapp\.net|lid)$/.test(voter)||raw.isGroupMsg||options.isActive&&!options.isActive())return null;
  const remote=text(parent.to||id.remote||parentKey.remote,200);
  if(remote&&!/^\d+(?::\d+)?@(?:c\.us|s\.whatsapp\.net|lid)$/.test(remote))return null;
  const resolve=async(jid:string)=>incomingPhoneFromJid(jid)||(jid.endsWith('@lid')&&options.resolvePhone?incomingPhoneFromJid(await boundedLookup(()=>options.resolvePhone!(jid))):null);
  const from=await resolve(voter),peer=remote?await resolve(remote):null;
  if(!from||peer&&peer!==from)return null;
  const parentMessage={...parent,id:Object.keys(id).length?id:parentKey};
  const choice=await selectedWebFollowupPollOption(accountId,from,parentMessage,vote.selectedOptions,options.isActive);
  if(!choice||options.isActive&&!options.isActive())return null;
  return {accountId,messageId:`poll-vote:${hash(`${choice.messageId}:${from}:${sentAt}:${choice.option}`)}`,from,name:null,body:choice.option,timestamp:sentAt,receivedAt:options.receivedAt??Date.now(),hasMedia:false,choice};
}

// Resolve the workflow lazily: it uses whatsappProvider for its durable outbox,
// while these event handlers are installed by the same provider modules.
export async function persistIncomingMessage(event:IncomingWhatsAppMessage,isActive:()=>boolean){
  if(!isActive())return;
  if(!event.choice&&event.source!=='AUTO_GREETING')event=await associateIncomingAd(event);
  if(!isActive())return;
  const {receiveFollowupMessage}=await import('./whatsapp-followup');
  const {receiveBulkMessagingReply}=await import('./bulk-messaging');
  // The workflow deduplicates the original stanza ID. A lost database response
  // can therefore be retried without producing another greeting or question.
  for(let attempt=0;attempt<3&&isActive();attempt++){
    try{
      const results=await Promise.allSettled([receiveFollowupMessage(event),receiveBulkMessagingReply(event)]);
      const failure=results.find(result=>result.status==='rejected');
      if(failure?.status==='rejected')throw failure.reason;
      return;
    }
    catch(error){if(attempt===2)throw error;await new Promise(resolve=>setTimeout(resolve,150*(attempt+1)));}
  }
}

const incomingWebClients=new WeakSet<object>();
export function attachWebIncomingMessages(accountId:string,client:import('whatsapp-web.js').Client,isActive:()=>boolean){
  if(incomingWebClients.has(client)||typeof client.on!=='function')return;
  incomingWebClients.add(client);
  let incoming=Promise.resolve();
  const resolvePhone=async(jid:string)=>{const mappings=await client.getContactLidAndPhone([jid]);return mappings.find(mapping=>mapping.lid===jid)?.pn;};
  const resolveName=typeof client.getContactById==='function'?async(jid:string)=>{const contact=await client.getContactById(jid);return contact.name||contact.pushname;}:undefined;
  client.on('message_create',message=>{
    const receivedAt=Date.now();
    if(!isActive())return;
    if(message.type==='poll_creation')incoming=incoming.then(async()=>{if(isActive())await captureWebFollowupPoll(accountId,message,{receivedAt,resolvePhone,isActive});}).catch(()=>{console.error(JSON.stringify({event:'whatsapp_poll_capture_failed',transport:'browser'}));});
    const ownJids=[client.info?.wid?._serialized].filter((jid):jid is string=>!!jid);
    void captureWebAdMetadata(accountId,message,{receivedAt,resolvePhone,resolveName,isActive,ownJids}).catch(()=>{console.error(JSON.stringify({event:'whatsapp_ad_context_capture_failed',transport:'browser'}));});
  });
  client.on('message',message=>{
    const receivedAt=Date.now();
    incoming=incoming.then(async()=>{
      if(!isActive())return;
      const event=await normalizeWebIncomingMessage(accountId,message,{receivedAt,resolvePhone});
      if(event)await persistIncomingMessage(event,isActive);
    }).catch(()=>{console.error(JSON.stringify({event:'whatsapp_incoming_capture_failed',transport:'browser'}));});
  });
  client.on('vote_update',vote=>{
    const receivedAt=Date.now();
    incoming=incoming.then(async()=>{
      if(!isActive())return;
      const event=await normalizeWebPollVote(accountId,vote,{receivedAt,resolvePhone,isActive});
      if(event)await persistIncomingMessage(event,isActive);
    }).catch(()=>{console.error(JSON.stringify({event:'whatsapp_poll_capture_failed',transport:'browser'}));});
  });
}
