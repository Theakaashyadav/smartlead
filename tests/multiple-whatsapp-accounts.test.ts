import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {db} from '@/lib/db';
import {simpleAction} from '@/lib/simple';
import {singleSimpleSender} from '@/lib/simple-accounts';
import {assignLead,dispatchMessage,processPendingRecipientChange} from '@/lib/engine';
import {dispatchTestLeadFlow} from '@/lib/test-lead-flow';
import {DemoWhatsAppProvider,type WhatsAppProvider} from '@/lib/whatsapp';
import {SIMPLE_TEMPLATE} from '@/lib/simple-shared';
import type {SheetProvider,SourceRow} from '@/lib/google';
import {clearTestModels} from './database-fixture';

beforeEach(async()=>{
  await clearTestModels(['FeedbackToken','Feedback','Followup','Message','Assignment','Lead','RuleRecipient','DistributionRule','SheetAccess','SyncLog','Sheet','Employee','AuthSession','ResetToken','User','Sender','GoogleCredential','Job','AuditLog','Setting','RateLimit']);
  await db.organization.upsert({where:{id:'legacy'},create:{id:'legacy',name:'Multiple accounts'},update:{}});
  await db.setting.create({data:{key:'feedback:remoteRequired',value:false}});
});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();});
afterAll(()=>db.$disconnect());

async function fixture(){
  const user=await db.user.create({data:{organizationId:'legacy',name:'Owner',role:'SUPER_ADMIN',passwordHash:'unused'}});
  const first=await db.sender.create({data:{organizationId:'legacy',name:'Sales',provider:'WEB',status:'CONNECTED',phone:'+919876543211',createdAt:new Date(1000)}});
  const second=await db.sender.create({data:{organizationId:'legacy',name:'Support',provider:'WEB',status:'CONNECTED',phone:'+919876543212',createdAt:new Date(2000)}});
  const other=await db.organization.create({data:{name:'Another business'}});
  const foreign=await db.sender.create({data:{organizationId:other.id,name:'Private account',provider:'WEB',status:'CONNECTED'}});
  const call=(path:string,method='GET',body?:unknown,query='')=>simpleAction(path.split('/'),method,new Request(`http://localhost/api/simple/${path}${query}`,{method,...(body===undefined?{}:{body:JSON.stringify(body)})}),user);
  const sheet=async(senderId?:string)=>db.sheet.create({data:{organizationId:'legacy',name:'Leads',project:'Project',spreadsheetId:crypto.randomUUID(),connectionType:'SIMPLE_PUBLIC',sendFeedbackLink:false,columnMapping:{customerName:'Name',mobile:'Phone'},rule:{create:{mode:'BATCH',enabled:false,senderId,template:SIMPLE_TEMPLATE}}}});
  const rows:SourceRow[]=[{stableId:'one',row:2,values:{customerName:'Customer One',mobile:'+919800000001'}},{stableId:'two',row:3,values:{customerName:'Customer Two',mobile:'+919800000002'}}];
  const provider:SheetProvider={read:vi.fn(async()=>rows),write:vi.fn(async()=>{})};
  const recipients=[{name:'Sales recipient',phone:'+919876543219',leadCount:1}];
  const save=async(sheetId:string,senderId?:string)=>{
    const saved=await simpleAction(['sheets',sheetId,'recipients'],'PUT',new Request('http://localhost',{method:'PUT',body:JSON.stringify({senderId,recipients})}),user,provider);
    await processPendingRecipientChange(sheetId,provider);
    return saved;
  };
  return {user,first,second,foreign,call,sheet,rows,provider,recipients,save};
}

describe('multiple WhatsApp accounts',()=>{
  it('lists only the organisation accounts and creates another account without a running worker',async()=>{
    const f=await fixture();
    const initial=await f.call('state') as any;
    expect(initial.accounts.map((account:any)=>account.id)).toEqual([f.first.id,f.second.id]);
    expect(initial.account.id).toBe(f.first.id);
    const result=await f.call('whatsapp/accounts','POST',{name:'  Regional sales  ',organizationId:f.foreign.organizationId}) as any;
    expect(result.account).toMatchObject({name:'Regional sales',status:'DISCONNECTED',phone:null,qrCode:null});
    expect(result.accounts).toHaveLength(3);
    expect(await db.sender.findUniqueOrThrow({where:{id:result.account.id}})).toMatchObject({organizationId:f.user.organizationId,provider:'WEB'});
    expect(await db.job.count({where:{entityId:result.account.id}})).toBe(0);
    expect(JSON.stringify(result)).not.toContain(f.foreign.id);
    expect(JSON.stringify(result)).not.toContain('encryptedCredentials');
    await expect(f.call('whatsapp/accounts','POST',{name:'   '})).rejects.toThrow();
  });

  it('reports and controls the chosen account without changing another account',async()=>{
    const f=await fixture();
    await db.sender.update({where:{id:f.second.id},data:{status:'DISCONNECTED'}});
    await db.setting.create({data:{key:'simple:worker',value:{at:Date.now(),ready:true}}});
    expect(await f.call('whatsapp/status','GET',undefined,`?accountId=${f.second.id}`)).toMatchObject({account:{id:f.second.id,status:'DISCONNECTED'},accounts:expect.arrayContaining([expect.objectContaining({id:f.first.id,status:'CONNECTED'})])});
    expect(await f.call('whatsapp/connect','POST',{accountId:f.second.id})).toMatchObject({account:{id:f.second.id,status:'CONNECTING'}});
    expect(await db.job.findMany({where:{type:'CONNECT'}})).toEqual([expect.objectContaining({entityId:f.second.id})]);
    await f.call('whatsapp/disconnect','POST',{accountId:f.first.id});
    expect(await db.sender.findUniqueOrThrow({where:{id:f.first.id}})).toMatchObject({status:'DISCONNECTING'});
    expect(await db.sender.findUniqueOrThrow({where:{id:f.second.id}})).toMatchObject({status:'CONNECTING'});
    expect(await db.job.findFirstOrThrow({where:{type:'CONNECT',entityId:f.second.id}})).toMatchObject({status:'PENDING'});
    expect(await db.job.findMany({where:{type:'DISCONNECT'}})).toEqual([expect.objectContaining({entityId:f.first.id})]);
  });

  it('keeps contacts and refresh jobs separate for each selected account',async()=>{
    const f=await fixture();
    const firstCache={contacts:[{name:'Sales contact',phone:'+919876543215'}],updatedAt:'2026-01-01T00:00:00.000Z'};
    const secondCache={contacts:[{name:'Support group',phone:'120363123456@g.us',kind:'group'}],updatedAt:'2026-01-02T00:00:00.000Z'};
    for(const [account,cache] of [[f.first,firstCache],[f.second,secondCache]] as const)await db.setting.create({data:{key:`whatsapp-contacts:${account.id}`,value:cache}});
    expect(await f.call('contacts','GET',undefined,`?accountId=${f.first.id}`)).toEqual(firstCache);
    expect(await f.call('contacts','GET',undefined,`?accountId=${f.second.id}`)).toEqual(secondCache);
    await f.call('contacts/refresh','POST',{accountId:f.second.id});
    expect(await db.job.findMany({where:{type:'CONTACTS'}})).toEqual([expect.objectContaining({entityId:f.second.id})]);
    await expect(f.call('contacts')).rejects.toMatchObject({status:409,code:'WHATSAPP_ACCOUNT_REQUIRED'});
    await expect(f.call('contacts/refresh','POST')).rejects.toMatchObject({status:409,code:'WHATSAPP_ACCOUNT_REQUIRED'});
    await expect(f.call('whatsapp/connect','POST')).rejects.toMatchObject({status:409,code:'WHATSAPP_ACCOUNT_REQUIRED'});
    await expect(f.call('whatsapp/disconnect','POST')).rejects.toMatchObject({status:409,code:'WHATSAPP_ACCOUNT_REQUIRED'});
  });

  it('rejects another organisation account in status, commands, contacts and recipient saves',async()=>{
    const f=await fixture(),sheet=await f.sheet();
    for(const route of ['whatsapp/status','contacts'])await expect(f.call(route,'GET',undefined,`?accountId=${f.foreign.id}`)).rejects.toMatchObject({status:404});
    for(const route of ['whatsapp/connect','whatsapp/disconnect','contacts/refresh'])await expect(f.call(route,'POST',{accountId:f.foreign.id})).rejects.toMatchObject({status:404});
    await expect(f.save(sheet.id,f.foreign.id)).rejects.toMatchObject({status:404});
    expect(f.provider.read).not.toHaveBeenCalled();
    expect(await db.job.count()).toBe(0);
    expect(await db.sender.findUniqueOrThrow({where:{id:f.foreign.id}})).toMatchObject({status:'CONNECTED'});
    await expect(simpleAction(['whatsapp','accounts'],'POST',new Request('http://localhost',{method:'POST',body:JSON.stringify({name:'Forbidden'})}),{...f.user,role:'EXECUTIVE'})).rejects.toMatchObject({status:403});
  });

  it('requires selection for an unassigned sheet and preserves its saved sender on later saves',async()=>{
    const f=await fixture(),sheet=await f.sheet();
    expect(await singleSimpleSender(f.user.organizationId)).toBeNull();
    await expect(f.save(sheet.id)).rejects.toMatchObject({code:'WHATSAPP_ACCOUNT_REQUIRED'});
    await f.save(sheet.id,f.second.id);await f.save(sheet.id);
    expect(await db.distributionRule.findUniqueOrThrow({where:{sheetId:sheet.id}})).toMatchObject({senderId:f.second.id,enabled:true});
    const state=await f.call('state') as any;
    expect(state.sheets).toEqual([expect.objectContaining({id:sheet.id,senderId:f.second.id,sender:expect.objectContaining({id:f.second.id,name:'Support'})})]);
    await db.sender.update({where:{id:f.second.id},data:{status:'DISCONNECTED'}});
    await expect(f.save(sheet.id)).rejects.toMatchObject({status:409});
    await f.call(`sheets/${sheet.id}/pause`,'PUT',{enabled:false});
    await expect(f.call(`sheets/${sheet.id}/pause`,'PUT',{enabled:true})).rejects.toMatchObject({status:409});
    expect(await db.distributionRule.findUniqueOrThrow({where:{sheetId:sheet.id}})).toMatchObject({senderId:f.second.id,enabled:false});
  });

  it('routes sheets independently and replaces only unsent messages when their sender changes',async()=>{
    const f=await fixture(),sheet=await f.sheet();
    await f.save(sheet.id,f.second.id);
    const leads=await db.lead.findMany({where:{sheetId:sheet.id},orderBy:{sourceRow:'asc'}});
    for(const lead of leads)await assignLead(lead.id);
    const firstMessage=await db.message.findFirstOrThrow({where:{leadId:leads[0].id,status:'QUEUED'}});
    const secondMessage=await db.message.findFirstOrThrow({where:{leadId:leads[1].id,status:'QUEUED'}});
    expect([firstMessage.senderId,secondMessage.senderId]).toEqual([f.second.id,f.second.id]);
    await dispatchMessage(firstMessage.id,new DemoWhatsAppProvider(f.second));
    f.rows[0].values.sentStatus='Sent';
    await f.save(sheet.id,f.first.id);await assignLead(leads[1].id);
    expect(await db.message.findUniqueOrThrow({where:{id:firstMessage.id}})).toMatchObject({senderId:f.second.id,status:'SUBMITTED'});
    expect(await db.message.findUniqueOrThrow({where:{id:secondMessage.id}})).toMatchObject({senderId:f.second.id,status:'CANCELLED'});
    expect(await db.message.findMany({where:{leadId:leads[1].id,status:'QUEUED'}})).toEqual([expect.objectContaining({senderId:f.first.id})]);
    const otherSheet=await f.sheet();await f.save(otherSheet.id,f.second.id);
    expect(await db.distributionRule.findUniqueOrThrow({where:{sheetId:sheet.id}})).toMatchObject({senderId:f.first.id});
    expect(await db.distributionRule.findUniqueOrThrow({where:{sheetId:otherSheet.id}})).toMatchObject({senderId:f.second.id});
  });

  it('can resume an existing simulated sender in demo mode without accepting it as a new WEB account',async()=>{
    const f=await fixture();
    const demo=await db.sender.create({data:{organizationId:f.user.organizationId,name:'Simulated WhatsApp',provider:'DEMO',status:'CONNECTED'}});
    const sheet=await f.sheet(demo.id);
    const employee=await db.employee.create({data:{organizationId:f.user.organizationId,name:'Demo recipient',phone:'+919876543218',projects:[]}});
    const rule=await db.distributionRule.findUniqueOrThrow({where:{sheetId:sheet.id}});
    await db.ruleRecipient.create({data:{ruleId:rule.id,employeeId:employee.id}});
    expect(await f.call(`sheets/${sheet.id}/pause`,'PUT',{enabled:true})).toEqual({enabled:true});
    expect(await db.distributionRule.findUniqueOrThrow({where:{id:rule.id}})).toMatchObject({enabled:true,senderId:demo.id});
    await expect(f.save(sheet.id,demo.id)).rejects.toMatchObject({status:404});
    vi.stubEnv('DEMO_MODE','false');
    await expect(f.call(`sheets/${sheet.id}/pause`,'PUT',{enabled:true})).rejects.toMatchObject({status:404});
  });

  it('uses the chosen account for test leads and includes it in request idempotence',async()=>{
    const f=await fixture();
    const input={requestId:crypto.randomUUID(),senderId:f.second.id,recipients:f.recipients,executiveNotificationPhone:'+919876543216',notificationPhone:'+919876543217'};
    const run=await f.call('test-flow','POST',input) as {id:string};
    const record=await db.setting.findUniqueOrThrow({where:{key:`test-lead-flow:${f.user.organizationId}:${run.id}`}});
    expect(record.value).toMatchObject({senderId:f.second.id});
    await f.call('test-flow','POST',input);
    await expect(f.call('test-flow','POST',{...input,senderId:f.first.id})).rejects.toMatchObject({status:409});
    await expect(f.call('test-flow','POST',{...input,requestId:crypto.randomUUID(),senderId:f.foreign.id})).rejects.toMatchObject({status:404});
    const send=vi.fn<WhatsAppProvider['sendMessage']>(async()=>({id:crypto.randomUUID(),status:'SUBMITTED'}));
    await dispatchTestLeadFlow(run.id,f.user.organizationId,{sendMessage:send} as unknown as WhatsAppProvider);
    expect(send).toHaveBeenCalledTimes(3);
    expect(await db.job.count({where:{type:'TEST_FLOW'}})).toBe(1);
    const withoutSender={...input,requestId:crypto.randomUUID(),senderId:undefined};
    await expect(f.call('test-flow','POST',withoutSender)).rejects.toMatchObject({code:'WHATSAPP_ACCOUNT_REQUIRED'});
  });

  it('keeps an older test request on its original sender after another account is added',async()=>{
    const f=await fixture();await db.sender.delete({where:{id:f.second.id}});
    const input={requestId:crypto.randomUUID(),recipients:f.recipients,executiveNotificationPhone:'+919876543216',notificationPhone:'+919876543217'};
    await f.call('test-flow','POST',input);
    await f.call('whatsapp/accounts','POST',{name:'Additional WhatsApp'});
    expect(await f.call('test-flow','POST',input)).toMatchObject({id:input.requestId,status:'QUEUED'});
    const record=await db.setting.findUniqueOrThrow({where:{key:`test-lead-flow:${f.user.organizationId}:${input.requestId}`}});
    expect(record.value).toMatchObject({senderId:f.first.id});
    expect(await db.job.count({where:{type:'TEST_FLOW'}})).toBe(1);
  });
});
