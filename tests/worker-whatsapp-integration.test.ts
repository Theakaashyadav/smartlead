import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const transport=vi.hoisted(()=>({make:vi.fn(),version:vi.fn(),instances:[] as any[]}));
vi.mock('baileys',async importOriginal=>({...await importOriginal<typeof import('baileys')>(),default:transport.make,fetchLatestWaWebVersion:transport.version}));

import { db } from '@/lib/db';
import { simpleAction } from '@/lib/simple';
import { startWorkerService } from '@/lib/worker-service';
import { workerHeartbeatFresh } from '@/lib/worker-status';

let service:ReturnType<typeof startWorkerService>|undefined;
let directory:string;
beforeEach(async()=>{
  vi.stubEnv('DEMO_MODE','false');vi.stubEnv('WHATSAPP_LOGIN_MODE','socket');
  directory=await mkdtemp(path.resolve('data','worker-whatsapp-test-'));
  for(const [name,folder] of [['WHATSAPP_PROFILE_DIR','profiles'],['WHATSAPP_SESSION_DIR','sessions'],['WHATSAPP_REMOTE_AUTH_DIR','archives']] as const){const target=path.join(directory,folder);vi.stubEnv(name,target);await mkdir(target);}
  await db.job.deleteMany();await db.sender.deleteMany();await db.setting.deleteMany();await db.user.deleteMany();
  await db.organization.upsert({where:{id:'legacy'},create:{id:'legacy',name:'Integration test'},update:{}});
  transport.version.mockReset().mockResolvedValue({version:[2,3000,1056942037],isLatest:true});
  transport.instances.length=0;transport.make.mockReset().mockImplementation(options=>{
    const ev=new EventEmitter();
    const socket={options,ev,end:vi.fn(),logout:vi.fn().mockResolvedValue(undefined),groupFetchAllParticipating:vi.fn().mockResolvedValue({})};
    transport.instances.push(socket);
    queueMicrotask(()=>ev.emit('connection.update',{qr:`integration-pairing-${transport.instances.length}`}));
    return socket;
  });
});
afterEach(async()=>{
  service?.stop();await service?.done;service=undefined;
  vi.unstubAllEnvs();
  const root=path.resolve('data'),target=path.resolve(directory),relative=path.relative(root,target);
  if(!relative.startsWith('worker-whatsapp-test-')||relative.includes(path.sep))throw new Error('Invalid integration test cleanup path');
  await rm(target,{recursive:true,force:true});
});
afterAll(()=>db.$disconnect());

async function ready(){
  service=startWorkerService();
  await vi.waitFor(async()=>expect(workerHeartbeatFresh((await db.setting.findUnique({where:{key:'simple:worker'}}))?.value)).toBe(true));
}

describe('real worker WhatsApp command integration',()=>{
  it('processes an API connect through the durable queue into a QR, then resets and generates a new QR',async()=>{
    const user=await db.user.create({data:{organizationId:'legacy',name:'Admin',role:'SUPER_ADMIN',passwordHash:'unused-isolated-test-hash'}});
    await ready();
    await simpleAction(['whatsapp','connect'],'POST',new Request('http://localhost'),user);
    try{await vi.waitFor(async()=>expect(await simpleAction(['whatsapp','status'],'GET',new Request('http://localhost'),user)).toMatchObject({workerRunning:true,account:{status:'WAITING_QR',qrCode:expect.stringMatching(/^data:image\/png;base64,/)}}),{timeout:3000});}
    catch(error){console.error(JSON.stringify({diagnostic:'isolated-worker-qr',transportCalls:transport.make.mock.calls.length,listeners:transport.instances.map(s=>s.ev.listenerCount('connection.update')),jobs:await db.job.findMany({select:{type:true,status:true,error:true,attempts:true,runAt:true,lockedAt:true}}),senders:await db.sender.findMany({select:{status:true,lastError:true}})}));throw error;}
    expect(transport.make).toHaveBeenCalledOnce();
    await vi.waitFor(async()=>expect(await db.job.findFirstOrThrow({where:{type:'CONNECT'}})).toMatchObject({status:'COMPLETED',attempts:0,error:null}));
    const firstIdentity=transport.instances[0].options.auth.creds.noiseKey;
    await simpleAction(['whatsapp','disconnect'],'POST',new Request('http://localhost'),user);
    await vi.waitFor(async()=>expect(await db.sender.findFirstOrThrow()).toMatchObject({status:'DISCONNECTED',qrCode:null,phone:null}));
    expect(await db.setting.count({where:{key:{startsWith:'whatsapp-socket-auth:'}}})).toBe(0);
    await simpleAction(['whatsapp','connect'],'POST',new Request('http://localhost'),user);
    await vi.waitFor(()=>expect(transport.make).toHaveBeenCalledTimes(2));
    await vi.waitFor(async()=>expect(await db.sender.findFirstOrThrow()).toMatchObject({status:'WAITING_QR',qrCode:expect.stringMatching(/^data:image\/png;base64,/)}));
    expect(transport.instances[1].options.auth.creds.registered).toBe(false);
    expect(transport.instances[1].options.auth.creds.noiseKey).not.toEqual(firstIdentity);
  });
  it('restores a persisted connecting account through the real provider without a queued connect job',async()=>{
    await db.sender.create({data:{id:'worker-connecting-account',organizationId:'legacy',name:'Restore',provider:'WEB',status:'CONNECTING'}});
    await ready();
    await vi.waitFor(()=>expect(transport.make).toHaveBeenCalledOnce());
    await vi.waitFor(async()=>expect(await db.sender.findUniqueOrThrow({where:{id:'worker-connecting-account'}})).toMatchObject({status:'WAITING_QR',qrCode:expect.stringMatching(/^data:image\/png;base64,/)}));
    expect(await db.job.count({where:{type:'CONNECT'}})).toBe(0);
  });
});
