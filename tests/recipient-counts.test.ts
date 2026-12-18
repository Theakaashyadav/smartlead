import {afterAll,beforeEach,describe,expect,it,vi} from 'vitest';
import {db} from '@/lib/db';
import {assignLead,dispatchMessage,processPendingRecipientChange,synchronizeSheet,writebackLead} from '@/lib/engine';
import {simpleAction} from '@/lib/simple';
import {dispatchLeadSentNotification} from '@/lib/lead-sent-notifications';
import {clearTestModels} from './database-fixture';
import type {SheetProvider,SourceRow} from '@/lib/google';

beforeEach(async()=>{
  await clearTestModels(['FeedbackToken','Feedback','Followup','Message','Assignment','Lead','RuleRecipient','DistributionRule','SheetAccess','SyncLog','Sheet','Employee','AuthSession','User','Sender','Job','AuditLog','Setting']);
  await db.organization.upsert({where:{id:'legacy'},create:{id:'legacy',name:'Count tests'},update:{}});
  await db.setting.create({data:{key:'feedback:remoteRequired',value:false}});
});
afterAll(()=>db.$disconnect());
async function fixture(){
  const admin=await db.user.create({data:{organizationId:'legacy',name:'Admin',email:'counts@test.invalid',passwordHash:'unused',role:'SUPER_ADMIN'}});
  const sender=await db.sender.create({data:{organizationId:'legacy',name:'WhatsApp',provider:'WEB',status:'CONNECTED'}});
  const sheet=await db.sheet.create({data:{organizationId:'legacy',name:'Leads',project:'Project',spreadsheetId:'counts-test-source',connectionType:'SIMPLE_APPS_SCRIPT',columnMapping:{customerName:'Name',mobile:'Phone'},rule:{create:{enabled:false,senderId:sender.id,template:'Lead'}}}});
  const people=[{name:'First person',phone:'+919876543210',leadCount:2},{name:'Second person',phone:'+919876543211',leadCount:1}];
  const rows:SourceRow[]=Array.from({length:6},(_,index)=>({stableId:`lead-${index}`,row:index+2,values:{customerName:`Customer ${index}`,mobile:`+91980000000${index}`}}));
  const source:SheetProvider={read:vi.fn(async()=>rows),write:vi.fn(async(_sheet,id,_metadata,values)=>{Object.assign(rows.find(row=>row.stableId===id)!.values,values);})};
  const select=async(recipients:unknown,notifications:{executiveNotificationPhone?:string;notificationPhone?:string}={})=>{
    const saved=await simpleAction(['sheets',sheet.id,'recipients'],'PUT',new Request('http://localhost/api/simple',{method:'PUT',body:JSON.stringify({recipients,...notifications})}),admin,source);
    await processPendingRecipientChange(sheet.id,source);
    return saved;
  };
  await synchronizeSheet(sheet.id,source);
  const leads=await db.lead.findMany({where:{sheetId:sheet.id},orderBy:{sourceRow:'asc'}});
  const queued=()=>db.message.findMany({where:{lead:{sheetId:sheet.id},status:'QUEUED'},orderBy:{lead:{sourceRow:'asc'}}});
  return {admin,sheet,people,select,leads,queued,source};
}
describe('per-recipient lead counts',()=>{
  it('round-trips contact and group recipients and sends both notifications to groups',async()=>{
    const f=await fixture();
    const group={name:'Sales team',phone:'120363123456789012@g.us',leadCount:1};
    const notifications={executiveNotificationPhone:'919876543210-1234567890@g.us',notificationPhone:'120363987654321012@g.us'};
    await f.select([f.people[0],group],notifications);
    for(const lead of f.leads)await assignLead(lead.id);
    const messages=await f.queued();
    expect(messages.map(message=>message.recipient)).toEqual([f.people[0].phone,f.people[0].phone,group.phone,f.people[0].phone,f.people[0].phone,group.phone]);
    const state=await simpleAction(['state'],'GET',new Request('http://localhost'),f.admin) as any;
    expect(state.sheets[0]).toMatchObject({...notifications,recipients:[f.people[0],group]});
    const send=vi.fn(async(_input:{to:string})=>({id:`group-message-${crypto.randomUUID()}`,status:'SUBMITTED' as const}));
    const provider={sendMessage:send} as never;
    await dispatchMessage(messages[2].id,provider,f.source);
    await writebackLead(messages[2].leadId,f.source);
    await dispatchLeadSentNotification(messages[2].id,provider);
    expect(send.mock.calls.map(([input])=>input.to)).toEqual([group.phone,notifications.executiveNotificationPhone,notifications.notificationPhone]);
    expect(f.source.write).toHaveBeenCalledWith(expect.anything(),expect.anything(),null,expect.objectContaining({sentStatus:'Sent',sharedTo:group.name}));
    expect(await db.message.findUniqueOrThrow({where:{id:messages[2].id}})).toMatchObject({notificationStatus:'SUBMITTED',executiveNotificationStatus:'SUBMITTED',notificationName:group.name});
  });
  it('rejects duplicate groups and a notification group also selected for leads',async()=>{
    const f=await fixture();const group={name:'Sales team',phone:'120363123456789012@g.us'};
    await expect(f.select([group,group])).rejects.toThrow('only once');
    await expect(f.select([group],{executiveNotificationPhone:group.phone})).rejects.toThrow('separately');
    await expect(f.select([group],{notificationPhone:group.phone})).rejects.toThrow('separately');
    expect((await db.distributionRule.findUniqueOrThrow({where:{sheetId:f.sheet.id}})).enabled).toBe(false);
    expect(await db.message.count()).toBe(0);
  });
  it('saves 2:1 and restarts from the first unsent row on an unchanged save',async()=>{
    const f=await fixture();await f.select(f.people);
    for(const lead of f.leads.slice(0,2))await assignLead(lead.id);
    const before=await db.distributionRule.findUniqueOrThrow({where:{sheetId:f.sheet.id}});expect(before.cursor).toBe(2);
    await simpleAction(['sheets',f.sheet.id,'pause'],'PUT',new Request('http://localhost',{method:'PUT',body:JSON.stringify({enabled:false})}),f.admin);
    await f.select(f.people);expect((await db.distributionRule.findUniqueOrThrow({where:{sheetId:f.sheet.id}})).cursor).toBe(0);
    for(const lead of f.leads)await assignLead(lead.id);
    const [a,b]=f.people.map(p=>p.phone);expect((await f.queued()).map(m=>m.recipient)).toEqual([a,a,b,a,a,b]);
    const state=await simpleAction(['state'],'GET',new Request('http://localhost'),f.admin) as any;
    expect(state.sheets[0].recipients).toEqual(f.people);
  });
  it('applies changed counts to unsent leads while preserving a confirmed send and preventing its reassignment',async()=>{
    const f=await fixture();await f.select(f.people);for(const lead of f.leads)await assignLead(lead.id);
    const first=(await f.queued())[0];const send=vi.fn(async()=>({id:'confirmed-count-message',status:'SUBMITTED' as const}));
    await dispatchMessage(first.id,{sendMessage:send} as never);
    await writebackLead(first.leadId,f.source);
    const changed=[{...f.people[0],leadCount:1},{...f.people[1],leadCount:2}];await f.select(changed);
    expect(await assignLead(f.leads[0].id)).toMatchObject({assigned:false,reason:'Already sent'});
    for(const lead of f.leads.slice(1))await assignLead(lead.id);
    const [a,b]=f.people.map(p=>p.phone);expect((await f.queued()).map(m=>m.recipient)).toEqual([a,b,b,a,b]);
    expect((await db.message.findUniqueOrThrow({where:{id:first.id}})).status).toBe('SUBMITTED');expect(send).toHaveBeenCalledOnce();
  });
  it('keeps older recipient requests compatible by assigning one lead per turn',async()=>{
    const f=await fixture();await f.select(f.people.map(({leadCount:_,...person})=>person));for(const lead of f.leads)await assignLead(lead.id);
    const [a,b]=f.people.map(p=>p.phone);expect((await f.queued()).map(m=>m.recipient)).toEqual([a,b,a,b,a,b]);
  });
  it.each([0,-1,1.5,1001,'2',null])('rejects invalid count %j without starting sending',async leadCount=>{
    const f=await fixture();await expect(f.select([{...f.people[0],leadCount}])).rejects.toThrow();
    expect((await db.distributionRule.findUniqueOrThrow({where:{sheetId:f.sheet.id}})).enabled).toBe(false);expect(await db.message.count()).toBe(0);
  });
});
