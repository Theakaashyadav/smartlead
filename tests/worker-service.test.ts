import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks=vi.hoisted(()=>({probe:vi.fn(),schedule:vi.fn(),drain:vi.fn(),detach:vi.fn(),closeEditor:vi.fn(),provider:vi.fn(),connect:vi.fn(),bulkStorage:vi.fn(),bulk:vi.fn()}));
vi.mock('@/lib/worker-browser',async importOriginal=>({...await importOriginal<typeof import('@/lib/worker-browser')>(),verifyWorkerBrowser:mocks.probe}));
vi.mock('@/lib/engine',()=>({scheduleJobs:mocks.schedule,drainJobs:mocks.drain}));
vi.mock('@/lib/whatsapp-native',()=>({detachNativeWhatsApp:mocks.detach}));
vi.mock('@/lib/public-sheet-editor',()=>({closePublicSheetEditor:mocks.closeEditor}));
vi.mock('@/lib/whatsapp',()=>({whatsappProvider:mocks.provider}));
vi.mock('@/lib/bulk-messaging',()=>({ensureBulkMessagingStorage:mocks.bulkStorage,processBulkMessaging:mocks.bulk}));
import { db, databaseHealth } from '@/lib/db';
import { startWorkerService } from '@/lib/worker-service';
import { WorkerBrowserError } from '@/lib/worker-browser';
import { workerHeartbeatFresh } from '@/lib/worker-status';
import { WorkerLease } from '@/lib/worker-lease';

const services:ReturnType<typeof startWorkerService>[]=[];
beforeEach(async()=>{
  await db.setting.deleteMany({where:{key:{in:['simple:worker','simple:worker-error']}}});
  await db.setting.deleteMany({where:{key:{startsWith:'whatsapp-socket-auth:worker-restore-'}}});
  await db.job.deleteMany({where:{entityId:{startsWith:'worker-restore-'}}});
  await db.sender.deleteMany({where:{id:{startsWith:'worker-restore-'}}});
  vi.stubEnv('DEMO_MODE','false');
  vi.stubEnv('WHATSAPP_LOGIN_MODE','background');
  for(const mock of Object.values(mocks))mock.mockReset().mockResolvedValue(undefined);
  mocks.provider.mockReturnValue({connect:mocks.connect});
});
afterEach(async()=>{for(const service of services.splice(0)){service.stop();await service.done;}vi.unstubAllEnvs();});
afterAll(()=>db.$disconnect());
describe('worker embedded in the website process',()=>{
  it('keeps the normal send lane responsive while a bulk handoff is in progress',async()=>{
    vi.stubEnv('WHATSAPP_LOGIN_MODE','socket');
    let finish!:()=>void,bulkStarted=false,sends=0;
    const sending=new Promise<void>(resolve=>{finish=resolve;});
    mocks.bulk.mockImplementation(async()=>{bulkStarted=true;await sending;});
    mocks.drain.mockImplementation(async(_limit,_delay,_organization,_running,types:string[])=>{if(types?.includes('SEND'))sends++;return 0;});
    const service=startWorkerService();services.push(service);
    try{
      await vi.waitFor(()=>expect(bulkStarted).toBe(true));
      await vi.waitFor(()=>expect(sends).toBeGreaterThanOrEqual(2));
      expect(mocks.bulkStorage).toHaveBeenCalledOnce();
    }finally{service.stop();finish();await service.done;}
  });
  it('keeps logout responsive while connecting and sending are still in progress',async()=>{
    vi.stubEnv('WHATSAPP_LOGIN_MODE','socket');
    let finishConnect!:()=>void,finishSend!:()=>void;
    const connecting=new Promise<void>(resolve=>{finishConnect=resolve;});
    const sending=new Promise<void>(resolve=>{finishSend=resolve;});
    let connectingStarted=false,sendingStarted=false,logoutPolls=0;
    mocks.drain.mockImplementation(async(_limit,_delay,_organization,_running,types:string[])=>{
      if(types?.includes('CONNECT')){connectingStarted=true;await connecting;}
      if(types?.includes('SEND')){sendingStarted=true;await sending;}
      if(types?.includes('DISCONNECT'))logoutPolls++;
      return 0;
    });
    const service=startWorkerService();services.push(service);
    try{
      await vi.waitFor(()=>expect(connectingStarted&&sendingStarted).toBe(true));
      await vi.waitFor(()=>expect(logoutPolls).toBeGreaterThanOrEqual(2));
    }finally{service.stop();finishConnect();finishSend();await service.done;}
  });
  it('accepts logout commands while a saved WhatsApp session is restoring',async()=>{
    vi.stubEnv('WHATSAPP_LOGIN_MODE','socket');
    const sender=await db.sender.create({data:{id:'worker-restore-opening',organizationId:'legacy',name:'Restore',provider:'WEB',status:'CONNECTED'}});
    let finish!:()=>void;const opening=new Promise<void>(resolve=>{finish=resolve;});
    mocks.connect.mockReturnValue(opening);
    const service=startWorkerService();services.push(service);
    try{
      await vi.waitFor(()=>expect(mocks.connect).toHaveBeenCalledWith({interactive:false,requireActive:true}));
      expect(mocks.provider).toHaveBeenCalledWith(expect.objectContaining({id:sender.id}));
      expect(workerHeartbeatFresh((await db.setting.findUniqueOrThrow({where:{key:'simple:worker'}})).value)).toBe(true);
      await vi.waitFor(()=>expect(mocks.drain.mock.calls.some(call=>call[4]?.includes('DISCONNECT'))).toBe(true));
    }finally{service.stop();finish();await service.done;}
  });
  it('does not restore a saved session that already has a pending logout',async()=>{
    vi.stubEnv('WHATSAPP_LOGIN_MODE','socket');
    const sender=await db.sender.create({data:{id:'worker-restore-logout',organizationId:'legacy',name:'Restore',provider:'WEB',status:'CONNECTING'}});
    await db.job.create({data:{organizationId:sender.organizationId,type:'DISCONNECT',entityId:sender.id,key:'worker-restore-logout'}});
    const service=startWorkerService();services.push(service);
    await vi.waitFor(()=>expect(mocks.drain).toHaveBeenCalled());
    // Wait for the restore query as well as the first polling iteration.
    await vi.waitFor(()=>expect(mocks.drain.mock.calls.filter(call=>call[4]?.includes('DISCONNECT')).length).toBeGreaterThanOrEqual(2));
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  it('recovers errored socket accounts with saved credentials and preserves logged-out accounts',async()=>{
    vi.stubEnv('WHATSAPP_LOGIN_MODE','socket');
    for(const [suffix,status,saved] of [['saved','ERROR',true],['empty','ERROR',false],['disconnected','DISCONNECTED',true]] as const){
      const id=`worker-restore-${suffix}`;
      await db.sender.create({data:{id,organizationId:'legacy',name:'Restore',provider:'WEB',status}});
      if(saved)await db.setting.create({data:{key:`whatsapp-socket-auth:${id}:creds`,value:{encrypted:'saved-session'}}});
    }
    const service=startWorkerService();services.push(service);
    await vi.waitFor(()=>expect(mocks.connect).toHaveBeenCalledWith({interactive:false,requireActive:true}));
    expect(mocks.provider.mock.calls.map(call=>call[0].id)).toEqual(['worker-restore-saved']);
  });
  it('keeps sheet writes running while WhatsApp contacts are still loading',async()=>{
    vi.stubEnv('WHATSAPP_LOGIN_MODE','socket');let finish!:()=>void;const contacts=new Promise<void>(resolve=>{finish=resolve;});let writes=0,loading=false;
    mocks.drain.mockImplementation(async(_limit,_delay,_organization,_running,types:string[])=>{if(types?.includes('CONTACTS')){loading=true;await contacts;}if(types?.includes('WRITEBACK'))writes++;return 0;});
    const service=startWorkerService();services.push(service);
    try{await vi.waitFor(()=>expect(loading).toBe(true));await vi.waitFor(()=>expect(writes).toBeGreaterThanOrEqual(2));}
    finally{service.stop();finish();await service.done;}
  });
  it('keeps the send lane running while a sheet download is still in progress',async()=>{
    vi.stubEnv('WHATSAPP_LOGIN_MODE','socket');
    let finish!:()=>void;const sheetRead=new Promise<void>(resolve=>{finish=resolve;});
    let sends=0;let reading=false;
    mocks.drain.mockImplementation(async(_limit,_delay,_organization,_running,types:string[])=>{
      if(types?.includes('SYNC')){reading=true;await sheetRead;}
      if(types?.includes('SEND'))sends++;
      return 0;
    });
    const service=startWorkerService();services.push(service);
    try{
      await vi.waitFor(()=>expect(reading).toBe(true));
      await vi.waitFor(()=>expect(sends).toBeGreaterThanOrEqual(2));
    }finally{service.stop();finish();await service.done;}
  });
  it('runs sheet polling and sending without probing Chromium in socket mode',async()=>{
    vi.stubEnv('WHATSAPP_LOGIN_MODE','socket');
    mocks.probe.mockRejectedValue(new WorkerBrowserError('BROWSER_HOST_CAPACITY','Chromium is unavailable.'));
    const service=startWorkerService();services.push(service);
    await vi.waitFor(()=>expect(mocks.drain).toHaveBeenCalled());
    expect(mocks.probe).not.toHaveBeenCalled();
    expect(workerHeartbeatFresh((await db.setting.findUniqueOrThrow({where:{key:'simple:worker'}})).value)).toBe(true);
  });
  it('reserves ownership during the browser probe without claiming that WhatsApp is online',async()=>{
    let finishProbe!:()=>void;mocks.probe.mockImplementation(()=>new Promise<void>(resolve=>{finishProbe=resolve;}));
    const service=startWorkerService();services.push(service);
    await vi.waitFor(()=>expect(mocks.probe).toHaveBeenCalledOnce());
    const heartbeat=await db.setting.findUniqueOrThrow({where:{key:'simple:worker'}});
    expect(workerHeartbeatFresh(heartbeat.value)).toBe(false);
    expect(await new WorkerLease('overlapping-release').acquire()).toBe(false);
    finishProbe();
    await vi.waitFor(async()=>expect(workerHeartbeatFresh((await db.setting.findUniqueOrThrow({where:{key:'simple:worker'}})).value)).toBe(true));
    service.stop();expect(await service.done).toMatchObject({failed:false});
    expect(workerHeartbeatFresh((await db.setting.findUniqueOrThrow({where:{key:'simple:worker'}})).value)).toBe(false);
    await databaseHealth();
  });
  it('records browser failures for hosted diagnostics and leaves the HTTP database usable',async()=>{
    mocks.probe.mockRejectedValue(new WorkerBrowserError('BROWSER_HOST_CAPACITY','The hosting account cannot start Chromium.'));
    const service=startWorkerService();services.push(service);
    expect(await service.done).toMatchObject({failed:true,reason:'BROWSER_HOST_CAPACITY'});
    expect((await db.setting.findUniqueOrThrow({where:{key:'simple:worker-error'}})).value).toMatchObject({reason:'BROWSER_HOST_CAPACITY'});
    expect(mocks.schedule).not.toHaveBeenCalled();await databaseHealth();
  });
});
