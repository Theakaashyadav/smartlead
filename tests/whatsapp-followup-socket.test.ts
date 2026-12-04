import {EventEmitter} from 'node:events';
import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';

const transport=vi.hoisted(()=>({make:vi.fn(),instances:[] as any[]}));
vi.mock('baileys',async original=>({...await original<typeof import('baileys')>(),default:transport.make,fetchLatestWaWebVersion:vi.fn(async()=>({version:[2,3000,1056942037],isLatest:true}))}));

import {db} from '@/lib/db';
import {SocketWhatsAppProvider,closeSocketWhatsApp} from '@/lib/whatsapp-socket';
import {ensureWhatsAppFollowupStorage} from '@/lib/whatsapp-followup';
import {encrypt} from '@/lib/security';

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
  return {sender,provider,socket,rule,message,body,input:{to:conversation.phone,body,parameters:[],messageId:message.id,followupClaimToken:message.claimToken!,purpose:'WHATSAPP_FOLLOWUP' as const}};
}

describe('socket follow-up outbox submission',()=>{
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
