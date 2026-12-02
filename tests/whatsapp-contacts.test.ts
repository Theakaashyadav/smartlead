import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { processJob } from '@/lib/engine';
import { simpleAction } from '@/lib/simple';
import { AppError } from '@/lib/security';
import * as whatsapp from '@/lib/whatsapp';
import { clearTestModels } from './database-fixture';

beforeEach(async()=>{
  await clearTestModels(['AuthSession','User','Job','Sender','Setting']);
  await db.organization.upsert({where:{id:'legacy'},create:{id:'legacy',name:'Contacts test'},update:{}});
});
afterEach(()=>vi.restoreAllMocks());
afterAll(()=>db.$disconnect());

async function fixture(){
  const user=await db.user.create({data:{organizationId:'legacy',name:'Admin',role:'SUPER_ADMIN',passwordHash:'unused'}});
  const sender=await db.sender.create({data:{organizationId:'legacy',name:'Linked WhatsApp',provider:'WEB',status:'CONNECTED'}});
  const cache={contacts:[{name:'Saved person',phone:'+919876543210'},{name:'Saved group',phone:'120363123456@g.us',kind:'group'}],updatedAt:'2026-01-01T00:00:00.000Z'};
  await db.setting.create({data:{key:`whatsapp-contacts:${sender.id}`,value:cache}});
  const refresh=vi.fn(async()=>cache.contacts);
  vi.spyOn(whatsapp,'whatsappProvider').mockReturnValue({refreshContacts:refresh} as unknown as whatsapp.WhatsAppProvider);
  const request=()=>simpleAction(['contacts','refresh'],'POST',new Request('http://localhost'),user);
  const jobs=()=>db.job.findMany({where:{entityId:sender.id,type:'CONTACTS'},orderBy:{createdAt:'asc'}});
  return {user,sender,cache,refresh,request,jobs};
}

describe('durable WhatsApp contacts refresh',()=>{
  it('creates fresh work after a completed or failed refresh in the same time bucket',async()=>{
    const f=await fixture(),now=Date.now();vi.spyOn(Date,'now').mockReturnValue(now);
    expect(await f.request()).toEqual({refreshing:true});const [first]=await f.jobs();
    await db.job.update({where:{id:first.id},data:{status:'COMPLETED'}});
    await f.request();const second=await db.job.findFirstOrThrow({where:{entityId:f.sender.id,type:'CONTACTS',status:'PENDING'}});
    expect(second.id).not.toBe(first.id);
    await db.job.update({where:{id:second.id},data:{status:'DEAD'}});await f.request();
    const third=await db.job.findFirstOrThrow({where:{entityId:f.sender.id,type:'CONTACTS',status:'PENDING'}});
    expect(new Set([first.id,second.id,third.id]).size).toBe(3);
    expect(await simpleAction(['contacts'],'GET',new Request('http://localhost'),f.user)).toEqual(f.cache);
  });
  it('reuses in-flight refreshes and makes a pending retry immediately due',async()=>{
    const f=await fixture();await f.request();const [job]=await f.jobs();
    await db.job.update({where:{id:job.id},data:{runAt:new Date(Date.now()+60000),error:'Waiting for phone sync'}});
    await f.request();expect(await f.jobs()).toHaveLength(1);
    expect(await db.job.findUniqueOrThrow({where:{id:job.id}})).toMatchObject({status:'PENDING',runAt:new Date(0)});
    await db.job.update({where:{id:job.id},data:{status:'PROCESSING',lockToken:'active-refresh'}});
    await f.request();expect(await f.jobs()).toHaveLength(1);
    expect(await db.job.findUniqueOrThrow({where:{id:job.id}})).toMatchObject({status:'PROCESSING',lockToken:'active-refresh'});
  });
  it('deduplicates concurrent refresh requests for the same linked account',async()=>{
    const f=await fixture();
    await Promise.all([f.request(),f.request()]);expect(await f.jobs()).toHaveLength(1);
  });
  it('lets a concurrent logout cancel or reject the refresh request before it can remain queued',async()=>{
    const f=await fixture();
    const [,logout]=await Promise.allSettled([f.request(),simpleAction(['whatsapp','disconnect'],'POST',new Request('http://localhost'),f.user)]);
    expect(logout.status).toBe('fulfilled');
    expect(await db.job.count({where:{entityId:f.sender.id,type:'CONTACTS',status:{in:['PENDING','PROCESSING']}}})).toBe(0);
    expect((await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).status).toBe('DISCONNECTING');
    expect(f.refresh).not.toHaveBeenCalled();
  });
  it.each(['CONNECTING','WAITING_LOGIN','ERROR'])('holds a refresh while a linked account is %s and resumes after reconnecting',async status=>{
    const f=await fixture();await f.request();const [job]=await f.jobs();
    if(status==='ERROR')await db.setting.create({data:{key:`whatsapp-socket-auth:${f.sender.id}:creds`,value:{encrypted:'saved-test-auth'}}});
    await db.sender.update({where:{id:f.sender.id},data:{status}});
    const now=Date.now();await processJob(job.id);
    expect(await db.job.findUniqueOrThrow({where:{id:job.id}})).toMatchObject({status:'PENDING',attempts:0,error:expect.stringContaining('reconnecting')});
    expect((await db.job.findUniqueOrThrow({where:{id:job.id}})).runAt.getTime()).toBeGreaterThanOrEqual(now+60000);
    expect(f.refresh).not.toHaveBeenCalled();
    expect((await db.setting.findUniqueOrThrow({where:{key:`whatsapp-contacts:${f.sender.id}`}})).value).toEqual(f.cache);
    await db.sender.update({where:{id:f.sender.id},data:{status:'CONNECTED'}});await db.job.update({where:{id:job.id},data:{runAt:new Date(0)}});
    await processJob(job.id);expect(f.refresh).toHaveBeenCalledOnce();expect((await db.job.findUniqueOrThrow({where:{id:job.id}})).status).toBe('COMPLETED');
  });
  it.each(['DISCONNECTED','AUTH_REQUIRED','DISCONNECTING','WAITING_QR','ERROR'])('finishes stale refreshes without provider writes when the account is %s',async status=>{
    const f=await fixture();await f.request();const [job]=await f.jobs();
    await db.sender.update({where:{id:f.sender.id},data:{status}});await processJob(job.id);
    expect(f.refresh).not.toHaveBeenCalled();expect((await db.job.findUniqueOrThrow({where:{id:job.id}})).status).toBe('COMPLETED');
    expect((await db.setting.findUniqueOrThrow({where:{key:`whatsapp-contacts:${f.sender.id}`}})).value).toEqual(f.cache);
  });
  it('keeps incomplete phone synchronization pending instead of reporting completion or exhausting retries',async()=>{
    const f=await fixture();await f.request();const [job]=await f.jobs();
    f.refresh.mockRejectedValueOnce(new AppError(409,'Open WhatsApp on your phone to finish syncing contacts.','CONTACTS_SYNC_PENDING'));
    await processJob(job.id);
    expect(await db.job.findUniqueOrThrow({where:{id:job.id}})).toMatchObject({status:'PENDING',attempts:0,error:expect.stringContaining('phone')});
    await f.request();await processJob(job.id);
    expect(f.refresh).toHaveBeenCalledTimes(2);expect((await db.job.findUniqueOrThrow({where:{id:job.id}})).status).toBe('COMPLETED');
  });
  it('cancels queued refresh retries on explicit logout without rewriting cached contacts',async()=>{
    const f=await fixture();await f.request();const [job]=await f.jobs();
    await simpleAction(['whatsapp','disconnect'],'POST',new Request('http://localhost'),f.user);
    expect((await db.job.findUniqueOrThrow({where:{id:job.id}})).status).toBe('COMPLETED');
    expect(await processJob(job.id)).toBe(false);expect(f.refresh).not.toHaveBeenCalled();
    expect((await db.setting.findUniqueOrThrow({where:{key:`whatsapp-contacts:${f.sender.id}`}})).value).toEqual(f.cache);
  });
});
