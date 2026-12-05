import { db, databaseTransaction } from './db';
import { queueDeliveryWriteback } from './delivery';
import { AppError, decrypt } from './security';
import { isDemo } from './config';
import type { Prisma, Sender } from '@/generated/mongo';
import { existsSync } from 'node:fs';
import { EncryptedAuthStore } from './whatsapp-archives';
import QRCode from 'qrcode';
import { phoneSchema } from './validation';
import { isWhatsAppGroup, mergeWhatsAppContact, type WhatsAppContact } from './simple-shared';
import { nativeWhatsAppLogin, NativeWhatsAppProvider } from './whatsapp-native';
import { installWhatsAppCompatibility } from './whatsapp-compat';
import { socketWhatsApp } from './whatsapp-mode';
import { SocketWhatsAppProvider } from './whatsapp-socket';
import { assertMessageSubmission } from './message-submission';
import { clearWhatsAppLoginData } from './whatsapp-login-data';
import { attachWebIncomingMessages, clearIncomingAdContext } from './whatsapp-incoming';
import {bindWebFollowupPoll,reserveWebFollowupPoll} from './whatsapp-followup-polls';
import {validateBulkAttachment,type BulkAttachmentData} from './bulk-attachments';
import {BULK_CAPTION_LIMIT,BULK_TEXT_LIMIT} from './bulk-messaging-shared';

export class UncertainDelivery extends Error {}
export interface SendInput {to:string;body:string;poll?:{options:string[]};attachment?:BulkAttachmentData;template?:string|null;language?:string;parameters:string[];messageId?:string;followupClaimToken?:string;bulkClaimToken?:string;purpose?:'LEAD_SENT_NOTIFICATION'|'EXECUTIVE_LEAD_SENT_NOTIFICATION'|'WHATSAPP_FOLLOWUP'|'WHATSAPP_BULK'}
export function prepareWhatsAppAttachment(input:SendInput):BulkAttachmentData|null{
  if(input.purpose==='WHATSAPP_BULK'){
    if(!input.messageId||!input.bulkClaimToken)throw new AppError(409,'This bulk message has no active sending claim.','WORK_CANCELLED');
    if(input.poll||isWhatsAppGroup(input.to))throw new AppError(400,'Bulk messaging supports individual phone numbers and text or file messages.');
    if(typeof input.body!=='string'||!input.body.trim()||input.body.length>(input.attachment?BULK_CAPTION_LIMIT:BULK_TEXT_LIMIT))throw new AppError(400,`Write a message of up to ${input.attachment?BULK_CAPTION_LIMIT:BULK_TEXT_LIMIT} characters.`);
  }
  if(!input.attachment)return null;
  if(input.purpose!=='WHATSAPP_BULK')throw new AppError(400,'File attachments are available for bulk messages.');
  if(!(input.attachment.data instanceof Uint8Array)||typeof input.attachment.filename!=='string'||typeof input.attachment.mimeType!=='string')throw new AppError(400,'Choose a valid attachment.');
  return validateBulkAttachment(input.attachment.data,input.attachment.filename,input.attachment.mimeType);
}
export interface WhatsAppProvider {
  connect(options?:{interactive?:boolean;requireActive?:boolean}):Promise<void>;
  disconnect():Promise<void>;
  getConnectionStatus():Promise<string>;
  getQRCode():Promise<string|null>;
  sendMessage(input:SendInput):Promise<{id:string;status:'SUBMITTED'}>;
  getMessageStatus(id:string):Promise<string|null>;
  handleIncomingEvents(event:unknown):Promise<void>;
}
export class DemoWhatsAppProvider implements WhatsAppProvider {
  constructor(private sender:Sender) {}
  async connect(){await db.sender.update({where:{id:this.sender.id},data:{status:'CONNECTED',lastConnectedAt:new Date(),lastError:null,qrCode:null}});}
  async disconnect(){await db.sender.update({where:{id:this.sender.id},data:{status:'DISCONNECTED',qrCode:null}});}
  async getConnectionStatus(){return (await db.sender.findUniqueOrThrow({where:{id:this.sender.id}})).status;}
  async getQRCode(){return null;}
  async sendMessage(input:SendInput){prepareWhatsAppAttachment(input);if(await this.getConnectionStatus()!=='CONNECTED')throw new AppError(409,'Demo sender is disconnected');await assertMessageSubmission(input,this.sender.id);return {id:`demo-${crypto.randomUUID()}`,status:'SUBMITTED' as const};}
  async getMessageStatus(){return 'SUBMITTED';}
  async handleIncomingEvents(){}
}
export class MetaWhatsAppProvider implements WhatsAppProvider {
  constructor(private sender:Sender){}
  private credentials(){if(!this.sender.encryptedCredentials)throw new AppError(400,'Configure a phone number ID and access token');return JSON.parse(decrypt(this.sender.encryptedCredentials)) as {phoneNumberId:string;accessToken:string};}
  private url(){const {phoneNumberId}=this.credentials();if(!/^\d+$/.test(phoneNumberId))throw new AppError(400,'Invalid Meta phone number ID');return `https://graph.facebook.com/${process.env.META_GRAPH_VERSION||'v25.0'}/${phoneNumberId}`;}
  async connect(){const c=this.credentials();const r=await fetch(this.url(),{headers:{Authorization:`Bearer ${c.accessToken}`},signal:AbortSignal.timeout(15000)});if(!r.ok)throw new AppError(400,'Meta authorization failed. Verify the access token and phone number ID.');await db.sender.update({where:{id:this.sender.id},data:{status:'CONNECTED',lastConnectedAt:new Date(),lastError:null}});}
  async disconnect(){await db.sender.update({where:{id:this.sender.id},data:{status:'DISCONNECTED'}});}
  async getConnectionStatus(){return this.sender.status;}
  async getQRCode(){return null;}
  async sendMessage(input:SendInput){
    if(input.purpose==='WHATSAPP_BULK'||input.attachment)throw new AppError(400,'Bulk messages require a linked WhatsApp account.');
    if(isWhatsAppGroup(input.to))throw new AppError(400,'Use a linked WhatsApp account to send to groups.');
    if(!input.template)throw new AppError(400,'Set an approved Meta template for this sheet. Automatic notifications always use approved templates.');
    const payload={messaging_product:'whatsapp',to:input.to.replace('+',''),type:'template',template:{name:input.template,language:{code:input.language||'en'},components:[{type:'body',parameters:input.parameters.map(text=>({type:'text',text}))}]}};
    await assertMessageSubmission(input,this.sender.id);
    let response:Response;
    try{response=await fetch(`${this.url()}/messages`,{method:'POST',headers:{Authorization:`Bearer ${this.credentials().accessToken}`,'Content-Type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(25000)});}catch{throw new UncertainDelivery('Provider request timed out or connection was interrupted; acceptance is unknown. Verify in Meta before resending.');}
    if(!response.ok){if(response.status>=500)throw new UncertainDelivery('Meta returned a server error; acceptance is unknown.');throw new AppError(400,`Meta rejected the notification (HTTP ${response.status}). Check template approval, recipient authorization and account limits.`);}
    const result=await response.json();
    if(!result.messages?.[0]?.id)throw new UncertainDelivery('Meta returned no message identifier; acceptance is unknown.');
    return {id:result.messages[0].id,status:'SUBMITTED' as const};
  }
  async getMessageStatus(id:string){return (await db.message.findUnique({where:{providerMessageId:id}}))?.status||null;}
  async handleIncomingEvents(event:unknown){
    const payload=event as {entry?:Array<{changes?:Array<{value?:{metadata?:{phone_number_id?:string};statuses?:Array<{id:string;status:string;timestamp?:string}>}}>} >};
    const rank:Record<string,number>={SUBMITTED:1,SENT:2,DELIVERED:3,READ:4,FAILED:0};
    for(const entry of payload.entry||[])for(const change of entry.changes||[]){
      if(change.value?.metadata?.phone_number_id!==this.credentials().phoneNumberId)continue;
      for(const status of change.value?.statuses||[]){
        const message=await db.message.findUnique({where:{providerMessageId:status.id}});
        const value=status.status.toUpperCase();
        if(!message||message.senderId!==this.sender.id||!['SENT','DELIVERED','READ','FAILED'].includes(value))continue;
        if(message.status===value)continue;
        if(value==='FAILED' && ['DELIVERED','READ'].includes(message.status))continue;
        if(value!=='FAILED' && (rank[value]||0)<(rank[message.status]||0))continue;
        const date=status.timestamp?new Date(Number(status.timestamp)*1000):new Date();
        await databaseTransaction(async tx=>{
          const updated=await tx.message.updateMany({where:{id:message.id},data:{status:value,uncertain:false,...(value==='SENT'?{sentAt:date}:value==='DELIVERED'?{deliveredAt:date}:value==='READ'?{readAt:date}:{failedAt:date,failureReason:'Provider reported message delivery failure'})}});
          if(updated.count)await queueDeliveryWriteback(tx,message,`status:${value}:${message.providerMessageId}`);
        });
      }
    }
  }
}

type WClient=import('whatsapp-web.js').Client;
const clients=new Map<string,WClient>();
const contactWrites=new Map<string,Set<Promise<unknown>>>();
type WebSession={stopped:boolean;client?:WClient;opening?:Promise<void>};
const webSessions=new Map<string,WebSession>();
const webLogouts=new Map<string,Promise<void>>();
const webStorageWrites=new Map<string,Set<Promise<unknown>>>();
async function webStorageWork<T>(id:string,work:()=>Promise<T>){
  const pending=Promise.resolve().then(work),writes=webStorageWrites.get(id)||new Set<Promise<unknown>>();
  webStorageWrites.set(id,writes);writes.add(pending);
  try{return await pending;}finally{writes.delete(pending);if(!writes.size&&webStorageWrites.get(id)===writes)webStorageWrites.delete(id);}
}
export function registerWebClient(id:string,client:WClient|null){if(client){if(clients.has(id)&&clients.get(id)!==client)clearIncomingAdContext(id);clients.set(id,client);attachWebIncomingMessages(id,client,()=>clients.get(id)===client);}else{clients.delete(id);clearIncomingAdContext(id);}}
export async function waitForWebContactWrites(id:string){
  await Promise.allSettled([...(contactWrites.get(id)||[])]);
}
async function saveWebContacts(id:string,client:WClient,value:Record<string,unknown>){
  if(clients.get(id)!==client)return;
  const key=`whatsapp-contacts:${id}`;
  const write=Promise.resolve(db.setting.upsert({where:{key},create:{key,value:value as Prisma.InputJsonValue},update:{value:value as Prisma.InputJsonValue}}));
  const writes=contactWrites.get(id)||new Set<Promise<unknown>>();contactWrites.set(id,writes);writes.add(write);
  try{await write;}finally{writes.delete(write);if(!writes.size&&contactWrites.get(id)===writes)contactWrites.delete(id);}
}
export class WebWhatsAppProvider implements WhatsAppProvider {
  constructor(private sender:Sender){}
  async connect({requireActive=false}:{interactive?:boolean;requireActive?:boolean}={}){
    await webLogouts.get(this.sender.id);
    if(clients.has(this.sender.id))return;
    const existing=webSessions.get(this.sender.id);if(existing&&!existing.stopped)return;
    const session:WebSession={stopped:false};webSessions.set(this.sender.id,session);
    const mod=await import('whatsapp-web.js');
    if(session.stopped)return;
    const {Client,RemoteAuth}=mod.default||mod;
    const browser=[process.env.CHROME_PATH,...(process.platform==='win32'?['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Google/Chrome/Application/chrome.exe']:[])].find(p=>p&&existsSync(p));
    const store=new EncryptedAuthStore(),save=store.save.bind(store),extract=store.extract.bind(store);
    store.save=options=>session.stopped?Promise.resolve():webStorageWork(this.sender.id,()=>session.stopped?Promise.resolve():save(options));
    store.extract=options=>webStorageWork(this.sender.id,()=>{if(session.stopped)throw new Error('WhatsApp login cancelled');return extract(options);});
    const auth=new RemoteAuth({clientId:this.sender.id,dataPath:process.env.WHATSAPP_SESSION_DIR||'data/sessions',store,backupSyncIntervalMs:60000});
    const unlink=auth.logout.bind(auth),disconnect=auth.disconnect.bind(auth);
    auth.logout=()=>session.stopped?Promise.resolve():webStorageWork(this.sender.id,()=>session.stopped?Promise.resolve():unlink());
    auth.disconnect=()=>session.stopped?Promise.resolve():webStorageWork(this.sender.id,()=>session.stopped?Promise.resolve():disconnect());
    const prepare=auth.beforeBrowserInitialized.bind(auth),ready=auth.afterAuthReady.bind(auth);
    auth.beforeBrowserInitialized=async()=>{if(session.stopped)throw new Error('WhatsApp login cancelled');await prepare();if(session.stopped)throw new Error('WhatsApp login cancelled');};
    auth.afterAuthReady=async()=>{if(session.stopped)return;try{await ready();}finally{if(session.stopped)await auth.destroy();}};
    // Track compression as well as uploads; neither may recreate a deleted
    // profile archive after an explicit logout.
    const remote=auth as typeof auth&{storeRemoteSession(options?:{emit?:boolean}):Promise<void>};
    const backup=remote.storeRemoteSession.bind(remote);
    remote.storeRemoteSession=options=>session.stopped?Promise.resolve():webStorageWork(this.sender.id,()=>session.stopped?Promise.resolve():backup(options));
    const client=new Client({userAgent:false as unknown as string,webVersionCache:{type:'none'},authStrategy:auth,puppeteer:{headless:true,executablePath:browser,args:['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage']}});
    session.client=client;
    clients.set(this.sender.id,client);
    const update=(data:Record<string,unknown>)=>session.stopped||clients.get(this.sender.id)!==client?Promise.resolve():db.sender.updateMany({where:{id:this.sender.id,status:{notIn:['DISCONNECTING','DISCONNECTED']}},data}).then(()=>{}).catch(()=>{});
    client.on('qr',async qr=>{await update({status:'WAITING_QR',qrCode:await QRCode.toDataURL(qr),lastError:null});});
    client.on('ready',async()=>{await update({status:'CONNECTED',qrCode:null,phone:client.info?.wid?.user?`+${client.info.wid.user}`:null,lastConnectedAt:new Date(),lastError:null});if(session.stopped)return;registerWebClient(this.sender.id,client);await this.reconcileMessages().catch(()=>{});if(!session.stopped)await this.refreshContacts().catch(()=>{});});
    client.on('auth_failure',async()=>{await update({status:'AUTH_REQUIRED',qrCode:null,lastError:'Authentication failed. Reconnect and scan a new QR code.'});session.stopped=true;if(clients.get(this.sender.id)===client){clients.delete(this.sender.id);clearIncomingAdContext(this.sender.id);}});
    client.on('disconnected',async()=>{await update({status:'DISCONNECTED',qrCode:null});session.stopped=true;if(clients.get(this.sender.id)===client){clients.delete(this.sender.id);clearIncomingAdContext(this.sender.id);}});
    // Unofficial acknowledgments are intentionally not translated into confirmed delivery/read events.
    client.on('message_ack',()=>{});
    const started=await db.sender.updateMany({where:{id:this.sender.id,status:requireActive?{in:['CONNECTED','CONNECTING','WAITING_QR','WAITING_LOGIN','ERROR']}:{not:'DISCONNECTING'}},data:{status:'CONNECTING',qrCode:null}});
    if(!started.count||session.stopped){session.stopped=true;await client.destroy();return;}
    session.opening=client.initialize();
    void session.opening.catch(async()=>{if(session.stopped)return;await update({status:'ERROR',lastError:'Could not connect to WhatsApp. Please try again.',qrCode:null});session.stopped=true;if(clients.get(this.sender.id)===client){clients.delete(this.sender.id);clearIncomingAdContext(this.sender.id);}await client.destroy().catch(()=>{});});
  }
  async disconnect(){
    const pending=webLogouts.get(this.sender.id);if(pending)return pending;
    const session=webSessions.get(this.sender.id);if(session)session.stopped=true;
    const client=clients.get(this.sender.id)||session?.client;clients.delete(this.sender.id);clearIncomingAdContext(this.sender.id);client?.removeAllListeners();
    const work=(async()=>{
      if(client){
        // The unlink network request is best effort. Local profile removal is
        // controlled here so a late SDK logout cannot delete a new login.
        void client.pupPage?.evaluate(()=>{
          const app=window as unknown as {require:(name:string)=>{Socket:{logout:()=>Promise<void>}}};
          return app.require('WAWebSocketModel').Socket.logout();
        }).catch(()=>{});
        await client.destroy();
      }
      await session?.opening?.catch(()=>{});
      if(client)await client.destroy();
      await Promise.allSettled([...(webStorageWrites.get(this.sender.id)||[])]);
      await waitForWebContactWrites(this.sender.id);
      await clearWhatsAppLoginData(this.sender.id);
      await db.sender.update({where:{id:this.sender.id},data:{status:'DISCONNECTED'}});
      if(webSessions.get(this.sender.id)===session)webSessions.delete(this.sender.id);
    })();
    webLogouts.set(this.sender.id,work);
    try{await work;}finally{if(webLogouts.get(this.sender.id)===work)webLogouts.delete(this.sender.id);}
  }
  async getConnectionStatus(){const c=clients.get(this.sender.id);if(!c)return 'DISCONNECTED';return (await c.getState())==='CONNECTED'?'CONNECTED':'CONNECTING';}
  async getQRCode(){return (await db.sender.findUniqueOrThrow({where:{id:this.sender.id}})).qrCode;}
  async refreshContacts(){
    const client=clients.get(this.sender.id);if(!client||await this.getConnectionStatus()!=='CONNECTED')throw new AppError(409,'WhatsApp is disconnected','DISCONNECTED');
    try{
      await client.pupPage!.evaluate(installWhatsAppCompatibility).catch(()=>{});
      // Full chat serialization also reads old messages. A damaged message must
      // not prevent selecting otherwise valid contacts from this account.
      const [contacts,chats]=await Promise.allSettled([client.getContacts(),client.pupPage!.evaluate(()=>{
        const app=window as unknown as {require:(name:string)=>{Chat:{getModelsArray:()=>Array<{id:{_serialized:string;user:string};name?:string;formattedTitle?:string;groupMetadata?:{subject?:string;isPastParticipant?:boolean}}>}}};
        return app.require('WAWebCollections').Chat.getModelsArray().filter(c=>/@(c\.us|lid|g\.us)$/.test(c.id._serialized)&&c.groupMetadata?.isPastParticipant!==true).map(c=>({id:c.id._serialized,name:c.groupMetadata?.subject||c.name||c.formattedTitle||'',number:c.id.user}));
      })]);
      if(contacts.status==='rejected'&&chats.status==='rejected')throw contacts.reason;
      const previous=await db.setting.findUnique({where:{key:`whatsapp-contacts:${this.sender.id}`}});
      const people=new Map<string,WhatsAppContact>(((previous?.value as {contacts?:WhatsAppContact[]})?.contacts||[]).map(c=>[c.phone,c]));
      if(chats.status==='fulfilled')for(const id of people.keys())if(isWhatsAppGroup(id))people.delete(id);
      const records=[...(chats.status==='fulfilled'?chats.value||[]:[]).map(c=>({...c,savedName:''})),...(contacts.status==='fulfilled'?contacts.value:[]).filter(c=>!c.isGroup&&!c.isMe&&c.isWAContact!==false).map(c=>({id:c.id._serialized,name:c.pushname||'',savedName:c.name||'',number:c.number}))];
      const lids=[...new Set(records.filter(r=>r.id.endsWith('@lid')).map(r=>r.id))];
      const numbers=new Map<string,string>();
      for(let i=0;i<lids.length;i+=20){
        const resolved=await Promise.allSettled(lids.slice(i,i+20).map(id=>client.getContactLidAndPhone([id])));
        for(const result of resolved)if(result.status==='fulfilled')for(const r of result.value)if(r.lid&&r.pn)numbers.set(r.lid,r.pn);
      }
      for(const record of records){
        if(isWhatsAppGroup(record.id)){people.set(record.id,{phone:record.id,name:record.name.trim().slice(0,100)||record.id,kind:'group'});continue;}
        const raw=record.id.endsWith('@lid')?numbers.get(record.id)?.split('@')[0]:record.id.endsWith('@c.us')?record.number:undefined;
        if(!raw)continue;const number=phoneSchema.safeParse(`+${raw}`);if(!number.success||number.data===`+${client.info?.wid?.user}`)continue;
        people.set(number.data,mergeWhatsAppContact(people.get(number.data),number.data,record.savedName,record.name));
      }
      const value={contacts:[...people.values()].sort((a,b)=>a.name.localeCompare(b.name)),updatedAt:new Date().toISOString(),error:null};
      await saveWebContacts(this.sender.id,client,value);
      return value.contacts;
    }catch(error){
      if(clients.get(this.sender.id)!==client)return [];
      const key=`whatsapp-contacts:${this.sender.id}`;const previous=await db.setting.findUnique({where:{key}});const value={...((previous?.value||{contacts:[],updatedAt:null}) as object),error:'Could not load contacts and groups. Refresh or add a phone number.'};
      await saveWebContacts(this.sender.id,client,value);throw error;
    }
  }
  async sendMessage(input:SendInput){
    const attachment=prepareWhatsAppAttachment(input);
    const c=clients.get(this.sender.id);if(!c||await this.getConnectionStatus()!=='CONNECTED')throw new AppError(409,'WhatsApp is disconnected','DISCONNECTED');
    try{await c.pupPage!.evaluate(installWhatsAppCompatibility);}catch{throw new AppError(409,'WhatsApp is reconnecting; outgoing leads remain queued.','DISCONNECTED');}
    let recipient:{_serialized:string}|null;
    if(isWhatsAppGroup(input.to)){
      let group:import('whatsapp-web.js').GroupChat;
      try{group=await c.getChatById(input.to) as import('whatsapp-web.js').GroupChat;}catch{
        if(clients.get(this.sender.id)!==c||await this.getConnectionStatus().catch(()=>'DISCONNECTED')!=='CONNECTED')throw new AppError(409,'WhatsApp is reconnecting; outgoing leads remain queued.','DISCONNECTED');
        throw new AppError(400,'This WhatsApp group is unavailable. Refresh contacts and groups, then select it again.');
      }
      if(!group?.isGroup)throw new AppError(400,'This WhatsApp group is unavailable.');
      const normalize=(id:string)=>id.replace(/:\d+@/,'@').replace('@s.whatsapp.net','@c.us');
      const own=c.info?.wid?._serialized||(c.info?.wid?.user?`${c.info.wid.user}@c.us`:'');
      const ownIds=new Set(own?[normalize(own)]:[]);
      let member=group.participants?.find(person=>ownIds.has(normalize(person.id._serialized)));
      if(!member&&own){
        let mapping:Array<{lid:string;pn:string}>;
        try{mapping=await c.getContactLidAndPhone([own]);}catch{throw new AppError(502,'Could not check WhatsApp group membership. Refresh contacts and groups, then try again.');}
        for(const item of mapping)for(const id of [item.lid,item.pn])if(id)ownIds.add(normalize(id));
        member=group.participants?.find(person=>ownIds.has(normalize(person.id._serialized)));
      }
      if(!member)throw new AppError(400,'The linked WhatsApp account is no longer a member of this group.');
      if(group.isReadOnly&&!member.isAdmin&&!member.isSuperAdmin)throw new AppError(400,'Only group admins can send messages to this WhatsApp group.');
      recipient={_serialized:input.to};
    }else{
      try{recipient=await c.getNumberId(input.to.replace('+',''));}catch{throw new AppError(502,'Could not check this WhatsApp number.');}
      if(!recipient)throw new AppError(400,'This phone number is not registered on WhatsApp.');
    }
    if(clients.get(this.sender.id)!==c)throw new AppError(409,'WhatsApp is reconnecting; outgoing leads remain queued.','DISCONNECTED');
    const pollSecret=input.poll?await reserveWebFollowupPoll(input,this.sender.id):undefined;
    const media=input.poll||attachment?await import('whatsapp-web.js'):null;
    const content=attachment&&media?new media.MessageMedia(attachment.mimeType,Buffer.from(attachment.data).toString('base64'),attachment.filename,attachment.data.length):input.poll&&media?new media.Poll(input.body,input.poll.options,{allowMultipleAnswers:false,messageSecret:pollSecret}):input.body;
    await assertMessageSubmission(input,this.sender.id);
    if(clients.get(this.sender.id)!==c)throw new AppError(409,'WhatsApp is reconnecting; outgoing questions remain queued.','DISCONNECTED');
    try{
      const message=await c.sendMessage(recipient._serialized,content,{sendSeen:false,...(attachment?{caption:input.body,sendMediaAsDocument:!['image/jpeg','image/png','image/webp','video/mp4'].includes(attachment.mimeType)}:{})});
      const id=(message?.id as {_serialized?:string;$1?:string}|undefined)?._serialized||(message?.id as {$1?:string}|undefined)?.$1;
      if(!id)throw new UncertainDelivery('WhatsApp returned no message identifier.');
      if(input.poll&&!await bindWebFollowupPoll(this.sender.id,input.to,message,()=>clients.get(this.sender.id)===c))throw new UncertainDelivery('The poll submission could not be associated with its saved question.');
      return {id,status:'SUBMITTED' as const};
    }catch{throw new UncertainDelivery('WhatsApp submission outcome is uncertain. Check the linked account before resending.');}
  }
  async reconcileMessages(){
    const client=clients.get(this.sender.id);if(!client||await this.getConnectionStatus()!=='CONNECTED')return;
    const messages=await db.message.findMany({where:{senderId:this.sender.id,status:'FAILED',uncertain:true,lead:{sheet:{connectionType:{startsWith:'SIMPLE_'}}}},orderBy:{lastAttemptAt:'desc'},take:100});
    const groups=new Map<string,typeof messages>();
    for(const message of messages){
      if(!message.lastAttemptAt)continue;
      groups.set(message.recipient,[...(groups.get(message.recipient)||[]),message]);
    }
    for(const [recipient,attempts] of groups){
      // Read existing outgoing messages only. An exact body, recipient and
      // attempt-time match repairs the record; it never retries a send.
      const matches=await client.pupPage!.evaluate(async input=>{
        type Existing={id:{fromMe:boolean;_serialized?:string;$1?:string};body:string;t:number};
        type Chat={msgs:{getModelsArray:()=>Existing[]}};
        const app=window as unknown as {WWebJS:{getChat:(id:string,options:{getAsModel:false})=>Promise<Chat|null>};require:(name:string)=>{loadEarlierMsgs:(options:{chat:Chat})=>Promise<Existing[]>}};
        const chat=await app.WWebJS.getChat(input.chatId,{getAsModel:false});
        if(!chat)return [];
        let loaded=chat.msgs.getModelsArray();
        const earliest=Math.min(...input.attempts.map(a=>a.attemptAt))-15000;
        // A restored tab initially holds only the last message of each chat.
        // Load bounded history before deciding an older attempt is unmatched.
        for(let page=0;page<10&&loaded.length<500&&(!loaded.length||Math.min(...loaded.map(m=>m.t*1000))>earliest);page++){
          try{
            const earlier=await app.require('WAWebChatLoadMessages').loadEarlierMsgs({chat});
            if(!earlier?.length)break;
            loaded=[...earlier,...loaded];
          }catch{break;}
        }
        loaded=[...new Map(loaded.filter(m=>m.id._serialized||m.id.$1).map(m=>[m.id._serialized||m.id.$1,m])).values()];
        return input.attempts.flatMap(attempt=>{
          const found=loaded.filter(m=>m.id.fromMe&&m.body===attempt.body&&Math.abs(m.t*1000-attempt.attemptAt)<15000);
          return found.length===1?[{messageId:attempt.id,id:found[0].id._serialized||found[0].id.$1,time:found[0].t*1000}]:[];
        });
      },{chatId:isWhatsAppGroup(recipient)?recipient:recipient.replace('+','')+'@c.us',attempts:attempts.map(m=>({id:m.id,body:decrypt(m.encryptedBody),attemptAt:m.lastAttemptAt!.getTime()}))}).catch(()=>[]);
      for(const match of matches){
        if(!match.id||await db.message.findUnique({where:{providerMessageId:match.id}}))continue;
        const message=attempts.find(attempt=>attempt.id===match.messageId);if(!message)continue;
        await databaseTransaction(async tx=>{
          const updated=await tx.message.updateMany({where:{id:message.id,status:'FAILED',uncertain:true},data:{status:'SUBMITTED',providerMessageId:match.id,submittedAt:new Date(match.time),uncertain:false,failedAt:null,failureReason:null}});
          if(updated.count)await queueDeliveryWriteback(tx,message,`reconciled:${message.attemptCount}`);
        });
      }
    }
  }
  async getMessageStatus(){return null;}
  async handleIncomingEvents(){}
}
export function whatsappProvider(sender:Sender):WhatsAppProvider {
  if(sender.provider==='DEMO'){if(!isDemo())throw new AppError(400,'Demo providers are disabled');return new DemoWhatsAppProvider(sender);}
  return sender.provider==='META'?new MetaWhatsAppProvider(sender):socketWhatsApp()?new SocketWhatsAppProvider(sender):nativeWhatsAppLogin()?new NativeWhatsAppProvider(sender):new WebWhatsAppProvider(sender);
}
