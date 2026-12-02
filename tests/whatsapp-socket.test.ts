import { EventEmitter } from 'node:events';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearTestModels } from './database-fixture';
const mocks=vi.hoisted(()=>({make:vi.fn(),version:vi.fn(),write:vi.fn(),instances:[] as any[]}));
vi.mock('baileys',async importOriginal=>({...await importOriginal<typeof import('baileys')>(),default:mocks.make,fetchLatestWaWebVersion:mocks.version}));
vi.mock('@/lib/public-sheet-editor',()=>({writePublicSheet:mocks.write,closePublicSheetEditor:vi.fn()}));
import { db } from '@/lib/db';
import { SocketWhatsAppProvider, closeSocketWhatsApp } from '@/lib/whatsapp-socket';
import { socketAuthState } from '@/lib/whatsapp-socket-auth';
import { UncertainDelivery, whatsappProvider } from '@/lib/whatsapp';
import { assignLead, dispatchMessage, synchronizeSheet, writebackLead } from '@/lib/engine';
import { dispatchLeadSentNotification } from '@/lib/lead-sent-notifications';
import { decrypt } from '@/lib/security';
import { SIMPLE_TEMPLATE } from '@/lib/simple-shared';
import { PublicSheetsProvider } from '@/lib/public-sheets';

beforeEach(async()=>{
  vi.stubEnv('WHATSAPP_LOGIN_MODE','socket');
  await clearTestModels(['FeedbackToken','Feedback','Followup','Message','Assignment','Lead','RuleRecipient','DistributionRule','SheetAccess','SyncLog','Sheet','Employee','Sender','Job','Setting']);
  await db.organization.upsert({where:{id:'legacy'},create:{id:'legacy',name:'Test organisation'},update:{}});
  mocks.instances.length=0;mocks.make.mockReset();mocks.write.mockReset().mockResolvedValue(undefined);
  mocks.version.mockReset().mockResolvedValue({version:[2,3000,1056942037],isLatest:true});
  mocks.make.mockImplementation((options:any)=>{
    const socket={options,ev:new EventEmitter(),ws:new EventEmitter(),user:{id:'919876543210:1@s.whatsapp.net'},
      end:vi.fn(),logout:vi.fn().mockResolvedValue(undefined),
      authState:{creds:options.auth.creds,keys:{set:vi.fn().mockResolvedValue(undefined),get:vi.fn(async(type:string)=>type==='app-state-sync-version'?{critical_unblock_low:{version:1}}:{})}},resyncAppState:vi.fn().mockResolvedValue(undefined),
      signalRepository:{lidMapping:{getPNForLID:vi.fn().mockResolvedValue('919876543212@s.whatsapp.net')}},
      groupFetchAllParticipating:vi.fn().mockResolvedValue({}),
      groupMetadata:vi.fn(async(id:string)=>({id,subject:'Sales group',participants:[{id:'919876543210@s.whatsapp.net'}]})),
      onWhatsApp:vi.fn(async(number:string)=>[{exists:true,jid:`${number}@s.whatsapp.net`}]),
      sendMessage:vi.fn(async(_to:string,_body:unknown,opts:any)=>({key:{id:opts.messageId}})),
      relayMessage:vi.fn().mockResolvedValue('private-protocol-request'),
    };mocks.instances.push(socket);return socket;
  });
});
afterEach(async()=>{await closeSocketWhatsApp();vi.unstubAllEnvs();vi.unstubAllGlobals();vi.restoreAllMocks();});
afterAll(()=>db.$disconnect());

async function fixture(){
  const sender=await db.sender.create({data:{organizationId:'legacy',name:'Socket account',provider:'WEB'}});
  const provider=whatsappProvider(sender) as SocketWhatsAppProvider;
  await provider.connect();return {sender,provider,socket:mocks.instances.at(-1)};
}
async function linked(){
  const f=await fixture();
  f.socket.ev.emit('creds.update',{registered:true});
  f.socket.ev.emit('connection.update',{connection:'open'});
  await vi.waitFor(async()=>expect(await f.provider.getConnectionStatus()).toBe('CONNECTED'));
  await f.provider.refreshContacts();
  return f;
}
async function source(senderId:string,groupRecipients=false){
  await db.setting.create({data:{key:'feedback:remoteRequired',value:false}});
  const employees=await Promise.all([1,2].map(i=>db.employee.create({data:{organizationId:'legacy',name:`${groupRecipients?'Group':'Employee'} ${i}`,phone:groupRecipients?`12036300000${i}@g.us`:`+91987654321${i}`,projects:[]}})));
  const sheet=await db.sheet.create({data:{organizationId:'legacy',name:'Test source',project:'Sales',spreadsheetId:'public-socket-test-spreadsheet',connectionType:'SIMPLE_PUBLIC',columnMapping:{customerName:'Name',mobile:'Phone'},rule:{create:{enabled:true,senderId,mode:'ROUND_ROBIN',template:SIMPLE_TEMPLATE,recipients:{create:employees.map((employee,position)=>({employeeId:employee.id,position}))}}}}});
  vi.stubGlobal('fetch',vi.fn(async()=>new Response('Name,Phone\nLead one,919800000001\nLead two,919800000002',{headers:{'content-type':'text/csv'}})));
  await synchronizeSheet(sheet.id);
  for(const lead of await db.lead.findMany({where:{sheetId:sheet.id},orderBy:{sourceRow:'asc'}}))await assignLead(lead.id);
  return {sheet,employees,messages:await db.message.findMany({where:{senderId},orderBy:{queuedAt:'asc'}})};
}

describe('WhatsApp QR login without Chromium',()=>{
  it('uses the live WhatsApp revision instead of the rejected bundled revision',async()=>{
    const f=await fixture();
    expect(f.socket.options.version).toEqual([2,3000,1056942037]);
  });
  it('refreshes a rejected revision and restores the same identity after a 405 handshake',async()=>{
    const f=await fixture();
    mocks.version.mockResolvedValue({version:[2,3000,1056942038],isLatest:true});
    f.socket.ev.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:405}}}});
    await vi.waitFor(async()=>expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'CONNECTING',lastError:expect.stringContaining('(405)')}));
    await vi.waitFor(()=>expect(mocks.make).toHaveBeenCalledTimes(2),{timeout:3000});
    expect(mocks.version).toHaveBeenCalledOnce();
    expect(mocks.instances[1].options.version).toEqual([2,3000,1056942038]);
    expect(mocks.instances[1].options.auth.creds.noiseKey).toEqual(f.socket.options.auth.creds.noiseKey);
    mocks.instances[1].ev.emit('connection.update',{qr:'fresh-qr-with-current-version'});
    await vi.waitFor(async()=>expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'WAITING_QR',lastError:null}));
  });
  it('keeps a visible diagnostic and last known revision when live version lookup fails',async()=>{
    const f=await fixture(),previous=f.socket.options.version;
    mocks.version.mockResolvedValue({version:[2,3000,1043857760],isLatest:false,error:new Error('Lookup unavailable')});
    f.socket.ev.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:405}}}});
    await vi.waitFor(()=>expect(mocks.make).toHaveBeenCalledTimes(2),{timeout:3000});
    expect(mocks.instances[1].options.version).toEqual(previous);
    expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'CONNECTING',lastError:expect.stringContaining('Could not check the current WhatsApp connection version')});
  });
  it('serves short protocol retries from bounded memory after the processing record is gone',async()=>{
    const f=await linked();const result=await f.provider.sendMessage({to:'+919876543211',body:'Temporary lead body',parameters:[]});
    const id=result.id.slice(`socket:${f.sender.id}:`.length);
    expect(await db.message.count()).toBe(0);expect(await f.socket.options.getMessage({id})).toEqual({conversation:'Temporary lead body'});
    const now=Date.now();const clock=vi.spyOn(Date,'now').mockReturnValue(now+11*60000);
    try{expect(await f.socket.options.getMessage({id})).toBeUndefined();}finally{clock.mockRestore();}
  });
  it('reuses verified recipient numbers and sends the clickable URL without waiting for a preview',async()=>{
    const f=await linked();
    for(let i=0;i<3;i++)await f.provider.sendMessage({to:'+919876543211',body:'Lead https://example.com/feedback/private-token',parameters:[]});
    expect(f.socket.onWhatsApp).toHaveBeenCalledOnce();
    expect(f.socket.sendMessage).toHaveBeenCalledTimes(3);
    expect(f.socket.sendMessage.mock.calls[0][1]).toEqual({text:'Lead https://example.com/feedback/private-token',linkPreview:null});
    expect(f.socket.options.keepAliveIntervalMs).toBe(15000);
  });
  it('keeps connection events responsive while contact synchronization is blocked',async()=>{
    const f=await linked();let finish!:(phone:string)=>void;
    f.socket.signalRepository.lidMapping.getPNForLID.mockImplementation(()=>new Promise<string>(resolve=>{finish=resolve;}));
    f.socket.ev.emit('contacts.upsert',[{id:'123@lid',name:'Pending contact'}]);
    await vi.waitFor(()=>expect(f.socket.signalRepository.lidMapping.getPNForLID).toHaveBeenCalled());
    try{
      f.socket.ev.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:515}}}});
      await vi.waitFor(()=>expect(mocks.make).toHaveBeenCalledTimes(2));
      mocks.instances[1].ev.emit('connection.update',{connection:'open'});
      await vi.waitFor(async()=>expect(await f.provider.getConnectionStatus()).toBe('CONNECTED'));
    }finally{finish('919876543212@s.whatsapp.net');}
  });
  it('releases disconnected-send retry delays as soon as WhatsApp reconnects',async()=>{
    const f=await linked();const data=await source(f.sender.id);
    const ids=data.messages.map(message=>message.id);
    await db.job.updateMany({where:{type:'SEND',entityId:{in:ids}},data:{runAt:new Date(Date.now()+60000)}});
    f.socket.ev.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:515}}}});
    await vi.waitFor(()=>expect(mocks.make).toHaveBeenCalledTimes(2));
    mocks.instances[1].ev.emit('connection.update',{connection:'open'});
    await vi.waitFor(async()=>expect(await db.job.count({where:{type:'SEND',entityId:{in:ids},runAt:{lte:new Date()}}})).toBe(2));
    expect(await db.message.count({where:{id:{in:ids},status:'QUEUED'}})).toBe(2);
    expect(f.socket.sendMessage).not.toHaveBeenCalled();
  });
  it('shows the QR in the existing account state and deduplicates concurrent connect requests',async()=>{
    const f=await fixture();await Promise.all([f.provider.connect(),f.provider.connect()]);
    expect(mocks.make).toHaveBeenCalledOnce();
    f.socket.ev.emit('connection.update',{qr:'private-pairing-qr'});
    await vi.waitFor(async()=>expect((await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).status).toBe('WAITING_QR'));
    expect(await f.provider.getQRCode()).toMatch(/^data:image\/png;base64,/);
  });
  it('preserves the actual paired identity through the 515 restart and a subsequent timeout',async()=>{
    const f=await fixture();f.socket.ev.emit('connection.update',{qr:'initial-private-qr'});
    await vi.waitFor(async()=>expect(await f.provider.getQRCode()).toMatch(/^data:image\/png;base64,/));
    // rc14 configures a pairing using me/account; it leaves registered false.
    f.socket.ev.emit('creds.update',{me:{id:f.socket.user.id,name:'Linked account'}});
    f.socket.ev.emit('connection.update',{isNewLogin:true});
    f.socket.ev.emit('connection.update',{qr:'late-old-qr'});
    await vi.waitFor(async()=>expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'WAITING_LOGIN',qrCode:null}));
    f.socket.ev.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:515}}}});
    await vi.waitFor(()=>expect(mocks.make).toHaveBeenCalledTimes(2),{timeout:3000});
    const restored=mocks.instances[1];
    expect(restored.options.auth.creds.registered).toBe(false);expect(restored.options.auth.creds.me.id).toBe(f.socket.user.id);
    expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'WAITING_LOGIN'});
    restored.ev.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:408}}}});
    await vi.waitFor(()=>expect(mocks.make).toHaveBeenCalledTimes(3),{timeout:3000});
    mocks.instances[2].ev.emit('connection.update',{connection:'open'});
    await vi.waitFor(async()=>expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'CONNECTED',qrCode:null}));
  });
  it('never replays stale credential counters after a slow earlier save completes',async()=>{
    const f=await fixture(),upsert=db.setting.upsert.bind(db.setting);
    let finishFirst!:()=>void,finishSecond!:()=>void;
    const first=new Promise<void>(resolve=>{finishFirst=resolve;}),second=new Promise<void>(resolve=>{finishSecond=resolve;});let saving=0;
    vi.spyOn(db.setting,'upsert').mockImplementation((input:any)=>{
      if(input.where.key===`whatsapp-socket-auth:${f.sender.id}:creds`){
        saving++;if(saving===1)return first.then(()=>upsert(input)) as ReturnType<typeof db.setting.upsert>;
        if(saving===2)return second.then(()=>upsert(input)) as ReturnType<typeof db.setting.upsert>;
      }
      return upsert(input);
    });
    const sdkUpdate=(nextPreKeyId:number)=>{
      const update={nextPreKeyId,firstUnuploadedPreKeyId:nextPreKeyId};
      Object.assign(f.socket.options.auth.creds,update);f.socket.ev.emit('creds.update',update);
    };
    sdkUpdate(1);await vi.waitFor(()=>expect(saving).toBe(1));
    sdkUpdate(813);sdkUpdate(1625);
    expect(f.socket.options.auth.creds.nextPreKeyId).toBe(1625);
    finishFirst();
    try{
      await vi.waitFor(()=>expect(saving).toBe(2));
      expect(f.socket.options.auth.creds.nextPreKeyId).toBe(1625);
    }finally{finishSecond();}
    await vi.waitFor(()=>expect(saving).toBe(3));
    const restored=await socketAuthState(f.sender.id);
    expect(restored.state.creds.nextPreKeyId).toBe(1625);
  });
  it('reports authenticated setup safely and renews the watchdog only when key setup progresses',async()=>{
    const timers=vi.spyOn(globalThis,'setTimeout'),clear=vi.spyOn(globalThis,'clearTimeout');
    const logs=vi.spyOn(console,'info').mockImplementation(()=>{});const f=await fixture();
    const deadlines=()=>timers.mock.calls.flatMap((call,index)=>call[1]===60000?[timers.mock.results[index].value]:[]);
    const initial=deadlines().at(-1);f.socket.ws.emit('CB:success',{attrs:{lid:'private-lid',t:'123'}});
    expect(clear).toHaveBeenCalledWith(initial);expect(deadlines()).toHaveLength(2);
    f.socket.options.logger.info({count:812,secret:'private-ratchet-key',node:{private:'sensitive-auth'}},'uploading pre-keys');
    f.socket.options.logger.debug({requestedCount:812,secret:'private-ratchet-key'},'generating pre-keys with requested count');
    expect(deadlines()).toHaveLength(4);
    f.socket.ws.emit('frame',{private:'keepalive'});expect(deadlines()).toHaveLength(4);
    expect(JSON.stringify(logs.mock.calls)).toContain('PERSISTING_KEYS');expect(JSON.stringify(logs.mock.calls)).toContain('812');
    expect(JSON.stringify(logs.mock.calls)).not.toMatch(/private-ratchet-key|sensitive-auth|private-lid/);
    expect(await f.provider.getConnectionStatus()).toBe('DISCONNECTED');
    expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'CONNECTING'});
    f.socket.ev.emit('connection.update',{connection:'open'});
    await vi.waitFor(async()=>expect(await f.provider.getConnectionStatus()).toBe('CONNECTED'));
  });
  it('restarts a stalled login with its saved identity and ignores the retired socket',async()=>{
    const timers=vi.spyOn(globalThis,'setTimeout');const f=await fixture();
    const deadline=timers.mock.calls.find(call=>call[1]===60000);
    expect(deadline).toBeDefined();(deadline![0] as ()=>void)();
    f.socket.ev.emit('connection.update',{qr:'stale-qr',connection:'open'});
    expect(f.socket.end).toHaveBeenCalledOnce();
    await vi.waitFor(()=>expect(mocks.make).toHaveBeenCalledTimes(2),{timeout:3000});
    const restored=mocks.instances[1];
    expect(restored.options.auth.creds.noiseKey).toEqual(f.socket.options.auth.creds.noiseKey);
    restored.ev.emit('creds.update',{registered:true});restored.ev.emit('connection.update',{connection:'open'});
    await vi.waitFor(async()=>expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'CONNECTED',qrCode:null}));
  });
  it('does not overwrite a pending logout when WhatsApp finishes connecting',async()=>{
    const f=await fixture();await db.sender.update({where:{id:f.sender.id},data:{status:'DISCONNECTING'}});
    f.socket.ev.emit('connection.update',{connection:'open'});
    await f.provider.connect();
    expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'DISCONNECTING'});
    expect(await f.provider.getConnectionStatus()).toBe('DISCONNECTED');
  });
  it('stores contact updates without including groups or the linked account itself',async()=>{
    const f=await linked();
    f.socket.ev.emit('contacts.upsert',[{id:'919876543211@s.whatsapp.net',name:'First'},{id:'123@g.us',name:'Group'},{id:f.socket.user.id,name:'Self'},{id:'123@lid',name:'Second'}]);
    await vi.waitFor(async()=>expect((await f.provider.refreshContacts()).map(c=>c.phone).sort()).toEqual(['+919876543211','+919876543212']));
  });
  it('replays a legacy group-heavy cache on connection and saves actual SDK contact actions',async()=>{
    const {processContactAction}=await import('baileys/lib/Utils/sync-action-utils.js');
    const sender=await db.sender.create({data:{organizationId:'legacy',name:'Previously linked account',provider:'WEB'}});
    const auth=await socketAuthState(sender.id);auth.state.creds.me={id:'919876543210:1@s.whatsapp.net',name:'Synthetic account'};await auth.saveCreds();auth.dispose();
    const group='120363000001@g.us';
    await db.setting.create({data:{key:`whatsapp-contacts:${sender.id}`,value:{contacts:[{phone:group,name:'Sales group',kind:'group'},{phone:'+919876543211',name:'Existing person'}],nameSyncVersion:2}}});
    const make=mocks.make.getMockImplementation()!;
    mocks.make.mockImplementationOnce((options:any)=>{
      const socket=make(options);socket.groupFetchAllParticipating.mockResolvedValue({[group]:{id:group,subject:'Sales group'}});
      socket.resyncAppState.mockImplementation(async()=>{
        for(const result of processContactAction({fullName:'Saved office contact',lidJid:'456@lid'},'919876543212@s.whatsapp.net'))socket.ev.emit(result.event,result.data);
      });return socket;
    });
    const provider=new SocketWhatsAppProvider(sender);await provider.connect();const socket=mocks.instances.at(-1);socket.ev.emit('connection.update',{connection:'open'});
    await vi.waitFor(async()=>expect((await db.setting.findUniqueOrThrow({where:{key:`whatsapp-contacts:${sender.id}`}})).value).toMatchObject({nameSyncVersion:3,syncStatus:'READY',contacts:expect.arrayContaining([{phone:group,name:'Sales group',kind:'group'},{phone:'+919876543212',name:'Saved office contact',nameSource:'saved'}])}));
    expect(socket.authState.keys.set).toHaveBeenCalledWith({'app-state-sync-version':{critical_unblock_low:null}});
    expect(socket.sendMessage).not.toHaveBeenCalled();expect(socket.logout).not.toHaveBeenCalled();
  });
  it('requests missing contact-sync keys privately from its phone and resumes without losing groups',async()=>{
    const {proto}=await import('baileys');const {processContactAction}=await import('baileys/lib/Utils/sync-action-utils.js');
    const f=await linked(),group='120363000001@g.us',keyId=Buffer.from('synthetic-contact-key').toString('base64');
    f.socket.groupFetchAllParticipating.mockResolvedValue({[group]:{id:group,subject:'Sales group'}});
    f.socket.authState.keys.get.mockResolvedValue({});
    f.socket.resyncAppState.mockImplementation(async()=>{
      await f.socket.options.auth.keys.get('app-state-sync-key',[keyId]);
      f.socket.options.logger.warn({name:'critical_unblock_low',error:'private-key-error'},'critical_unblock_low blocked on missing key from v0, parking after 3 attempts');
    });
    await expect(f.provider.refreshContacts()).rejects.toMatchObject({code:'CONTACTS_SYNC_PENDING'});
    expect(f.socket.relayMessage).toHaveBeenCalledWith('919876543210@s.whatsapp.net',{protocolMessage:{type:proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST,appStateSyncKeyRequest:{keyIds:[{keyId:Buffer.from('synthetic-contact-key')}]}}},expect.objectContaining({additionalAttributes:{category:'peer',push_priority:'high_force'}}));
    expect((await db.setting.findUniqueOrThrow({where:{key:`whatsapp-contacts:${f.sender.id}`}})).value).toMatchObject({nameSyncVersion:1,syncStatus:'WAITING_PHONE',error:expect.stringContaining('phone'),contacts:expect.arrayContaining([{phone:group,name:'Sales group',kind:'group'}])});
    await expect(f.provider.refreshContacts()).rejects.toMatchObject({code:'CONTACTS_SYNC_PENDING'});expect(f.socket.relayMessage).toHaveBeenCalledOnce();
    await f.socket.options.auth.keys.set({'app-state-sync-key':{[keyId]:{keyData:Buffer.alloc(32,1)}}});
    f.socket.authState.keys.get.mockResolvedValue({critical_unblock_low:{version:2}});
    f.socket.resyncAppState.mockImplementation(async()=>{
      await f.socket.options.auth.keys.get('app-state-sync-key',[keyId]);
      for(const result of processContactAction({fullName:'Recovered saved contact'},'919876543211@s.whatsapp.net'))f.socket.ev.emit(result.event,result.data);
    });
    f.socket.ev.emit('creds.update',{myAppStateKeyId:keyId});
    await vi.waitFor(async()=>expect((await db.setting.findUniqueOrThrow({where:{key:`whatsapp-contacts:${f.sender.id}`}})).value).toMatchObject({nameSyncVersion:3,syncStatus:'READY',error:null,contacts:expect.arrayContaining([{phone:group,name:'Sales group',kind:'group'},{phone:'+919876543211',name:'Recovered saved contact',nameSource:'saved'}])}));
    expect(f.socket.sendMessage).not.toHaveBeenCalled();expect(f.socket.logout).not.toHaveBeenCalled();expect(await f.provider.getConnectionStatus()).toBe('CONNECTED');
  });
  it('retries a failed key request and never reports an unavailable address book as hydrated',async()=>{
    const f=await linked(),keyId=Buffer.from('retry-key').toString('base64');
    f.socket.authState.keys.get.mockResolvedValue({});
    f.socket.resyncAppState.mockImplementation(async()=>{await f.socket.options.auth.keys.get('app-state-sync-key',[keyId]);});
    f.socket.relayMessage.mockRejectedValueOnce(new Error('Peer unavailable'));
    await expect(f.provider.refreshContacts()).rejects.toMatchObject({code:'CONTACTS_SYNC_PENDING'});
    expect((await db.setting.findUniqueOrThrow({where:{key:`whatsapp-contacts:${f.sender.id}`}})).value).toMatchObject({nameSyncVersion:1,syncStatus:'WAITING_PHONE',error:expect.stringContaining('could not request')});
    await expect(f.provider.refreshContacts()).rejects.toMatchObject({code:'CONTACTS_SYNC_PENDING'});expect(f.socket.relayMessage).toHaveBeenCalledTimes(2);
  });
  it('uses history-provided LID mappings to expose saved contacts alongside groups',async()=>{
    const f=await linked();f.socket.signalRepository.lidMapping.getPNForLID.mockResolvedValue(undefined);
    f.socket.ev.emit('messaging-history.set',{contacts:[{id:'777@lid',name:'History contact'}],messages:[],chats:[],lidPnMappings:[{lid:'777@lid',pn:'919876543211@s.whatsapp.net'}]});
    await vi.waitFor(async()=>expect((await db.setting.findUniqueOrThrow({where:{key:`whatsapp-contacts:${f.sender.id}`}})).value).toMatchObject({contacts:expect.arrayContaining([{phone:'+919876543211',name:'History contact',nameSource:'saved'}])}));
  });
  it('ignores a retired socket reporting a blocked sync during the new contact refresh',async()=>{
    const f=await linked();
    f.socket.ev.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:515}}}});
    await vi.waitFor(()=>expect(mocks.make).toHaveBeenCalledTimes(2),{timeout:3000});
    const fresh=mocks.instances[1];fresh.resyncAppState.mockImplementation(async()=>{
      f.socket.options.logger.warn({name:'critical_unblock_low'},'critical_unblock_low blocked on missing key from v0, parking after 3 attempts');
    });
    fresh.ev.emit('connection.update',{connection:'open'});
    await vi.waitFor(async()=>expect(await f.provider.getConnectionStatus()).toBe('CONNECTED'));
    await expect(f.provider.refreshContacts()).resolves.toEqual([]);
    expect((await db.setting.findUniqueOrThrow({where:{key:`whatsapp-contacts:${f.sender.id}`}})).value).toMatchObject({syncStatus:'READY',nameSyncVersion:3,error:null});
  });
  it('loads group names alongside contacts and removes groups after leaving or refreshing membership',async()=>{
    const f=await linked();const id='120363000001@g.us',oldId='919876543210-1234567890@g.us';
    f.socket.groupFetchAllParticipating.mockResolvedValue({[id]:{id,subject:'Sales team'},[oldId]:{id:oldId,subject:'Older group'}});
    expect(await f.provider.refreshContacts()).toEqual(expect.arrayContaining([{phone:id,name:'Sales team',kind:'group'},{phone:oldId,name:'Older group',kind:'group'}]));
    f.socket.ev.emit('groups.update',[{id,subject:'Sales managers'}]);
    await vi.waitFor(async()=>expect((await db.setting.findUniqueOrThrow({where:{key:`whatsapp-contacts:${f.sender.id}`}})).value).toMatchObject({contacts:expect.arrayContaining([{phone:id,name:'Sales managers',kind:'group'}])}));
    f.socket.ev.emit('group-participants.update',{id,action:'remove',participants:[{id:f.socket.user.id}]});
    await vi.waitFor(async()=>expect((await db.setting.findUniqueOrThrow({where:{key:`whatsapp-contacts:${f.sender.id}`}})).value).toMatchObject({contacts:[{phone:oldId,name:'Older group',kind:'group'}]}));
    f.socket.groupFetchAllParticipating.mockResolvedValue({});expect(await f.provider.refreshContacts()).toEqual([]);
  });
  it('checks group membership and admin restrictions without looking up a phone number',async()=>{
    const f=await linked(),id='120363000001@g.us';
    await expect(f.provider.sendMessage({to:id,body:'Group lead',parameters:[]})).resolves.toMatchObject({status:'SUBMITTED'});
    expect(f.socket.sendMessage).toHaveBeenCalledWith(id,{text:'Group lead',linkPreview:null},expect.anything());expect(f.socket.onWhatsApp).not.toHaveBeenCalled();
    f.socket.groupMetadata.mockResolvedValueOnce({id:'120363000002@g.us',participants:[]});
    await expect(f.provider.sendMessage({to:'120363000002@g.us',body:'Lead',parameters:[]})).rejects.toThrow('no longer a member');
    f.socket.groupMetadata.mockResolvedValueOnce({id:'120363000003@g.us',announce:true,participants:[{id:f.socket.user.id}]});
    await expect(f.provider.sendMessage({to:'120363000003@g.us',body:'Lead',parameters:[]})).rejects.toThrow('Only group admins');expect(f.socket.sendMessage).toHaveBeenCalledOnce();
  });
  it('sends group leads and both group notifications and reconciles the exact group after an uncertain send',async()=>{
    const f=await linked(),data=await source(f.sender.id,true),notificationPhone='120363000003@g.us',executiveNotificationPhone='120363000004@g.us';
    await db.distributionRule.update({where:{sheetId:data.sheet.id},data:{notificationPhone,executiveNotificationPhone}});
    const [first,second]=data.messages;
    await dispatchMessage(first.id);await writebackLead(first.leadId,{read:vi.fn(),write:vi.fn(async()=>{})});await dispatchLeadSentNotification(first.id);
    expect(f.socket.sendMessage.mock.calls.map((call:any[])=>call[0])).toEqual([first.recipient,executiveNotificationPhone,notificationPhone]);
    expect(await db.message.findUniqueOrThrow({where:{id:first.id}})).toMatchObject({status:'SUBMITTED',executiveNotificationStatus:'SUBMITTED',notificationStatus:'SUBMITTED'});
    f.socket.sendMessage.mockRejectedValueOnce(new Error('connection interrupted'));await dispatchMessage(second.id);
    const failed=await db.message.findUniqueOrThrow({where:{id:second.id}});expect(failed.uncertain).toBe(true);
    f.socket.ev.emit('messages.upsert',{messages:[{key:{id:failed.providerMessageId!.split(':').at(-1),fromMe:true,remoteJid:second.recipient},message:{conversation:decrypt(second.encryptedBody)}}]});
    await vi.waitFor(async()=>expect(await db.message.findUniqueOrThrow({where:{id:second.id}})).toMatchObject({status:'SUBMITTED',uncertain:false}));expect(f.socket.onWhatsApp).not.toHaveBeenCalled();
  });
  it('keeps a group send retryable if WhatsApp disconnects while checking membership',async()=>{
    const f=await linked();
    f.socket.groupMetadata.mockImplementationOnce(async()=>{
      f.socket.ev.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:515}}}});throw new Error('Connection closed');
    });
    await expect(f.provider.sendMessage({to:'120363000001@g.us',body:'Lead',parameters:[]})).rejects.toMatchObject({code:'DISCONNECTED'});expect(f.socket.sendMessage).not.toHaveBeenCalled();
  });
  it('recovers saved phone names on refresh and keeps them through profile updates and restarts',async()=>{
    const f=await linked();const phone='+919876543211';
    f.socket.ev.emit('contacts.upsert',[{id:phone.slice(1)+'@s.whatsapp.net',notify:'Profile nickname'}]);
    f.socket.resyncAppState.mockImplementation(async()=>{f.socket.ev.emit('contacts.upsert',[{id:phone.slice(1)+'@s.whatsapp.net',name:'Aman Office'}]);});
    expect(await f.provider.refreshContacts()).toContainEqual({phone,name:'Aman Office',nameSource:'saved'});
    expect(f.socket.authState.keys.set).toHaveBeenCalledWith({'app-state-sync-version':{'critical_unblock_low':null}});
    f.socket.ev.emit('contacts.update',[{id:phone.slice(1)+'@s.whatsapp.net',notify:'New profile nickname'}]);
    expect(await f.provider.refreshContacts()).toContainEqual({phone,name:'Aman Office',nameSource:'saved'});
    expect(f.socket.authState.keys.set).toHaveBeenCalledOnce();
    await closeSocketWhatsApp();await f.provider.connect();const restored=mocks.instances.at(-1);
    restored.ev.emit('connection.update',{connection:'open'});await vi.waitFor(async()=>expect(await f.provider.getConnectionStatus()).toBe('CONNECTED'));
    restored.ev.emit('contacts.update',[{id:phone.slice(1)+'@s.whatsapp.net',notify:'Another nickname'}]);
    expect(await f.provider.refreshContacts()).toContainEqual({phone,name:'Aman Office',nameSource:'saved'});expect(restored.authState.keys.set).not.toHaveBeenCalled();
  });
  it('retains an unresolved saved name until its phone mapping arrives, including across a restart',async()=>{
    const f=await linked();f.socket.signalRepository.lidMapping.getPNForLID.mockResolvedValue(undefined);
    f.socket.ev.emit('contacts.upsert',[{id:'123@lid',name:'Saved on phone'}]);
    await vi.waitFor(async()=>expect((await db.setting.findUniqueOrThrow({where:{key:`whatsapp-contacts:${f.sender.id}`}})).value).toMatchObject({pendingContacts:[{id:'123@lid',name:'Saved on phone'}]}));
    await closeSocketWhatsApp();await f.provider.connect();const restored=mocks.instances.at(-1);restored.signalRepository.lidMapping.getPNForLID.mockResolvedValue(undefined);
    restored.ev.emit('connection.update',{connection:'open'});await vi.waitFor(async()=>expect(await f.provider.getConnectionStatus()).toBe('CONNECTED'));
    restored.ev.emit('contacts.update',[{id:'123@lid',notify:'Different nickname'}]);
    restored.ev.emit('lid-mapping.update',{lid:'123@lid',pn:'919876543212@s.whatsapp.net'});
    expect(await f.provider.refreshContacts()).toContainEqual({phone:'+919876543212',name:'Saved on phone',nameSource:'saved'});
  });
  it('keeps cached contacts if the phone contact refresh fails',async()=>{
    const f=await linked();f.socket.ev.emit('contacts.upsert',[{id:'919876543211@s.whatsapp.net',name:'Saved contact'}]);
    f.socket.resyncAppState.mockRejectedValue(new Error('Temporary sync failure'));
    await expect(f.provider.refreshContacts()).rejects.toThrow('Temporary sync failure');
    expect((await db.setting.findUniqueOrThrow({where:{key:`whatsapp-contacts:${f.sender.id}`}})).value).toMatchObject({contacts:[{name:'Saved contact',nameSource:'saved'}]});
  });
  it('restores authentication after a worker restart without logging out the linked device',async()=>{
    const f=await linked();await closeSocketWhatsApp();
    expect(f.socket.logout).not.toHaveBeenCalled();
    await f.provider.connect();expect(mocks.instances[1].options.auth.creds.registered).toBe(true);
    expect(mocks.instances[1].options.auth.creds.noiseKey).toEqual(f.socket.options.auth.creds.noiseKey);
  });
  it('preserves queued authentication on shutdown and fences late writes from the stopped socket',async()=>{
    const f=await linked();
    const queued=f.socket.options.auth.keys.set({session:{saved:Buffer.from('saved-session')}});
    await closeSocketWhatsApp();await queued;
    await f.socket.options.auth.keys.set({session:{late:Buffer.from('late-session')}});
    const restored=await socketAuthState(f.sender.id);
    expect(await restored.state.keys.get('session',['saved','late'])).toEqual({saved:Buffer.from('saved-session')});
  });
  it('waits for a remotely logged-out identity to clear before linking a new session',async()=>{
    const f=await linked();const remove=db.setting.deleteMany.bind(db.setting);
    let release!:()=>void;const blocked=new Promise<void>(resolve=>{release=resolve;});let clearing=false;
    vi.spyOn(db.setting,'deleteMany').mockImplementation((input:any)=>{
      if(input.where?.OR?.some((where:any)=>where.key?.startsWith===`whatsapp-socket-auth:${f.sender.id}:`)){clearing=true;return blocked.then(()=>remove(input)) as ReturnType<typeof db.setting.deleteMany>;}
      return remove(input);
    });
    f.socket.ev.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:401}}}});
    await vi.waitFor(()=>expect(clearing).toBe(true));
    const connecting=f.provider.connect();
    try{expect(mocks.make).toHaveBeenCalledOnce();}finally{release();await connecting;}
    expect(mocks.make).toHaveBeenCalledTimes(2);
    expect(mocks.instances[1].options.auth.creds.registered).toBe(false);
    expect(mocks.instances[1].options.auth.creds.noiseKey).not.toEqual(f.socket.options.auth.creds.noiseKey);
    expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'CONNECTING'});
  });
  it('finishes explicit logout requested during remote logout cleanup',async()=>{
    const f=await linked();const remove=db.setting.deleteMany.bind(db.setting);
    let release!:()=>void;const blocked=new Promise<void>(resolve=>{release=resolve;});let clearing=false;
    vi.spyOn(db.setting,'deleteMany').mockImplementation((input:any)=>{
      if(input.where?.OR?.some((where:any)=>where.key?.startsWith===`whatsapp-socket-auth:${f.sender.id}:`)){clearing=true;return blocked.then(()=>remove(input)) as ReturnType<typeof db.setting.deleteMany>;}
      return remove(input);
    });
    f.socket.ev.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:401}}}});
    await vi.waitFor(()=>expect(clearing).toBe(true));
    await db.sender.update({where:{id:f.sender.id},data:{status:'DISCONNECTING'}});
    const disconnect=f.provider.disconnect();
    release();await disconnect;
    expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'DISCONNECTED',qrCode:null,lastError:null});
    expect(await db.setting.count({where:{key:{startsWith:`whatsapp-socket-auth:${f.sender.id}:`}}})).toBe(0);
  });
  it('reconnects after pairing requires a restart, and ignores events from the old socket',async()=>{
    const f=await linked();f.socket.ev.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:515}}}});
    await vi.waitFor(()=>expect(mocks.make).toHaveBeenCalledTimes(2));
    f.socket.ev.emit('connection.update',{qr:'stale-qr'});
    mocks.instances[1].ev.emit('connection.update',{connection:'open'});
    await vi.waitFor(async()=>expect((await db.sender.findUniqueOrThrow({where:{id:f.sender.id}}))).toMatchObject({status:'CONNECTED',qrCode:null}));
  });
  it('ignores a late open from a closed transport before the retry starts',async()=>{
    const f=await fixture();
    f.socket.ev.emit('creds.update',{me:{id:f.socket.user.id,name:'Synthetic linked account'}});
    const updates=vi.spyOn(db.sender,'updateMany');
    f.socket.ev.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:515}}}});
    f.socket.ev.emit('connection.update',{connection:'open'});
    await vi.waitFor(()=>expect(updates).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({status:'CONNECTING'})})));
    expect(mocks.make).toHaveBeenCalledOnce();
    expect(await f.provider.getConnectionStatus()).toBe('DISCONNECTED');
    expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'CONNECTING',lastConnectedAt:null});
    expect(updates.mock.calls.some(call=>(call[0] as any)?.data?.status==='CONNECTED')).toBe(false);
  });
  it('removes only the selected connection on explicit logout',async()=>{
    const f=await linked();const other=await socketAuthState('another-account');await other.saveCreds();
    await f.provider.disconnect();expect(f.socket.logout).toHaveBeenCalledOnce();
    expect(await db.setting.count({where:{key:{startsWith:`whatsapp-socket-auth:${f.sender.id}:`}}})).toBe(0);
    expect(await db.setting.count({where:{key:{startsWith:'whatsapp-socket-auth:another-account:'}}})).toBe(1);
  });
  it('erases the selected account phone, login, contacts and memory while preserving another account',async()=>{
    const f=await linked(),other=await linked();
    f.socket.ev.emit('contacts.upsert',[{id:'919876543211@s.whatsapp.net',name:'Private contact'}]);
    f.socket.ev.emit('groups.upsert',[{id:'120363000001@g.us',subject:'Private group'}]);
    other.socket.ev.emit('contacts.upsert',[{id:'919876543212@s.whatsapp.net',name:'Other contact'}]);
    await vi.waitFor(async()=>expect((await db.setting.findUniqueOrThrow({where:{key:`whatsapp-contacts:${f.sender.id}`}})).value).toMatchObject({contacts:expect.arrayContaining([{phone:'120363000001@g.us',name:'Private group',kind:'group'}])}));
    await vi.waitFor(async()=>expect((await db.setting.findUniqueOrThrow({where:{key:`whatsapp-contacts:${other.sender.id}`}})).value).toMatchObject({contacts:expect.arrayContaining([expect.objectContaining({name:'Other contact'})])}));
    const before=await db.sender.findUniqueOrThrow({where:{id:other.sender.id}});
    const sent=await f.provider.sendMessage({to:'+919876543211',body:'Temporary private message',parameters:[]});
    const messageId=sent.id.slice(`socket:${f.sender.id}:`.length);
    expect(await f.socket.options.getMessage({id:messageId})).toEqual({conversation:'Temporary private message'});
    await f.provider.disconnect();
    expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'DISCONNECTED',phone:null,lastConnectedAt:null,qrCode:null,lastError:null,encryptedCredentials:null});
    expect(await db.setting.count({where:{OR:[{key:{startsWith:`whatsapp-socket-auth:${f.sender.id}:`}},{key:`whatsapp-contacts:${f.sender.id}`}]}})).toBe(0);
    expect(await f.socket.options.getMessage({id:messageId})).toBeUndefined();
    expect(await db.sender.findUniqueOrThrow({where:{id:other.sender.id}})).toEqual(before);
    expect(await db.setting.count({where:{key:{startsWith:`whatsapp-socket-auth:${other.sender.id}:`}}})).toBeGreaterThan(0);
    expect(await db.setting.findUnique({where:{key:`whatsapp-contacts:${other.sender.id}`}})).not.toBeNull();
  });
  it('removes a contact-cache write already in flight before logout finishes',async()=>{
    const f=await linked();await f.provider.refreshContacts();
    const upsert=db.setting.upsert.bind(db.setting);let release!:()=>void;
    const blocked=new Promise<void>(resolve=>{release=resolve;});let writing=false;
    vi.spyOn(db.setting,'upsert').mockImplementation((input:any)=>{
      if(input.where.key===`whatsapp-contacts:${f.sender.id}`){writing=true;return blocked.then(()=>upsert(input)) as ReturnType<typeof db.setting.upsert>;}
      return upsert(input);
    });
    f.socket.ev.emit('contacts.upsert',[{id:'919876543211@s.whatsapp.net',name:'Pending write'}]);
    await vi.waitFor(()=>expect(writing).toBe(true));
    const deletion=vi.spyOn(db.setting,'deleteMany');
    const disconnect=f.provider.disconnect();
    await f.socket.options.auth.keys.set({});
    expect(deletion).not.toHaveBeenCalled();
    release();await disconnect;
    expect(await db.setting.findUnique({where:{key:`whatsapp-contacts:${f.sender.id}`}})).toBeNull();
    f.socket.ev.emit('contacts.upsert',[{id:'919876543212@s.whatsapp.net',name:'Late old contact'}]);
    await f.socket.options.auth.keys.set({session:{late:Buffer.from('old-key')}});
    expect(await db.setting.count({where:{OR:[{key:{startsWith:`whatsapp-socket-auth:${f.sender.id}:`}},{key:`whatsapp-contacts:${f.sender.id}`}]}})).toBe(0);
    await f.provider.connect();const fresh=mocks.instances.at(-1);
    expect(fresh.options.auth.creds.registered).toBe(false);
    fresh.ev.emit('connection.update',{qr:'new-private-qr'});
    await vi.waitFor(async()=>expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'WAITING_QR',phone:null,qrCode:expect.stringMatching(/^data:image\/png;base64,/)}));
  });
  it('shows a fresh QR without waiting for an older contact-cache read',async()=>{
    const f=await linked();await closeSocketWhatsApp();
    const find=db.setting.findUnique.bind(db.setting);let release!:(value:null)=>void;
    const blocked=new Promise<null>(resolve=>{release=resolve;});let reading=false;
    vi.spyOn(db.setting,'findUnique').mockImplementation((input:any)=>{
      if(input.where.key===`whatsapp-contacts:${f.sender.id}`){reading=true;return blocked as ReturnType<typeof db.setting.findUnique>;}
      return find(input);
    });
    try{
      await f.provider.connect();await vi.waitFor(()=>expect(reading).toBe(true));
      await f.provider.disconnect();
      await f.provider.connect();const fresh=mocks.instances.at(-1);
      expect(fresh.options.auth.creds.registered).toBe(false);
      fresh.ev.emit('connection.update',{qr:'fresh-qr-while-old-cache-is-blocked'});
      await vi.waitFor(async()=>expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'WAITING_QR',phone:null,qrCode:expect.stringMatching(/^data:image\/png;base64,/)}));
    }finally{release(null);}
  });
  it('does not restore a stale connected sender snapshot after logout has completed',async()=>{
    const f=await linked();const snapshot=await db.sender.findUniqueOrThrow({where:{id:f.sender.id}});
    await f.provider.disconnect();
    await new SocketWhatsAppProvider(snapshot).connect({interactive:false});
    expect(mocks.make).toHaveBeenCalledOnce();
    expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'DISCONNECTED'});
    expect(await db.setting.count({where:{key:{startsWith:`whatsapp-socket-auth:${f.sender.id}:`}}})).toBe(0);
    await f.provider.connect();expect(mocks.make).toHaveBeenCalledTimes(2);
  });
  it('logs out while the unlink request and contact synchronization are stalled',async()=>{
    const f=await linked();let finishContact!:(phone:string)=>void,finishLogout!:()=>void;
    f.socket.signalRepository.lidMapping.getPNForLID.mockImplementation(()=>new Promise<string>(resolve=>{finishContact=resolve;}));
    f.socket.logout.mockImplementation(()=>new Promise<void>(resolve=>{finishLogout=resolve;}));
    f.socket.ev.emit('contacts.upsert',[{id:'123@lid',name:'Blocked contact'}]);
    await vi.waitFor(()=>expect(f.socket.signalRepository.lidMapping.getPNForLID).toHaveBeenCalled());
    try{
      const disconnect=f.provider.disconnect();
      await vi.waitFor(async()=>expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'DISCONNECTED'}));
      await disconnect;expect(f.socket.end).toHaveBeenCalledOnce();
      await f.socket.options.auth.keys.set({session:{late:Buffer.from('late-write')}});
      expect(await db.setting.count({where:{key:{startsWith:`whatsapp-socket-auth:${f.sender.id}:`}}})).toBe(0);
      await f.provider.connect();expect(mocks.instances[1].options.auth.creds.registered).toBe(false);
    }finally{finishContact('919876543212@s.whatsapp.net');finishLogout();}
  });
  it('cancels an opening session before its saved authentication has loaded',async()=>{
    const sender=await db.sender.create({data:{organizationId:'legacy',name:'Opening account',provider:'WEB'}});
    const provider=new SocketWhatsAppProvider(sender);
    const find=db.setting.findUnique.bind(db.setting);let resume!:(value:null)=>void;
    const pending=new Promise<null>(resolve=>{resume=resolve;});let reading=false;
    vi.spyOn(db.setting,'findUnique').mockImplementation((input:any)=>{
      if(input.where.key===`whatsapp-socket-auth:${sender.id}:creds`){reading=true;return pending as any;}
      return find(input);
    });
    const opening=provider.connect();
    await vi.waitFor(()=>expect(reading).toBe(true));
    try{
      await provider.disconnect();
      expect(await db.sender.findUniqueOrThrow({where:{id:sender.id}})).toMatchObject({status:'DISCONNECTED'});
    }finally{resume(null);await opening;}
    expect(mocks.make).not.toHaveBeenCalled();
    expect(await db.setting.count({where:{key:{startsWith:`whatsapp-socket-auth:${sender.id}:`}}})).toBe(0);
  });
  it('imports public sheet leads, rotates recipients, and submits each lead once through the new connection',async()=>{
    const f=await linked();const data=await source(f.sender.id);
    for(const message of data.messages)await dispatchMessage(message.id);
    expect(f.socket.sendMessage).toHaveBeenCalledTimes(2);
    expect(new Set(f.socket.sendMessage.mock.calls.map((call:any[])=>call[0]))).toEqual(new Set(data.employees.map(e=>e.phone.slice(1)+'@s.whatsapp.net')));
    expect(await db.message.count({where:{senderId:f.sender.id,status:'SUBMITTED'}})).toBe(2);
    await synchronizeSheet(data.sheet.id);
    for(const message of data.messages)await dispatchMessage(message.id);
    expect(await db.lead.count({where:{sheetId:data.sheet.id}})).toBe(2);expect(f.socket.sendMessage).toHaveBeenCalledTimes(2);
  });
  it('sends executive then administrator notifications with separate receipts after sheet writeback',async()=>{
    const f=await linked();const data=await source(f.sender.id);const notificationPhone='+919876543218',executiveNotificationPhone='+919876543217';
    await db.distributionRule.update({where:{sheetId:data.sheet.id},data:{notificationPhone,executiveNotificationPhone}});
    for(const pending of data.messages){
      await dispatchMessage(pending.id);
      const sent=await db.message.findUniqueOrThrow({where:{id:pending.id}});
      expect(sent.status).toBe('SUBMITTED');
      await writebackLead(sent.leadId,{read:vi.fn(),write:vi.fn(async()=>{})});
      await dispatchLeadSentNotification(sent.id);
      const notified=await db.message.findUniqueOrThrow({where:{id:sent.id}});
      expect(notified).toMatchObject({status:'SUBMITTED',providerMessageId:sent.providerMessageId,notificationStatus:'SUBMITTED',notificationPhone,executiveNotificationPhone,executiveNotificationStatus:'SUBMITTED'});
      expect(notified.notificationProviderMessageId).toBeTruthy();
      expect(notified.notificationProviderMessageId).not.toBe(sent.providerMessageId);
      expect(notified.executiveNotificationProviderMessageId).toBeTruthy();
      expect(new Set([sent.providerMessageId,notified.notificationProviderMessageId,notified.executiveNotificationProviderMessageId]).size).toBe(3);
    }
    const executiveNotifications=f.socket.sendMessage.mock.calls.filter((call:any[])=>call[0]===executiveNotificationPhone.slice(1)+'@s.whatsapp.net');
    expect(executiveNotifications.map((call:any[])=>call[1].text)).toEqual(['New lead (Lead one) shared to (Employee 1).','New lead (Lead two) shared to (Employee 2).']);
    const notifications=f.socket.sendMessage.mock.calls.filter((call:any[])=>call[0]===notificationPhone.slice(1)+'@s.whatsapp.net');
    expect(notifications.map((call:any[])=>call[1].text)).toEqual(['New lead (Lead one, +919800000001) shared to (Employee 1) and executive also updated.','New lead (Lead two, +919800000002) shared to (Employee 2) and executive also updated.']);
    expect(f.socket.sendMessage).toHaveBeenCalledTimes(6);
    for(const pending of data.messages)await dispatchLeadSentNotification(pending.id);
    expect(f.socket.sendMessage).toHaveBeenCalledTimes(6);
    expect(await db.message.count({where:{status:'SUBMITTED'}})).toBe(2);
  });
  it('holds uncertain sends and reconciles only an exact reserved message ID, recipient and body',async()=>{
    const f=await linked();const data=await source(f.sender.id);const message=data.messages[0];
    f.socket.sendMessage.mockRejectedValueOnce(new Error('connection interrupted'));
    await dispatchMessage(message.id);await dispatchMessage(message.id);
    const failed=await db.message.findUniqueOrThrow({where:{id:message.id}});
    expect(failed).toMatchObject({status:'FAILED',uncertain:true});expect(failed.providerMessageId).toMatch(/^socket:/);
    expect(f.socket.sendMessage).toHaveBeenCalledOnce();
    const key={id:failed.providerMessageId!.split(':').at(-1),fromMe:true,remoteJid:message.recipient.slice(1)+'@s.whatsapp.net'};
    f.socket.ev.emit('messages.upsert',{messages:[{key,message:{conversation:'Different body'}}]});
    await new Promise(resolve=>setTimeout(resolve,30));expect((await db.message.findUniqueOrThrow({where:{id:message.id}})).uncertain).toBe(true);
    f.socket.ev.emit('messages.upsert',{messages:[{key,message:{conversation:decrypt(message.encryptedBody)}}]});
    await vi.waitFor(async()=>expect((await db.message.findUniqueOrThrow({where:{id:message.id}}))).toMatchObject({status:'SUBMITTED',uncertain:false}));
    expect(f.socket.sendMessage).toHaveBeenCalledOnce();
  });
  it('rejects an unregistered recipient before submission and preserves uncertain network outcomes',async()=>{
    const f=await linked();f.socket.onWhatsApp.mockResolvedValueOnce([]);
    await expect(f.provider.sendMessage({to:'+919876543211',body:'Lead',parameters:[]})).rejects.toThrow('not registered');
    expect(f.socket.sendMessage).not.toHaveBeenCalled();
    f.socket.sendMessage.mockRejectedValueOnce(new Error('timeout'));
    await expect(f.provider.sendMessage({to:'+919876543211',body:'Lead',parameters:[]})).rejects.toBeInstanceOf(UncertainDelivery);
  });
  it('allows public-sheet delivery writes independently of socket WhatsApp login',async()=>{
    const f=await linked();const data=await source(f.sender.id);
    await new PublicSheetsProvider().write(data.sheet,'source',null,{sentStatus:'Sent',sharedTo:'Employee 1'});
    expect(mocks.write).toHaveBeenCalledWith(data.sheet,'source',{sentStatus:'Sent',sharedTo:'Employee 1'});
  });
});
