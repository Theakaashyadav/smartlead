import {EventEmitter} from 'node:events';
import {createCipheriv,createHash,createHmac,randomBytes} from 'node:crypto';
import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';

const transport=vi.hoisted(()=>({make:vi.fn(),instances:[] as any[]}));
vi.mock('baileys',async original=>({...await original<typeof import('baileys')>(),default:transport.make,fetchLatestWaWebVersion:vi.fn(async()=>({version:[2,3000,1056942037],isLatest:true}))}));

import {db} from '@/lib/db';
import {SocketWhatsAppProvider,closeSocketWhatsApp} from '@/lib/whatsapp-socket';
import {ensureWhatsAppFollowupStorage} from '@/lib/whatsapp-followup';
import {decrypt,encrypt} from '@/lib/security';
import {normalizeSocketIncomingMessage} from '@/lib/whatsapp-incoming';
import {proto} from 'baileys';
import * as polls from '@/lib/whatsapp-followup-polls';

beforeEach(async()=>{
  vi.stubEnv('WHATSAPP_LOGIN_MODE','socket');transport.instances.length=0;
  transport.make.mockReset().mockImplementation(options=>{
    const socket={options,ev:new EventEmitter(),user:{id:'919876543210:1@s.whatsapp.net'},end:vi.fn(),logout:vi.fn(async()=>{}),
      authState:{creds:options.auth.creds,keys:{set:vi.fn(async()=>{}),get:vi.fn(async()=>({}))}},resyncAppState:vi.fn(async()=>{}),
      signalRepository:{lidMapping:{getPNForLID:vi.fn(async()=> '919876543212@s.whatsapp.net')}},
      groupFetchAllParticipating:vi.fn(async()=>({})),onWhatsApp:vi.fn(async(number:string)=>[{exists:true,jid:`${number}@s.whatsapp.net`}]),
      sendMessage:vi.fn(async(_to:string,_body:unknown,opts:{messageId:string})=>({key:{id:opts.messageId}})),
    };transport.instances.push(socket);return socket;
  });
  await ensureWhatsAppFollowupStorage();
  await db.organization.upsert({where:{id:'legacy'},create:{id:'legacy',name:'Socket follow-up'},update:{}});
});
afterEach(async()=>{await closeSocketWhatsApp();vi.unstubAllEnvs();vi.restoreAllMocks();});
afterAll(()=>db.$disconnect());

async function fixture(){
  const sender=await db.sender.create({data:{organizationId:'legacy',name:'Questionnaire account',provider:'WEB'}});
  const provider=new SocketWhatsAppProvider(sender);await provider.connect();const socket=transport.instances[0];
  socket.ev.emit('connection.update',{connection:'open'});
  await vi.waitFor(async()=>expect(await provider.getConnectionStatus()).toBe('CONNECTED'));
  const rule=await db.whatsAppFollowupRule.create({data:{organizationId:'legacy',senderId:sender.id,name:'Ad questions',enabled:true,activatedAt:new Date(),config:{}}});
  const conversation=await db.whatsAppFollowupConversation.create({data:{id:crypto.randomUUID(),organizationId:'legacy',senderId:sender.id,ruleId:rule.id,phone:'+919876543211',name:'Customer',project:'Homes',config:{},answers:[],lastInboundAt:new Date()}});
  const body='Hello Customer, thank you for your inquiry.';
  const message=await db.whatsAppFollowupMessage.create({data:{id:crypto.randomUUID(),organizationId:'legacy',conversationId:conversation.id,senderId:sender.id,kind:'GREETING',recipient:conversation.phone,encryptedBody:encrypt(body),status:'PROCESSING',processingAt:new Date(),claimToken:'direct-test-claim'}});
  return {sender,provider,socket,rule,message,body,conversation,input:{to:conversation.phone,body,parameters:[],messageId:message.id,followupClaimToken:message.claimToken!,purpose:'WHATSAPP_FOLLOWUP' as const}};
}

async function pollFixture(){
  const f=await fixture(),options=['Under 50 lakh','50 lakh to 1 crore','Above 1 crore'],body='What is your budget?';
  await db.whatsAppFollowupMessage.update({where:{id:f.message.id},data:{kind:'QUESTION',questionIndex:0,encryptedBody:encrypt(body),encryptedPayload:encrypt(JSON.stringify({kind:'POLL',options}))}});
  return {...f,options,input:{...f.input,body,poll:{options}}};
}

function encryptedVote(stanzaId:string,secret:Uint8Array,selected:string[],voter='919876543211@s.whatsapp.net',creator='919876543210@s.whatsapp.net'){
  const sign=Buffer.concat([Buffer.from(stanzaId),Buffer.from(creator),Buffer.from(voter),Buffer.from('Poll Vote'),Buffer.from([1])]);
  const key0=createHmac('sha256',Buffer.alloc(32)).update(secret).digest(),key=createHmac('sha256',key0).update(sign).digest(),iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(Buffer.from(`${stanzaId}\0${voter}`));
  const plaintext=proto.Message.PollVoteMessage.encode({selectedOptions:selected.map(option=>createHash('sha256').update(option).digest())}).finish();
  return {encPayload:Buffer.concat([cipher.update(plaintext),cipher.final(),cipher.getAuthTag()]),encIv:iv};
}

describe('socket follow-up outbox submission',()=>{
  it('sends a real single-choice poll and saves encrypted original content before the network handoff',async()=>{
    const f=await pollFixture();
    f.socket.sendMessage.mockImplementation(async(_to:string,content:any,options:{messageId:string})=>{
      const row=await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:f.message.id}}),payload=JSON.parse(decrypt(row.encryptedPayload!));
      expect(row.providerMessageId).toBe(`socket:${f.sender.id}:${options.messageId}`);
      expect(row.encryptedPayload).not.toContain('pollCreationMessage');
      const restored=proto.Message.decode(Buffer.from(payload.socket.message,'base64'));
      expect(restored.pollCreationMessageV3).toMatchObject({name:f.input.body,selectableOptionsCount:1,options:f.options.map(optionName=>({optionName}))});
      expect(content).toEqual({poll:{name:f.input.body,values:f.options,selectableCount:1,toAnnouncementGroup:false,messageSecret:expect.any(Uint8Array)}});
      expect(Buffer.from(restored.messageContextInfo!.messageSecret!)).toEqual(Buffer.from(content.poll.messageSecret));
      expect(payload).toMatchObject({kind:'POLL',options:f.options,socket:{key:{id:options.messageId,fromMe:true},creatorJids:['919876543210@s.whatsapp.net']}});
      return {key:{id:options.messageId}};
    });
    await f.provider.sendMessage(f.input);expect(f.socket.sendMessage).toHaveBeenCalledOnce();
  });

  it('restores the exact poll after a socket restart and decrypts its live vote without upstream pollUpdates',async()=>{
    const f=await pollFixture(),result=await f.provider.sendMessage(f.input);
    const stanza=result.id.split(':').at(-1)!,row=await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:f.message.id}});
    const saved=JSON.parse(decrypt(row.encryptedPayload!)),original=proto.Message.decode(Buffer.from(saved.socket.message,'base64'));
    await closeSocketWhatsApp();transport.instances.length=0;
    const restarted=new SocketWhatsAppProvider(f.sender);await restarted.connect();const socket=transport.instances[0];
    const restored=await socket.options.getMessage({id:stanza,remoteJid:'919876543211@s.whatsapp.net'});
    expect(proto.Message.encode(restored).finish()).toEqual(proto.Message.encode(original).finish());expect(restored.conversation).toBeFalsy();
    const vote=encryptedVote(stanza,original.messageContextInfo!.messageSecret!,[f.options[1]]);
    const message={key:{id:'vote-after-restart',remoteJid:'919876543211@s.whatsapp.net',fromMe:false},messageTimestamp:Math.floor(Date.now()/1000),message:{pollUpdateMessage:{pollCreationMessageKey:{id:stanza,fromMe:true},vote,senderTimestampMs:Date.now()}}};
    expect(await normalizeSocketIncomingMessage(f.sender.id,message,{ownJids:['919876543210@s.whatsapp.net']})).toMatchObject({messageId:'vote-after-restart',body:f.options[1],from:f.input.to,choice:{messageId:result.id,option:f.options[1]}});
    expect(await socket.options.getMessage({id:stanza,remoteJid:'919876543212@s.whatsapp.net'})).toBeUndefined();
  });

  it('rejects own, group, unknown, cross-contact, deselected, tampered, and stale-question poll votes',async()=>{
    const f=await pollFixture(),result=await f.provider.sendMessage(f.input),stanza=result.id.split(':').at(-1)!;
    const payload=JSON.parse(decrypt((await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:f.message.id}})).encryptedPayload!));
    const secret=proto.Message.decode(Buffer.from(payload.socket.message,'base64')).messageContextInfo!.messageSecret!;
    const event=(values:string[]=[],changes:Record<string,unknown>={})=>({key:{id:crypto.randomUUID(),remoteJid:'919876543211@s.whatsapp.net',fromMe:false},messageTimestamp:Math.floor(Date.now()/1000),message:{pollUpdateMessage:{pollCreationMessageKey:{id:stanza,fromMe:true},vote:encryptedVote(stanza,secret,values),senderTimestampMs:Date.now()}},...changes});
    const opts={ownJids:['919876543210@s.whatsapp.net']};
    for(const invalid of [event(),event([f.options[0],f.options[1]]),event(['Unknown option']),event([f.options[0]],{key:{id:'own',remoteJid:'919876543211@s.whatsapp.net',fromMe:true}}),event([f.options[0]],{key:{id:'group',remoteJid:'123456@g.us'}}),event([f.options[0]],{key:{id:'cross-phone',remoteJid:'919876543212@s.whatsapp.net'}})])expect(await normalizeSocketIncomingMessage(f.sender.id,invalid,opts)).toBeNull();
    expect(await normalizeSocketIncomingMessage('another-account',event([f.options[0]]),opts)).toBeNull();
    expect(await normalizeSocketIncomingMessage(f.sender.id,event([f.options[0]]),{ownJids:['919876543299@s.whatsapp.net']})).toBeNull();
    const tampered=event([f.options[0]]);tampered.message.pollUpdateMessage.vote.encPayload[0]^=1;
    expect(await normalizeSocketIncomingMessage(f.sender.id,tampered,opts)).toBeNull();
    await db.whatsAppFollowupConversation.update({where:{id:f.conversation.id},data:{questionIndex:1}});
    expect(await normalizeSocketIncomingMessage(f.sender.id,event([f.options[0]]),opts)).toBeNull();
  });

  it('fences poll metadata to the original claim and never sends plain text after an ambiguous poll submission',async()=>{
    const f=await pollFixture();
    f.socket.onWhatsApp.mockImplementation(async(number:string)=>{await db.whatsAppFollowupMessage.update({where:{id:f.message.id},data:{claimToken:'replacement'}});return [{exists:true,jid:`${number}@s.whatsapp.net`}];});
    await expect(f.provider.sendMessage(f.input)).rejects.toMatchObject({code:'WORK_CANCELLED'});expect(f.socket.sendMessage).not.toHaveBeenCalled();
    await db.whatsAppFollowupMessage.update({where:{id:f.message.id},data:{claimToken:f.input.followupClaimToken}});
    f.socket.onWhatsApp.mockResolvedValue([{exists:true,jid:'919876543211@s.whatsapp.net'}]);f.socket.sendMessage.mockRejectedValueOnce(new Error('Connection lost after send'));
    await expect(f.provider.sendMessage(f.input)).rejects.toMatchObject({name:'Error',message:expect.stringContaining('uncertain')});
    expect(f.socket.sendMessage).toHaveBeenCalledOnce();expect(f.socket.sendMessage.mock.calls[0][1]).toHaveProperty('poll');
  });

  it('does not hand a poll to a retired socket even while the database still says connected',async()=>{
    const f=await pollFixture(),reserve=polls.reserveSocketFollowupPoll;
    vi.spyOn(polls,'reserveSocketFollowupPoll').mockImplementation(async(...args)=>{const result=await reserve(...args);await closeSocketWhatsApp();return result;});
    await expect(f.provider.sendMessage(f.input)).rejects.toMatchObject({code:'DISCONNECTED'});
    expect((await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).status).toBe('CONNECTED');
    expect(f.socket.sendMessage).not.toHaveBeenCalled();
  });

  it('reserves the actual WhatsApp stanza in the follow-up outbox and sends without touching sheet messages',async()=>{
    const f=await fixture();const legacy=vi.spyOn(db.message,'updateMany');
    const result=await f.provider.sendMessage(f.input);
    expect(result).toMatchObject({status:'SUBMITTED'});
    expect(await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:f.message.id}})).toMatchObject({status:'PROCESSING',providerMessageId:result.id});
    expect(f.socket.sendMessage).toHaveBeenCalledOnce();
    expect(f.socket.sendMessage.mock.calls[0][1]).toEqual({text:f.body,linkPreview:null});
    expect(legacy).not.toHaveBeenCalled();
  });

  it('rejects a paused or cancelled follow-up before the network handoff without marking it uncertain',async()=>{
    const f=await fixture();const legacy=vi.spyOn(db.message,'updateMany');
    await db.whatsAppFollowupRule.update({where:{id:f.rule.id},data:{enabled:false}});
    await expect(f.provider.sendMessage(f.input)).rejects.toMatchObject({code:'PAUSED'});
    expect(f.socket.sendMessage).not.toHaveBeenCalled();
    await db.whatsAppFollowupMessage.update({where:{id:f.message.id},data:{status:'CANCELLED'}});
    await expect(f.provider.sendMessage(f.input)).rejects.toMatchObject({code:'WORK_CANCELLED'});
    expect(f.socket.sendMessage).not.toHaveBeenCalled();expect(legacy).not.toHaveBeenCalled();
  });

  it('rejects a revoked worker job claim and a missing outbox ID before sending',async()=>{
    const f=await fixture();
    await db.whatsAppFollowupMessage.update({where:{id:f.message.id},data:{claimToken:'job:revoked-worker'}});
    await expect(f.provider.sendMessage(f.input)).rejects.toMatchObject({code:'WORK_CANCELLED'});
    await expect(f.provider.sendMessage({...f.input,messageId:undefined})).rejects.toMatchObject({code:'WORK_CANCELLED'});
    expect(f.socket.sendMessage).not.toHaveBeenCalled();
  });

  it('does not reserve a stanza or send after the original processing claim was replaced during recipient lookup',async()=>{
    const f=await fixture();
    f.socket.onWhatsApp.mockImplementation(async(number:string)=>{
      await db.whatsAppFollowupMessage.update({where:{id:f.message.id},data:{claimToken:'replacement-claim',providerMessageId:'replacement-stanza'}});
      return [{exists:true,jid:`${number}@s.whatsapp.net`}];
    });
    await expect(f.provider.sendMessage(f.input)).rejects.toMatchObject({code:'WORK_CANCELLED'});
    expect(f.socket.sendMessage).not.toHaveBeenCalled();
    expect(await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:f.message.id}})).toMatchObject({claimToken:'replacement-claim',providerMessageId:'replacement-stanza'});
  });
});
