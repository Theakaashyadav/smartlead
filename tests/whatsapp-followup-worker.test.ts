import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';

const followups=vi.hoisted(()=>({dispatch:vi.fn(),ensure:vi.fn(),maintain:vi.fn(),assert:vi.fn()}));
vi.mock('@/lib/bulk-messaging',()=>({ensureBulkMessagingStorage:vi.fn(async()=>{}),processBulkMessaging:vi.fn(async()=>{})}));
vi.mock('@/lib/whatsapp-followup',()=>({
  dispatchFollowupMessage:followups.dispatch,
  ensureWhatsAppFollowupStorage:followups.ensure,
  maintainWhatsAppFollowups:followups.maintain,
  assertFollowupSubmission:followups.assert,
}));

import {db} from '@/lib/db';
import * as engine from '@/lib/engine';
import {AppError} from '@/lib/security';
import {assertMessageSubmission} from '@/lib/message-submission';
import {startWorkerService} from '@/lib/worker-service';
import {SEND_INTERVAL_MS} from '@/lib/automation-policy';

const services:ReturnType<typeof startWorkerService>[]=[];
beforeEach(async()=>{
  await db.job.deleteMany();
  await db.setting.deleteMany({where:{key:{in:['simple:worker','simple:worker-error']}}});
  for(const mock of Object.values(followups))mock.mockReset().mockResolvedValue(undefined);
});
afterEach(async()=>{
  for(const service of services.splice(0)){service.stop();await service.done;}
  vi.restoreAllMocks();vi.unstubAllEnvs();
});
afterAll(()=>db.$disconnect());

const queue=(entityId:string,type='WHATSAPP_FOLLOWUP',runAt=new Date(0))=>db.job.create({data:{organizationId:'legacy',type,entityId,key:`followup-worker:${crypto.randomUUID()}`,runAt}});

describe('WhatsApp questionnaire worker bridge',()=>{
  it('claims a saved outbox job once and passes its organisation and claim token',async()=>{
    const job=await queue('saved-followup-message');
    followups.dispatch.mockImplementation(async(_id,_organisation,_provider,beforeSend)=>{await beforeSend();});
    const throttle=vi.fn(async()=>{});
    await Promise.all([engine.processJob(job.id,undefined,throttle),engine.processJob(job.id,undefined,throttle)]);
    expect(followups.dispatch).toHaveBeenCalledOnce();
    expect(followups.dispatch).toHaveBeenCalledWith(job.entityId,'legacy',undefined,expect.any(Function),expect.any(String));
    expect(throttle).toHaveBeenCalledOnce();
    expect(await db.job.findUniqueOrThrow({where:{id:job.id}})).toMatchObject({status:'COMPLETED',lockToken:null});
  });

  it('does not send or clear a replacement claim when ownership was already revoked',async()=>{
    const job=await queue('replaced-followup-message');
    const sent=vi.fn(),throttle=vi.fn(async()=>{});
    followups.dispatch.mockImplementation(async(_id,_organisation,_provider,beforeSend)=>{
      await db.job.update({where:{id:job.id},data:{lockToken:'replacement-worker'}});
      await beforeSend();sent();
    });
    await engine.processJob(job.id,undefined,throttle);
    expect(throttle).not.toHaveBeenCalled();expect(sent).not.toHaveBeenCalled();
    expect(await db.job.findUniqueOrThrow({where:{id:job.id}})).toMatchObject({status:'PROCESSING',lockToken:'replacement-worker'});
  });

  it('rechecks ownership after waiting for the shared send interval',async()=>{
    const job=await queue('cancelled-during-throttle');
    const sent=vi.fn();
    followups.dispatch.mockImplementation(async(_id,_organisation,_provider,beforeSend)=>{await beforeSend();sent();});
    await engine.processJob(job.id,undefined,async()=>{
      await db.job.update({where:{id:job.id},data:{status:'COMPLETED',lockToken:null}});
    });
    expect(sent).not.toHaveBeenCalled();
    expect(await db.job.findUniqueOrThrow({where:{id:job.id}})).toMatchObject({status:'COMPLETED',lockToken:null});
  });

  it('keeps disconnected account work pending without consuming a failure attempt',async()=>{
    const job=await queue('offline-followup-message');
    followups.dispatch.mockRejectedValue(new AppError(409,'The selected account disconnected.','DISCONNECTED'));
    const started=Date.now();await engine.processJob(job.id);
    const saved=await db.job.findUniqueOrThrow({where:{id:job.id}});
    expect(saved).toMatchObject({status:'PENDING',attempts:0,lockToken:null});
    expect(saved.runAt.getTime()).toBeGreaterThanOrEqual(started+59000);
  });

  it('reserves sheet sends even when older follow-ups keep the queue busy across small drains',async()=>{
    for(let index=0;index<4;index++)await queue(`waiting-followup-${index}`,'WHATSAPP_FOLLOWUP',new Date(index));
    // A deleted sheet's stale send is still legitimate queue work and must get
    // its cancellation turn rather than remain behind every new conversation.
    const sheetSend=await queue('deleted-sheet-message','SEND',new Date(10));
    for(let index=0;index<4;index++)await engine.drainJobs(1,0,'legacy',()=>true,['WHATSAPP_FOLLOWUP','SEND']);
    expect(await db.job.findUniqueOrThrow({where:{id:sheetSend.id}})).toMatchObject({status:'COMPLETED'});
    expect(followups.dispatch).toHaveBeenCalledTimes(3);
    expect(await db.job.count({where:{type:'WHATSAPP_FOLLOWUP',status:'PENDING'}})).toBe(1);
  });

  it('paces individual follow-up jobs through the same send interval',async()=>{
    await queue('paced-followup-one');await queue('paced-followup-two');
    const sentAt:number[]=[];
    followups.dispatch.mockImplementation(async(_id,_organisation,_provider,beforeSend)=>{await beforeSend();sentAt.push(performance.now());});
    await engine.drainJobs(2,50,'legacy',()=>true,['WHATSAPP_FOLLOWUP']);
    expect(sentAt).toHaveLength(2);
    expect(sentAt[1]-sentAt[0]).toBeGreaterThanOrEqual(40);
  });

  it('delegates the final provider guard to the dedicated follow-up outbox',async()=>{
    const sheetLookup=vi.spyOn(db.message,'findFirst');
    await assertMessageSubmission({messageId:'outbox-message',purpose:'WHATSAPP_FOLLOWUP'},'selected-account');
    expect(followups.assert).toHaveBeenCalledWith('outbox-message','selected-account');
    await assertMessageSubmission({messageId:'outbox-message',purpose:'WHATSAPP_FOLLOWUP',followupClaimToken:'durable-claim'},'selected-account');
    expect(followups.assert).toHaveBeenLastCalledWith('outbox-message','selected-account','durable-claim');
    expect(sheetLookup).not.toHaveBeenCalled();
    followups.assert.mockRejectedValue(new AppError(409,'Paused by the owner.','WORK_CANCELLED'));
    await expect(assertMessageSubmission({messageId:'outbox-message',purpose:'WHATSAPP_FOLLOWUP'},'selected-account')).rejects.toMatchObject({code:'WORK_CANCELLED'});
    await expect(assertMessageSubmission({purpose:'WHATSAPP_FOLLOWUP'},'selected-account')).rejects.toMatchObject({code:'WORK_CANCELLED'});
    expect(followups.assert).toHaveBeenCalledTimes(3);
  });

  it('initializes storage before readiness and gives maintenance its own worker lane',async()=>{
    vi.stubEnv('DEMO_MODE','true');vi.stubEnv('WHATSAPP_LOGIN_MODE','socket');
    let releaseStorage!:()=>void;
    followups.ensure.mockImplementation(()=>new Promise<void>(resolve=>{releaseStorage=resolve;}));
    const drain=vi.spyOn(engine,'drainJobs').mockResolvedValue(0);
    vi.spyOn(engine,'scheduleJobs').mockResolvedValue(undefined);
    const service=startWorkerService();services.push(service);
    try{
      await vi.waitFor(()=>expect(followups.ensure).toHaveBeenCalledOnce());
      expect(await db.setting.findUnique({where:{key:'simple:worker'}})).toBeNull();
      expect(drain).not.toHaveBeenCalled();expect(followups.maintain).not.toHaveBeenCalled();
      releaseStorage();
      await vi.waitFor(()=>expect(followups.maintain).toHaveBeenCalled());
      expect(drain.mock.calls.some(call=>call[1]===SEND_INTERVAL_MS&&call[4]?.includes('WHATSAPP_FOLLOWUP'))).toBe(true);
    }finally{releaseStorage?.();service.stop();await service.done;}
  });
});
