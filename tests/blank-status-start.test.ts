import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {db} from '@/lib/db';
import {assignLead,dispatchMessage,drainJobs,processPendingRecipientChange,synchronizeSheet,writebackLead} from '@/lib/engine';
import {simpleAction} from '@/lib/simple';
import {purgeCompletedLead} from '@/lib/temporary-leads';
import type {SheetProvider,SourceRow} from '@/lib/google';
import type {WhatsAppProvider} from '@/lib/whatsapp';
import {clearTestModels} from './database-fixture';

beforeEach(async()=>{
  await clearTestModels(['FeedbackToken','Feedback','Followup','Message','Assignment','Lead','RuleRecipient','DistributionRule','SheetAccess','SyncLog','Sheet','Employee','AuthSession','ResetToken','User','Sender','GoogleCredential','Job','AuditLog','Setting','RateLimit']);
  await db.organization.upsert({where:{id:'legacy'},create:{id:'legacy',name:'Start blank rows tests'},update:{}});
  await db.setting.create({data:{key:'feedback:remoteRequired',value:false}});
});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();});
afterAll(()=>db.$disconnect());

function gate(){let open!:()=>void;const promise=new Promise<void>(resolve=>{open=resolve;});return {promise,open};}
async function fixture(initialStatus=''){
  const admin=await db.user.create({data:{organizationId:'legacy',name:'Owner',role:'SUPER_ADMIN',passwordHash:'unused'}});
  const sender=await db.sender.create({data:{organizationId:'legacy',name:'Selected WhatsApp',provider:'WEB',status:'CONNECTED'}});
  const people=[{name:'First selected recipient',phone:'+919876543211',leadCount:2},{name:'Second selected recipient',phone:'120363123456789012@g.us',leadCount:1}];
  const employees=await Promise.all(people.map(person=>db.employee.create({data:{organizationId:'legacy',name:person.name,phone:person.phone,projects:[]}})));
  const notifications={executiveNotificationPhone:'+919876543218',notificationPhone:'+919876543219'};
  const sheet=await db.sheet.create({data:{organizationId:'legacy',name:'Source leads',project:'Project',spreadsheetId:crypto.randomUUID(),connectionType:'SIMPLE_APPS_SCRIPT',columnMapping:{customerName:'Name',mobile:'Phone'},rule:{create:{enabled:true,mode:'BATCH',senderId:sender.id,template:'Lead',...notifications,recipients:{create:[1,0].map(index=>({employeeId:employees[index].id,position:index,weight:people[index].leadCount}))}}}}});
  const rows:SourceRow[]=Array.from({length:4},(_,index)=>({stableId:`lead-${index}`,row:index+2,values:{customerName:`Customer ${index}`,mobile:`+91980000000${index}`,sentStatus:initialStatus,sharedTo:initialStatus?'Earlier recipient':''}}));
  const source:SheetProvider={
    read:vi.fn(async()=>rows),
    write:vi.fn(async(_sheet,id,_metadata,values)=>{Object.assign(rows.find(row=>row.stableId===id)!.values,values);}),
  };
  await synchronizeSheet(sheet.id,source,{queueAssignments:false,refreshQueued:false});
  const leads=await db.lead.findMany({where:{sheetId:sheet.id},orderBy:{sourceRow:'asc'}});
  const setEnabled=(enabled:boolean)=>simpleAction(['sheets',sheet.id,'pause'],'PUT',new Request('http://localhost/api/simple',{method:'PUT',body:JSON.stringify({enabled})}),admin,source);
  const apply=()=>processPendingRecipientChange(sheet.id,source);
  const queued=()=>db.message.findMany({where:{lead:{sheetId:sheet.id},status:'QUEUED'},include:{lead:true},orderBy:{lead:{sourceRow:'asc'}}});
  const assign=async(index=0)=>{await assignLead(leads[index].id);return db.message.findFirstOrThrow({where:{leadId:leads[index].id,status:'QUEUED'}});};
  const send=vi.fn<WhatsAppProvider['sendMessage']>(async()=>({id:`accepted-${crypto.randomUUID()}`,status:'SUBMITTED'}));
  const whatsapp={sendMessage:send} as never;
  vi.mocked(source.read).mockClear();vi.mocked(source.write).mockClear();
  return {admin,sender,people,employees,notifications,sheet,rows,source,leads,setEnabled,apply,queued,assign,send,whatsapp};
}
const assignQueued=()=>drainJobs(30,0,undefined,()=>true,['ASSIGN']);

describe('Start/Resume uses current sheet Sent Status',()=>{
  it('reopens a blank row with a stale active failed assignment and sends it to the saved recipient',async()=>{
    const f=await fixture(),old=await f.assign();
    await db.message.update({where:{id:old.id},data:{status:'FAILED',uncertain:false,failureReason:'Confirmed provider rejection'}});
    await f.setEnabled(false);
    expect(await f.setEnabled(true)).toMatchObject({enabled:true,pending:true});
    expect(f.source.read).not.toHaveBeenCalled();
    expect(await f.apply()).toBe(true);await assignQueued();
    const messages=await f.queued();
    expect(messages).toHaveLength(4);
    expect(messages[0]).toMatchObject({leadId:f.leads[0].id,recipient:f.people[0].phone});
    expect(await db.assignment.findUniqueOrThrow({where:{id:old.assignmentId}})).toMatchObject({active:false});
    await dispatchMessage(messages[0].id,f.whatsapp,f.source);await writebackLead(messages[0].leadId,f.source);
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.rows[0].values).toMatchObject({sentStatus:'Sent',sharedTo:f.people[0].name});
  });

  it('rechecks imported Sent rows on Start and sends only the row whose Sent Status was cleared',async()=>{
    const f=await fixture('Sent');
    await f.setEnabled(false);f.rows[0].values.sentStatus='';f.rows[0].values.sharedTo='';
    expect(await f.setEnabled(true)).toMatchObject({enabled:true,pending:true});
    expect(await f.apply()).toBe(true);await assignQueued();
    const messages=await f.queued();
    expect(messages).toEqual([expect.objectContaining({leadId:f.leads[0].id,recipient:f.people[0].phone})]);
    await dispatchMessage(messages[0].id,f.whatsapp,f.source);
    expect(f.send).toHaveBeenCalledOnce();
    expect(await db.message.count({where:{leadId:{in:f.leads.slice(1).map(lead=>lead.id)}}})).toBe(0);
  });

  it('starts a new delivery cycle after a confirmed Sent cell is cleared and preserves saved recipient counts and notifications',async()=>{
    const f=await fixture(),old=await f.assign();
    await dispatchMessage(old.id,f.whatsapp,f.source);await writebackLead(old.leadId,f.source);
    expect(f.rows[0].values.sentStatus).toBe('Sent');
    await f.setEnabled(false);f.rows[0].values.sentStatus='';f.rows[0].values.sharedTo='';
    await f.setEnabled(true);expect(await f.apply()).toBe(true);await assignQueued();
    const messages=await f.queued();
    expect(messages.map(message=>message.recipient)).toEqual([f.people[0].phone,f.people[0].phone,f.people[1].phone,f.people[0].phone]);
    const rule=await db.distributionRule.findUniqueOrThrow({where:{sheetId:f.sheet.id},include:{recipients:{orderBy:{position:'asc'},include:{employee:true}}}});
    expect(rule).toMatchObject({enabled:true,mode:'BATCH',senderId:f.sender.id,...f.notifications});
    expect(rule.recipients.map(recipient=>({name:recipient.employee.name,phone:recipient.employee.phone,leadCount:recipient.weight}))).toEqual(f.people);
    expect(await db.assignment.findUniqueOrThrow({where:{id:old.assignmentId}})).toMatchObject({active:false});
    const next=messages[0];await dispatchMessage(next.id,f.whatsapp,f.source);await writebackLead(next.leadId,f.source);
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(await db.message.findUniqueOrThrow({where:{id:next.id}})).toMatchObject({...f.notifications,status:'SUBMITTED'});
    expect(f.rows[0].values).toMatchObject({sentStatus:'Sent',sharedTo:f.people[0].name});
  });

  it('imports newly added blank rows at Start and skips every row that is still Sent',async()=>{
    const f=await fixture('Sent');await f.setEnabled(false);
    f.rows.push({stableId:'new-first',row:6,values:{customerName:'New first lead',mobile:'+919800000005',sentStatus:' '}},{stableId:'new-second',row:7,values:{customerName:'New second lead',mobile:'+919800000006',sentStatus:''}});
    await f.setEnabled(true);expect(await f.apply()).toBe(true);await assignQueued();
    const messages=await f.queued();
    expect(messages.map(message=>message.lead.stableSourceId)).toEqual(['new-first','new-second']);
    expect(messages.map(message=>message.recipient)).toEqual([f.people[0].phone,f.people[0].phone]);
    expect(await db.message.count({where:{leadId:{in:f.leads.map(lead=>lead.id)}}})).toBe(0);
  });

  it.each(['uncertain','pending-writeback'] as const)('preserves a %s submission while restarting other blank rows',async kind=>{
    const f=await fixture(),old=await f.assign();
    const token=await db.feedbackToken.findFirstOrThrow({where:{assignmentId:old.assignmentId}});
    if(kind==='uncertain')await db.message.update({where:{id:old.id},data:{status:'FAILED',uncertain:true,lastAttemptAt:new Date()}});
    else await dispatchMessage(old.id,f.whatsapp,f.source);
    await f.setEnabled(false);await f.setEnabled(true);expect(await f.apply()).toBe(true);await assignQueued();
    expect((await f.queued()).map(message=>message.lead.stableSourceId)).toEqual(['lead-1','lead-2','lead-3']);
    expect(await db.assignment.findUniqueOrThrow({where:{id:old.assignmentId}})).toMatchObject({active:true,generation:1});
    expect(await db.feedbackToken.findUniqueOrThrow({where:{id:token.id}})).toMatchObject({revokedAt:null});
    expect(f.send).toHaveBeenCalledTimes(kind==='uncertain'?0:1);
  });

  it('accepts Start during an actual in-flight send and waits for its receipt before restarting remaining blanks',async()=>{
    const f=await fixture(),old=await f.assign(),started=gate(),submitted=gate();
    f.send.mockImplementationOnce(async()=>{started.open();await submitted.promise;return {id:'accepted-in-flight',status:'SUBMITTED'};});
    const active=dispatchMessage(old.id,f.whatsapp,f.source);
    try{
      await started.promise;await f.setEnabled(false);
      expect(await f.setEnabled(true)).toMatchObject({enabled:true,pending:true});
      expect(await f.apply()).toBe(false);
      expect(await db.message.findUniqueOrThrow({where:{id:old.id}})).toMatchObject({status:'PROCESSING',recipient:f.people[0].phone});
    }finally{submitted.open();await active;}
    await writebackLead(old.leadId,f.source);expect(await f.apply()).toBe(true);await assignQueued();
    expect((await f.queued()).map(message=>message.lead.stableSourceId)).toEqual(['lead-1','lead-2','lead-3']);
    expect(f.send).toHaveBeenCalledOnce();
    expect(await db.message.findUniqueOrThrow({where:{id:old.id}})).toMatchObject({status:'SUBMITTED'});
  });

  it('reimports a cleared blank row at Start after its completed temporary delivery was purged',async()=>{
    const f=await fixture(),old=await f.assign();
    await db.distributionRule.update({where:{sheetId:f.sheet.id},data:{executiveNotificationPhone:null,notificationPhone:null}});
    await dispatchMessage(old.id,f.whatsapp,f.source);await writebackLead(old.leadId,f.source);
    await db.job.updateMany({where:{OR:[{entityId:old.leadId,type:{in:['ASSIGN','WRITEBACK']}},{entityId:old.id,type:{in:['SEND','NOTIFY']}}]},data:{status:'COMPLETED',lockedAt:null,lockToken:null}});
    vi.stubEnv('LEAD_STORAGE_MODE','temporary');
    expect(await purgeCompletedLead(old.leadId,f.rows[0])).toBe(true);
    expect(await db.lead.findUnique({where:{id:old.leadId}})).toBeNull();
    await f.setEnabled(false);for(const row of f.rows)row.values.sentStatus='Sent';
    f.rows[0].values.sentStatus='';f.rows[0].values.sharedTo='';
    await f.setEnabled(true);expect(await f.apply()).toBe(true);await assignQueued();
    const messages=await f.queued();
    expect(messages).toEqual([expect.objectContaining({recipient:f.people[0].phone,lead:expect.objectContaining({stableSourceId:'lead-0'})})]);
    await dispatchMessage(messages[0].id,f.whatsapp,f.source);
    expect(f.send).toHaveBeenCalledTimes(2);
  });
});
