import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {db,databaseTransaction,usingSQLite} from '@/lib/db';
import {AppError,decrypt,hash,loginSession} from '@/lib/security';
import {assertBulkSubmission,bulkDelayMilliseconds,bulkMessagingAction,processBulkMessaging,receiveBulkMessagingReply,reserveBulkProviderMessage} from '@/lib/bulk-messaging';
import {BULK_MAX_FILE_BYTES,normalizeBulkPhone,parseBulkRecipients,type BulkCampaignDetail,type BulkState} from '@/lib/bulk-messaging-shared';
import {validateBulkAttachment} from '@/lib/bulk-attachments';
import {UncertainDelivery,type SendInput,type WhatsAppProvider} from '@/lib/whatsapp';
import type {IncomingWhatsAppMessage} from '@/lib/whatsapp-followup-shared';
import {clearTestModels} from './database-fixture';
const cookieStore=vi.hoisted(()=>new Map<string,string>());
vi.mock('next/headers',()=>({cookies:async()=>({get:(key:string)=>cookieStore.has(key)?{value:cookieStore.get(key)}:undefined,set:(key:string,value:string)=>cookieStore.set(key,value),delete:(key:string)=>cookieStore.delete(key)})}));
import {PUT,DELETE} from '@/app/api/[...path]/route';

const start=new Date('2026-12-05T10:00:00.000Z').getTime();
let now=start;
const advance=(milliseconds:number)=>{now+=milliseconds;vi.setSystemTime(now);};

beforeEach(async()=>{
  cookieStore.clear();
  vi.useFakeTimers({toFake:['Date']});now=start;vi.setSystemTime(now);
  await clearTestModels(['WhatsAppBulkMessage','WhatsAppBulkCampaign','WhatsAppAdContext','WhatsAppFollowupIncoming','WhatsAppFollowupMessage','WhatsAppFollowupConversation','WhatsAppFollowupRule','FeedbackToken','Feedback','Followup','Message','Assignment','Lead','RuleRecipient','DistributionRule','SheetAccess','SyncLog','Sheet','Employee','AuthSession','ResetToken','User','Sender','GoogleCredential','Job','AuditLog','Setting','RateLimit']);
  await db.organization.upsert({where:{id:'legacy'},create:{id:'legacy',name:'Bulk tests'},update:{}});
});
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();});
afterAll(()=>db.$disconnect());

async function fixture(){
  const user=await db.user.create({data:{organizationId:'legacy',name:'Owner',role:'SUPER_ADMIN',passwordHash:'unused'}});
  const sender=await db.sender.create({data:{organizationId:'legacy',name:'Bulk sending account',provider:'WEB',status:'CONNECTED',phone:'+919876543210'}});
  const organization=await db.organization.create({data:{name:'Foreign tenant'}});
  const foreignUser=await db.user.create({data:{organizationId:organization.id,name:'Foreign owner',role:'SUPER_ADMIN',passwordHash:'unused'}});
  const foreignSender=await db.sender.create({data:{organizationId:organization.id,name:'Foreign account',provider:'WEB',status:'CONNECTED'}});
  const heartbeat=()=>db.setting.upsert({where:{key:'simple:worker'},create:{key:'simple:worker',value:{at:Date.now(),ready:true}},update:{value:{at:Date.now(),ready:true}}});
  await heartbeat();
  async function call<T=BulkCampaignDetail>(path:string[],method='GET',body?:unknown,actor=user):Promise<T>{
    const form=body instanceof FormData;
    return await bulkMessagingAction(path,method,new Request('http://localhost/api/simple/bulk-messaging',{method,...(body===undefined?{}:{body:form?body:JSON.stringify(body),...(form?{}:{headers:{'content-type':'application/json'}})})}),actor) as T;
  }
  const config=(overrides:Record<string,unknown>={})=>({requestId:crypto.randomUUID(),name:'December offers',accountId:sender.id,recipients:[{phone:'+919876543211',name:'Asha'},{phone:'+919876543212',name:'Ravi'},{phone:'+919876543213'}],body:'Our new resort offer is available.',...overrides});
  const create=(overrides:Record<string,unknown>={})=>call([],'POST',config(overrides));
  const state=(id:string)=>call([id]);
  const status=async(id:string,status:'RUNNING'|'PAUSED'|'CANCELLED',consent=true)=>{await heartbeat();return call([id,'status'],'PUT',{status,consent});};
  const sent:Array<{input:SendInput;at:number}>=[];
  const sendMessage=vi.fn<WhatsAppProvider['sendMessage']>(async input=>{
    await assertBulkSubmission(input.messageId!,sender.id,input.bulkClaimToken);
    sent.push({input,at:Date.now()});return {id:`bulk-receipt-${crypto.randomUUID()}`,status:'SUBMITTED'};
  });
  const provider={sendMessage} as unknown as WhatsAppProvider;
  const tick=()=>processBulkMessaging(provider);
  const control=async()=>(await db.setting.findUniqueOrThrow({where:{key:`whatsapp-bulk-account:${sender.id}`}})).value as {nextSendAt:number;activeMessageId:string|null;claimToken:string|null};
  const event=(body='STOP',phone='+919876543211'):IncomingWhatsAppMessage=>({accountId:sender.id,messageId:crypto.randomUUID(),from:phone,name:'Asha',body,timestamp:Date.now(),hasMedia:false});
  return {user,sender,foreignUser,foreignSender,heartbeat,call,config,create,state,status,sent,sendMessage,provider,tick,control,event};
}

describe('bulk recipient imports and attachments',()=>{
  it('parses quoted CSV names, international phones, duplicate and own numbers',()=>{
    const parsed=parseBulkRecipients('\uFEFFname,phone\r\n"Patil, Asha",9876543211\r\n"Ravi ""R""",+1 202-555-0123\r\nAgain,+919876543211\r\nMe,9876543210\r\nBad,abc','+919876543210');
    expect(parsed.recipients).toEqual([{phone:'+919876543211',name:'Patil, Asha'},{phone:'+12025550123',name:'Ravi "R"'}]);
    expect(parsed).toMatchObject({duplicates:1,ownNumbers:1,total:5});expect(parsed.invalid).toHaveLength(1);
  });
  it.each([',',';','\t'])('keeps every cell of pasted %j lists, including invalid cells',delimiter=>{
    const parsed=parseBulkRecipients(['bad','9876543211','9876543212'].join(delimiter));
    expect(parsed.recipients.map(row=>row.phone)).toEqual(['+919876543211','+919876543212']);
    expect(parsed.invalid).toMatchObject([{value:'bad'}]);expect(parsed.total).toBe(3);
  });
  it('handles comma and whitespace lists and requires headers for named CSV rows',()=>{
    expect(parseBulkRecipients('9876543211,9876543212').recipients).toHaveLength(2);
    expect(parseBulkRecipients('9876543211 9876543212\n9876543213').recipients).toHaveLength(3);
    expect(parseBulkRecipients('9876543211,Asha').invalid).toMatchObject([{value:'Asha'}]);
    expect(parseBulkRecipients('phone,name\n9876543211,Asha').recipients[0].name).toBe('Asha');
    expect(parseBulkRecipients('phone,name\n"9876543211,Asha').invalid[0].reason).toContain('not closed');
  });
  it.each(['abc9876543211','9876543211 trailing','9.876543211e9','9876543211 ext123','+919876543211;bad'])('rejects malformed phone values %s',value=>expect(normalizeBulkPhone(value)).toBeNull());
  it('validates file sizes, MIME and signatures before storing bytes',()=>{
    expect(validateBulkAttachment(Buffer.from('%PDF-1.7 test'),'../offer.pdf','application/pdf')).toMatchObject({filename:'.._offer.pdf',mimeType:'application/pdf'});
    expect(()=>validateBulkAttachment(Buffer.from('not a PDF'),'offer.pdf','application/pdf')).toThrow('contents');
    expect(()=>validateBulkAttachment(Buffer.from('hello'),'offer.txt','application/pdf')).toThrow('type');
    expect(()=>validateBulkAttachment(new Uint8Array(BULK_MAX_FILE_BYTES+1),'offer.txt')).toThrow('5 MB');
    expect(()=>validateBulkAttachment(new Uint8Array(),'offer.txt')).toThrow('non-empty');
  });
});

describe('bulk campaign API and durable sending',()=>{
  it('pauses through the authenticated live API shape even when the worker is offline, then deletes safely',async()=>{
    const f=await fixture(),campaign=await f.create();await f.status(campaign.id,'RUNNING');await loginSession(f.user);
    await db.setting.delete({where:{key:'simple:worker'}});
    const path=['simple','bulk-messaging',campaign.id,'status'];
    const pause=await PUT(new Request(`http://localhost:3000/api/${path.join('/')}`,{method:'PUT',headers:{origin:'http://localhost:3000','content-type':'application/json'},body:JSON.stringify({status:'PAUSED'})}),{params:Promise.resolve({path})});
    expect(pause.status).toBe(200);expect(await pause.json()).toMatchObject({data:{id:campaign.id,status:'PAUSED',counts:{PENDING:3}}});
    const deletePath=path.slice(0,-1),deleted=await DELETE(new Request(`http://localhost:3000/api/${deletePath.join('/')}`,{method:'DELETE',headers:{origin:'http://localhost:3000'}}),{params:Promise.resolve({path:deletePath})});
    expect(deleted.status).toBe(200);expect(await deleted.json()).toEqual({data:{deleted:true}});expect(f.sent).toHaveLength(0);
  });
  it('pauses without entering the contended account transaction or resetting its durable cooldown',async()=>{
    const f=await fixture(),campaign=await f.create();await f.status(campaign.id,'RUNNING');await f.tick();
    const before=await f.control();
    const transactions=vi.spyOn(db,'$transaction').mockRejectedValue(Object.assign(new Error('Write conflict'),{code:'P2034'}));
    expect(await f.status(campaign.id,'PAUSED')).toMatchObject({status:'PAUSED'});
    expect(transactions).not.toHaveBeenCalled();expect(await f.control()).toEqual(before);expect(f.sent).toHaveLength(1);
  });
  it('returns the persisted paused state if its later audit write fails',async()=>{
    const f=await fixture(),campaign=await f.create();await f.status(campaign.id,'RUNNING');
    const log=vi.spyOn(console,'error').mockImplementation(()=>{});
    vi.spyOn(db.auditLog,'create').mockRejectedValueOnce(new Error('Private database audit details'));
    expect(await f.status(campaign.id,'PAUSED')).toMatchObject({status:'PAUSED'});
    expect((await f.state(campaign.id)).status).toBe('PAUSED');
    expect(log).toHaveBeenCalledWith(JSON.stringify({event:'bulk_campaign_audit_failed',code:'UNKNOWN'}));expect(JSON.stringify(log.mock.calls)).not.toContain('Private');
  });
  it.skipIf(usingSQLite)('pauses while another Mongo transaction holds the sender control and rejects its later handoff',async()=>{
    const f=await fixture(),campaign=await f.create();await f.status(campaign.id,'RUNNING');
    const message=campaign.recipients[0],claimToken='held-live-claim';
    await db.whatsAppBulkMessage.update({where:{id:message.id},data:{status:'PROCESSING',claimToken,processingAt:new Date()}});
    const control={...(await f.control()),activeMessageId:message.id,claimToken};
    await db.setting.update({where:{key:`whatsapp-bulk-account:${f.sender.id}`},data:{value:control}});
    let locked!:()=>void,release!:()=>void;
    const acquired=new Promise<void>(resolve=>{locked=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
    const holder=databaseTransaction(async tx=>{
      await tx.setting.update({where:{key:`whatsapp-bulk-account:${f.sender.id}`},data:{value:{...control,revision:'held-by-other-worker'}}});
      locked();await gate;
    });
    await acquired;
    try{
      expect(await f.status(campaign.id,'PAUSED')).toMatchObject({status:'PAUSED',counts:{PROCESSING:1}});
      expect((await f.state(campaign.id)).status).toBe('PAUSED');
    }finally{release();await holder;}
    await expect(assertBulkSubmission(message.id,f.sender.id,claimToken)).rejects.toMatchObject({code:'PAUSED'});
    expect(await f.control()).toMatchObject({nextSendAt:control.nextSendAt,activeMessageId:message.id,claimToken});expect(f.sent).toHaveLength(0);
  });
  it('does not rewrite the account mutex on overlapping worker ticks while a send is active',async()=>{
    const f=await fixture(),campaign=await f.create();await f.status(campaign.id,'RUNNING');
    let claimed!:(input:SendInput)=>void,release!:()=>void;
    const acquired=new Promise<SendInput>(resolve=>{claimed=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
    f.sendMessage.mockImplementationOnce(async input=>{claimed(input);await gate;await assertBulkSubmission(input.messageId!,f.sender.id,input.bulkClaimToken);return {id:'one-active-submission',status:'SUBMITTED'};});
    const active=f.tick();await acquired;const before=await f.control();
    try{await Promise.all([f.tick(),f.tick(),f.tick()]);expect(await f.control()).toEqual(before);expect(f.sendMessage).toHaveBeenCalledTimes(1);}finally{release();await active;}
  });
  it('saves encrypted drafts idempotently, filters duplicate and own numbers, and scopes every account and campaign to its organization',async()=>{
    const f=await fixture(),config=f.config({recipients:[{phone:'9876543211'},{phone:'+919876543211'},{phone:'9876543210'}]});
    const campaign=await f.call([],'POST',config),again=await f.call([],'POST',config);
    expect(again.id).toBe(campaign.id);expect(campaign).toMatchObject({status:'DRAFT',recipientCount:1,body:config.body,counts:{PENDING:1}});
    expect(await db.whatsAppBulkCampaign.count()).toBe(1);
    expect((await db.whatsAppBulkCampaign.findUniqueOrThrow({where:{id:campaign.id}})).encryptedBody).not.toContain(config.body);
    await expect(f.call([],'POST',{...config,body:'Changed'})).rejects.toMatchObject({status:409});
    await expect(f.call([campaign.id],'GET',undefined,f.foreignUser)).rejects.toMatchObject({status:404});
    await expect(f.create({accountId:f.foreignSender.id})).rejects.toMatchObject({status:404});
    await expect(f.call([],'GET',undefined,{...f.user,role:'EMPLOYEE'})).rejects.toMatchObject({status:403});
    expect((await f.call<BulkState>([])).campaigns[0]).not.toHaveProperty('body');
  });
  it('requires consent and a healthy worker, and rejects invalid numbers on the server',async()=>{
    const f=await fixture(),campaign=await f.create();
    await expect(f.status(campaign.id,'RUNNING',false)).rejects.toMatchObject({status:400});
    await expect(f.create({recipients:[{phone:'bad'}]})).rejects.toMatchObject({status:400});
    await db.setting.delete({where:{key:'simple:worker'}});
    await expect(f.call([campaign.id,'status'],'PUT',{status:'RUNNING',consent:true})).rejects.toMatchObject({code:'WHATSAPP_WORKER_OFFLINE'});
    expect(f.sent).toHaveLength(0);
  });
  it('submits the first message immediately and persists a fresh random 60–120 second delay after each completed attempt',async()=>{
    const f=await fixture(),campaign=await f.create();await f.status(campaign.id,'RUNNING');
    await f.tick();expect(f.sent).toHaveLength(1);expect(f.sent[0].at).toBe(start);
    const first=(await f.control()).nextSendAt;expect(first-start).toBeGreaterThanOrEqual(60000);expect(first-start).toBeLessThanOrEqual(120000);
    expect(new Date((await f.state(campaign.id)).nextSendAt!).getTime()).toBe(first);
    advance(first-Date.now()-1);await f.tick();expect(f.sent).toHaveLength(1);
    advance(1);await f.tick();expect(f.sent).toHaveLength(2);
    const second=(await f.control()).nextSendAt;expect(second-first).toBeGreaterThanOrEqual(60000);expect(second-first).toBeLessThanOrEqual(120000);
    advance(second-Date.now());await f.tick();expect(f.sent).toHaveLength(3);
    expect(await f.state(campaign.id)).toMatchObject({status:'COMPLETED',counts:{SUBMITTED:3,PENDING:0},nextSendAt:null});
    expect(new Set(Array.from({length:30},()=>bulkDelayMilliseconds())).size).toBeGreaterThan(1);
  });
  it('measures delay from provider completion and preserves it across pause, deletion and the next campaign',async()=>{
    const f=await fixture(),campaign=await f.create();await f.status(campaign.id,'RUNNING');
    f.sendMessage.mockImplementationOnce(async input=>{await assertBulkSubmission(input.messageId!,f.sender.id,input.bulkClaimToken);advance(25000);f.sent.push({input,at:Date.now()});return {id:'delayed-receipt',status:'SUBMITTED'};});
    await f.tick();const deadline=(await f.control()).nextSendAt;expect(deadline-Date.now()).toBeGreaterThanOrEqual(60000);
    await f.status(campaign.id,'PAUSED');await f.status(campaign.id,'RUNNING');await f.tick();expect(f.sent).toHaveLength(1);
    await f.status(campaign.id,'PAUSED');await f.call([campaign.id],'DELETE');
    const next=await f.create();await f.status(next.id,'RUNNING');await f.tick();expect(f.sent).toHaveLength(1);
    advance(deadline-Date.now());await f.tick();expect(f.sent).toHaveLength(2);
    expect(f.sent[1].at-f.sent[0].at).toBeGreaterThanOrEqual(60000);
  });
  it('allows one running campaign per account and only one claim across concurrent worker ticks',async()=>{
    const f=await fixture(),first=await f.create(),second=await f.create();await f.status(first.id,'RUNNING');
    await expect(f.status(second.id,'RUNNING')).rejects.toMatchObject({status:409});
    await Promise.all([f.tick(),f.tick(),f.tick()]);expect(f.sent).toHaveLength(1);
    expect(await db.whatsAppBulkMessage.count({where:{campaignId:first.id,status:'SUBMITTED'}})).toBe(1);
  });
  it('holds a disconnected account without switching accounts and resumes only when it reconnects',async()=>{
    const f=await fixture(),campaign=await f.create();await f.status(campaign.id,'RUNNING');
    await db.sender.update({where:{id:f.sender.id},data:{status:'DISCONNECTED'}});await f.tick();expect(f.sent).toHaveLength(0);
    expect((await f.state(campaign.id)).counts.PENDING).toBe(3);
    await db.sender.update({where:{id:f.sender.id},data:{status:'CONNECTED'}});await f.tick();expect(f.sent).toHaveLength(1);
  });
  it('does not let older disconnected campaigns starve a connected account',async()=>{
    const f=await fixture();
    const blocked=Array.from({length:20},(_,index)=>({id:`offline-${crypto.randomUUID()}`,organizationId:'legacy',name:`Offline ${index}`,provider:'WEB' as const,status:'DISCONNECTED' as const}));
    await db.sender.createMany({data:blocked});
    await db.whatsAppBulkCampaign.createMany({data:blocked.map(sender=>({organizationId:'legacy',senderId:sender.id,name:'Waiting for connection',status:'RUNNING',encryptedBody:'unused',fingerprint:sender.id,recipientCount:1,consent:true,createdAt:new Date(start-60000)}))});
    const campaign=await f.create();await f.status(campaign.id,'RUNNING');await f.tick();expect(f.sent).toHaveLength(1);
  });
  it('continues after definite failures with a delay and only retries failed recipients on explicit request',async()=>{
    const f=await fixture(),campaign=await f.create({recipients:[{phone:'9876543211'},{phone:'9876543212'}]});await f.status(campaign.id,'RUNNING');
    f.sendMessage.mockRejectedValueOnce(new AppError(400,'This destination is unavailable.'));
    await f.tick();expect((await f.state(campaign.id)).counts.FAILED).toBe(1);expect(f.sent).toHaveLength(0);
    await f.tick();expect(f.sendMessage).toHaveBeenCalledTimes(1);
    advance((await f.control()).nextSendAt-Date.now());await f.tick();expect((await f.state(campaign.id)).status).toBe('COMPLETED');
    await f.call([campaign.id,'retry-failed'],'POST');expect((await f.state(campaign.id)).status).toBe('PAUSED');
    await f.status(campaign.id,'RUNNING');await f.tick();expect(f.sendMessage).toHaveBeenCalledTimes(2);
    advance((await f.control()).nextSendAt-Date.now());await f.tick();expect((await f.state(campaign.id)).counts.SUBMITTED).toBe(2);
  });
  it('blocks uncertain outcomes across cancellation and new campaigns until explicitly resolved',async()=>{
    const f=await fixture(),campaign=await f.create();await f.status(campaign.id,'RUNNING');
    f.sendMessage.mockImplementationOnce(async input=>{await assertBulkSubmission(input.messageId!,f.sender.id,input.bulkClaimToken);throw new UncertainDelivery('Connection dropped after submission.');});
    await f.tick();const uncertain=await f.state(campaign.id);expect(uncertain).toMatchObject({status:'NEEDS_REVIEW',counts:{UNCERTAIN:1,PENDING:2}});
    advance(180000);await f.tick();expect(f.sendMessage).toHaveBeenCalledTimes(1);
    await f.status(campaign.id,'CANCELLED');await expect(f.call([campaign.id],'DELETE')).rejects.toMatchObject({status:409});
    const next=await f.create();await expect(f.status(next.id,'RUNNING')).rejects.toMatchObject({status:409});
    await f.call(['messages',uncertain.recipients[0].id,'resolve'],'PUT',{resolution:'SENT'});
    expect(await f.state(campaign.id)).toMatchObject({status:'CANCELLED',counts:{SUBMITTED:1,CANCELLED:2}});
    await f.status(next.id,'RUNNING');await f.tick();expect(f.sent).toHaveLength(1);
  });
  it('lets the operator mark uncertain sends as not sent and requires a separate resume',async()=>{
    const f=await fixture(),campaign=await f.create();await f.status(campaign.id,'RUNNING');f.sendMessage.mockRejectedValueOnce(new Error('Network closed'));
    await f.tick();const saved=await f.state(campaign.id);
    await expect(f.call(['messages',saved.recipients[0].id,'resolve'],'PUT',{resolution:'NOT_SENT'},f.foreignUser)).rejects.toMatchObject({status:404});
    const resolved=await f.call(['messages',saved.recipients[0].id,'resolve'],'PUT',{resolution:'NOT_SENT'});expect(resolved).toMatchObject({status:'PAUSED',counts:{PENDING:3,UNCERTAIN:0}});
    advance(180000);await f.tick();expect(f.sendMessage).toHaveBeenCalledTimes(1);
    await f.status(campaign.id,'RUNNING');await f.tick();expect(f.sent).toHaveLength(1);
  });
  it.each(['PAUSED','CANCELLED'] as const)('prevents handoff if the campaign becomes %s before the final guard',async status=>{
    const f=await fixture(),campaign=await f.create();await f.status(campaign.id,'RUNNING');
    f.sendMessage.mockImplementationOnce(async input=>{await f.status(campaign.id,status);await assertBulkSubmission(input.messageId!,f.sender.id,input.bulkClaimToken);throw new Error('must not send');});
    await f.tick();expect(f.sent).toHaveLength(0);expect((await f.state(campaign.id)).status).toBe(status);
    expect((await f.control()).activeMessageId).toBeNull();
    if(status==='CANCELLED')expect((await f.state(campaign.id)).counts.CANCELLED).toBe(3);
  });
  it('lets a started handoff finish after cancel and retains its cooldown before another campaign',async()=>{
    const f=await fixture(),campaign=await f.create();await f.status(campaign.id,'RUNNING');
    f.sendMessage.mockImplementationOnce(async input=>{await assertBulkSubmission(input.messageId!,f.sender.id,input.bulkClaimToken);await f.status(campaign.id,'CANCELLED');const next=await f.create();await expect(f.status(next.id,'RUNNING')).rejects.toMatchObject({status:409});return {id:'started-before-cancel',status:'SUBMITTED'};});
    await f.tick();expect(await f.state(campaign.id)).toMatchObject({status:'CANCELLED',counts:{SUBMITTED:1,CANCELLED:2}});
    expect((await f.control()).nextSendAt-Date.now()).toBeGreaterThanOrEqual(60000);
  });
  it('records STOP without a follow-up rule and skips that contact now and in future campaigns',async()=>{
    const f=await fixture(),campaign=await f.create();await receiveBulkMessagingReply(f.event('Stop!'));await f.status(campaign.id,'RUNNING');
    await f.tick();expect(f.sent).toHaveLength(1);expect((await f.state(campaign.id)).counts.SKIPPED).toBe(1);
    expect(f.sent[0].input.to).toBe('+919876543212');
    const next=await f.create({recipients:[{phone:'9876543211'}]});await f.status(campaign.id,'PAUSED');await f.status(next.id,'RUNNING');
    advance((await f.control()).nextSendAt-Date.now());await f.tick();expect(await f.state(next.id)).toMatchObject({status:'COMPLETED',counts:{SKIPPED:1}});
    expect(await db.setting.findUnique({where:{key:`whatsapp-followup-deleted-contact:${hash(`legacy:${f.sender.id}:+919876543211`)}`}})).toMatchObject({value:{optedOut:true}});
  });
  it('honors prior follow-up opt-outs and STOP arriving between claim and handoff',async()=>{
    const f=await fixture(),campaign=await f.create();await f.status(campaign.id,'RUNNING');
    f.sendMessage.mockImplementationOnce(async input=>{await receiveBulkMessagingReply(f.event());await assertBulkSubmission(input.messageId!,f.sender.id,input.bulkClaimToken);throw new Error('must not send');});
    await f.tick();expect(f.sent).toHaveLength(0);expect((await f.state(campaign.id)).counts.SKIPPED).toBe(1);
    await db.setting.create({data:{key:`whatsapp-followup-deleted-contact:${hash(`legacy:${f.sender.id}:+919876543212`)}`,value:{optedOut:true}}});
    await f.tick();expect((await f.state(campaign.id)).counts.SKIPPED).toBe(2);await f.tick();expect(f.sent).toHaveLength(1);
  });
  it('recovers stale claims before handoff and sends started stale claims to review without retry',async()=>{
    const f=await fixture(),campaign=await f.create();await f.status(campaign.id,'RUNNING');const message=campaign.recipients[0];
    await db.whatsAppBulkMessage.update({where:{id:message.id},data:{status:'PROCESSING',claimToken:'old-claim',processingAt:new Date(Date.now()-6*60000)}});
    await db.setting.upsert({where:{key:`whatsapp-bulk-account:${f.sender.id}`},create:{key:`whatsapp-bulk-account:${f.sender.id}`,value:{nextSendAt:0,activeMessageId:message.id,claimToken:'old-claim'}},update:{value:{nextSendAt:0,activeMessageId:message.id,claimToken:'old-claim'}}});
    await f.tick();expect(f.sent).toHaveLength(1);
    advance((await f.control()).nextSendAt-Date.now());
    const second=campaign.recipients[1];await db.whatsAppBulkMessage.update({where:{id:second.id},data:{status:'PROCESSING',claimToken:'dead-claim',processingAt:new Date(Date.now()-6*60000),sendStartedAt:new Date(Date.now()-6*60000)}});
    await db.setting.update({where:{key:`whatsapp-bulk-account:${f.sender.id}`},data:{value:{nextSendAt:0,activeMessageId:second.id,claimToken:'dead-claim'}}});
    await f.tick();expect(f.sent).toHaveLength(1);expect(await f.state(campaign.id)).toMatchObject({status:'NEEDS_REVIEW',counts:{UNCERTAIN:1}});
    await expect(assertBulkSubmission(second.id,f.sender.id,'dead-claim')).rejects.toMatchObject({code:'WORK_CANCELLED'});
  });
  it('reserves socket provider IDs only while the sender and claim still own the message',async()=>{
    const f=await fixture(),campaign=await f.create();await f.status(campaign.id,'RUNNING');
    f.sendMessage.mockImplementationOnce(async input=>{await expect(reserveBulkProviderMessage(input.messageId!,f.foreignSender.id,input.bulkClaimToken,'wrong')).rejects.toMatchObject({code:'WORK_CANCELLED'});await reserveBulkProviderMessage(input.messageId!,f.sender.id,input.bulkClaimToken,'stanza-123');await assertBulkSubmission(input.messageId!,f.sender.id,input.bulkClaimToken);return {id:'stanza-123',status:'SUBMITTED'};});
    await f.tick();expect((await db.whatsAppBulkMessage.findUniqueOrThrow({where:{id:campaign.recipients[0].id}})).providerMessageId).toBe('stanza-123');
    await expect(assertBulkSubmission(campaign.recipients[1].id,f.sender.id)).rejects.toMatchObject({code:'WORK_CANCELLED'});
  });
  it('stores optional attachments encrypted and exposes metadata without bytes in list and detail',async()=>{
    const f=await fixture(),form=new FormData(),bytes=Buffer.from('Our private resort offer');form.set('config',JSON.stringify(f.config()));form.set('attachment',new File([bytes],'offer.txt',{type:'text/plain'}));
    const campaign=await f.call([],'POST',form),saved=await db.whatsAppBulkCampaign.findUniqueOrThrow({where:{id:campaign.id}});
    expect(campaign.attachment).toEqual({filename:'offer.txt',mimeType:'text/plain',size:bytes.length});expect(campaign).not.toHaveProperty('encryptedAttachment');
    expect(saved.encryptedAttachment).not.toContain(bytes.toString());expect(Buffer.from(decrypt(saved.encryptedAttachment!),'base64')).toEqual(bytes);
    expect(JSON.stringify(await f.call([]))).not.toContain(bytes.toString());await f.status(campaign.id,'RUNNING');await f.tick();
    expect(Buffer.from(f.sent[0].input.attachment!.data)).toEqual(bytes);
    const invalid=new FormData();invalid.set('config',JSON.stringify(f.config({body:'a'.repeat(1025)})));invalid.set('attachment',new File([bytes],'offer.txt',{type:'text/plain'}));await expect(f.call([],'POST',invalid)).rejects.toMatchObject({status:400});
  });
  it('deletes inactive campaigns and prevents a retried create request from resurrecting them',async()=>{
    const f=await fixture(),config=f.config(),campaign=await f.call([],'POST',config);
    await f.call([campaign.id],'DELETE');expect(await db.whatsAppBulkMessage.count({where:{campaignId:campaign.id}})).toBe(0);
    await expect(f.call([],'POST',config)).rejects.toMatchObject({status:410});await expect(f.state(campaign.id)).rejects.toMatchObject({status:404});
  });
});
