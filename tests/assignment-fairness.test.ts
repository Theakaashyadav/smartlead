import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {db} from '@/lib/db';
import {assignLead,drainJobs,synchronizeSheet,writebackLead} from '@/lib/engine';
import type {SheetProvider,SourceRow} from '@/lib/google';
import {clearTestModels} from './database-fixture';

beforeEach(async()=>{
  await clearTestModels(['FeedbackToken','Feedback','Followup','Message','Assignment','Lead','RuleRecipient','DistributionRule','SheetAccess','SyncLog','Sheet','Employee','Sender','Job','Setting']);
  await db.organization.upsert({where:{id:'legacy'},create:{id:'legacy',name:'Assignment fairness'},update:{}});
  await db.setting.create({data:{key:'feedback:remoteRequired',value:false}});
});
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();});
afterAll(()=>db.$disconnect());

describe('assignment progress during a send backlog',()=>{
  it('makes immediate delivery and notification jobs due on the worker clock',async()=>{
    const workerNow=Date.now()-1000;
    vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(workerNow);
    const sender=await db.sender.create({data:{organizationId:'legacy',name:'Clock sender',provider:'DEMO',status:'CONNECTED'}});
    const recipient=await db.employee.create({data:{organizationId:'legacy',name:'Clock recipient',phone:'+919876543211',projects:[]}});
    const sheet=await db.sheet.create({data:{organizationId:'legacy',name:'Clock sheet',project:'Sales',spreadsheetId:'clock-sheet',connectionType:'SIMPLE_APPS_SCRIPT',columnMapping:{customerName:'Name',mobile:'Phone'},rule:{create:{enabled:true,senderId:sender.id,mode:'BATCH',template:'Lead',notificationPhone:'+919876543218',recipients:{create:{employeeId:recipient.id,position:0,weight:1}}}}}});
    const rows:SourceRow[]=[{stableId:'clock-row',row:2,values:{customerName:'Clock lead',mobile:'+919800001111'}}];
    const source:SheetProvider={read:async()=>rows,write:async(_sheet,_id,_metadata,values)=>{Object.assign(rows[0].values,values);}};
    await synchronizeSheet(sheet.id,source,{refreshQueued:false});
    expect((await db.job.findFirstOrThrow({where:{type:'ASSIGN'}})).runAt.getTime()).toBeLessThanOrEqual(workerNow);
    await drainJobs(2,0,'legacy',()=>true,['ASSIGN','SEND']);
    const message=await db.message.findFirstOrThrow();
    expect(message.status).toBe('SUBMITTED');
    await writebackLead(message.leadId,source);
    expect((await db.job.findFirstOrThrow({where:{type:'NOTIFY'}})).runAt.getTime()).toBeLessThanOrEqual(workerNow);
    await drainJobs(1,0,'legacy',()=>true,['NOTIFY']);
    expect((await db.message.findUniqueOrThrow({where:{id:message.id}})).notificationStatus).toBe('SUBMITTED');
  });
  it('assigns an active sheet after three paused send retries across separate drains',async()=>{
    vi.useFakeTimers({toFake:['Date']});
    const sender=await db.sender.create({data:{organizationId:'legacy',name:'Demo sender',provider:'DEMO',status:'CONNECTED'}});
    const recipient=await db.employee.create({data:{organizationId:'legacy',name:'Selected recipient',phone:'+919876543211',projects:[]}});
    const makeSheet=(name:string,connectionType:string)=>db.sheet.create({data:{organizationId:'legacy',name,project:'Sales',spreadsheetId:name,connectionType,columnMapping:{customerName:'Name',mobile:'Phone'},rule:{create:{enabled:true,senderId:sender.id,mode:'BATCH',template:'Lead',recipients:{create:{employeeId:recipient.id,position:0,weight:1}}}}}});
    const source=(prefix:string,count:number):SheetProvider=>({read:async()=>Array.from({length:count},(_,index):SourceRow=>({stableId:`${prefix}-${index}`,row:index+2,values:{customerName:`${prefix} lead ${index}`,mobile:`+91980000${String(index).padStart(4,'0')}`}})),write:async()=>{}});
    const paused=await makeSheet('Old public sheet','SIMPLE_PUBLIC');
    await synchronizeSheet(paused.id,source('old',8),{refreshQueued:false});
    const oldLeads=await db.lead.findMany({where:{sheetId:paused.id}});
    await drainJobs(oldLeads.length,0,'legacy',()=>true,['ASSIGN']);
    await db.job.deleteMany({where:{type:'ASSIGN',entityId:{in:oldLeads.map(lead=>lead.id)}}});
    await db.distributionRule.update({where:{sheetId:paused.id},data:{enabled:false}});
    await db.job.updateMany({where:{type:'SEND'},data:{runAt:new Date(Date.now()-10000),error:'Automatic sending is paused'}});
    const active=await makeSheet('New Apps Script sheet','SIMPLE_APPS_SCRIPT');
    await synchronizeSheet(active.id,source('new',2),{refreshQueued:false});
    const activeAssignments=()=>db.assignment.count({where:{lead:{sheetId:active.id}}});
    for(let index=0;index<3;index++){
      expect(await drainJobs(1,0,'legacy',()=>true,['ASSIGN','SEND'])).toBe(1);
      expect(await activeAssignments()).toBe(0);
      // Simulate a slow hosting round: old retries become due again before
      // the next one-job drain, so the SEND backlog remains continuous.
      vi.setSystemTime(Date.now()+60001);
    }
    expect(await db.job.count({where:{type:'SEND',status:'PENDING',runAt:{lte:new Date()}}})).toBe(8);
    expect(await drainJobs(1,0,'legacy',()=>true,['ASSIGN','SEND'])).toBe(1);
    expect(await activeAssignments()).toBe(1);
    expect(await db.message.count({where:{lead:{sheetId:active.id},status:'QUEUED'}})).toBe(1);
    // The assignment resets the reservation, allowing SEND its next turn.
    await drainJobs(1,0,'legacy',()=>true,['ASSIGN','SEND']);
    expect(await activeAssignments()).toBe(1);
    expect(await db.message.count({where:{lead:{sheetId:active.id},status:'SUBMITTED'}})).toBe(1);
    expect(await db.job.count({where:{type:'SEND',entityId:{in:(await db.message.findMany({where:{lead:{sheetId:paused.id}},select:{id:true}})).map(message=>message.id)},status:'PENDING'}})).toBe(8);
    await drainJobs(30,0,'legacy',()=>true,['ASSIGN','SEND']);
    expect(await activeAssignments()).toBe(2);
    expect(await db.message.count({where:{lead:{sheetId:active.id},status:'SUBMITTED'}})).toBe(2);
    expect(await db.message.count({where:{lead:{sheetId:paused.id},status:'SUBMITTED'}})).toBe(0);

    // A continuous stream of fresh messages must also leave a retry turn.
    const pausedIds=(await db.message.findMany({where:{lead:{sheetId:paused.id}},select:{id:true}})).map(message=>message.id);
    await db.job.updateMany({where:{type:'SEND',entityId:{in:pausedIds}},data:{runAt:new Date(0)}});
    await drainJobs(1,0,'legacy',()=>true,['SEND']);
    await synchronizeSheet(active.id,source('new',7),{refreshQueued:false});
    const newLeads=await db.lead.findMany({where:{sheetId:active.id,assignments:{none:{}}}});
    for(const lead of newLeads)await assignLead(lead.id);
    for(let index=0;index<4;index++)await drainJobs(1,0,'legacy',()=>true,['SEND']);
    expect(await db.message.count({where:{lead:{sheetId:active.id},status:'SUBMITTED'}})).toBe(6);
    expect(await db.message.count({where:{lead:{sheetId:active.id},status:'QUEUED'}})).toBe(1);
    const deferred=await db.job.count({where:{type:'SEND',entityId:{in:pausedIds},runAt:{gt:new Date()}}});
    await drainJobs(1,0,'legacy',()=>true,['SEND']);
    expect(await db.job.count({where:{type:'SEND',entityId:{in:pausedIds},runAt:{gt:new Date()}}})).toBe(deferred+1);
    expect(await db.message.count({where:{lead:{sheetId:active.id},status:'QUEUED'}})).toBe(1);
  });
});
