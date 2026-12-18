import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {db} from '@/lib/db';
import {assignLead,dispatchMessage,drainJobs,processJob,processPendingRecipientChange,synchronizeSheet,writebackLead} from '@/lib/engine';
import {simpleAction} from '@/lib/simple';
import {getFeedbackAccess} from '@/lib/engine';
import {decrypt,hash} from '@/lib/security';
import {purgeCompletedLead} from '@/lib/temporary-leads';
import type {SheetProvider,SourceRow} from '@/lib/google';
import type {WhatsAppProvider} from '@/lib/whatsapp';
import {clearTestModels} from './database-fixture';

beforeEach(async()=>{
  await clearTestModels(['FeedbackToken','Feedback','Followup','Message','Assignment','Lead','RuleRecipient','DistributionRule','SheetAccess','SyncLog','Sheet','Employee','AuthSession','ResetToken','User','Sender','GoogleCredential','Job','AuditLog','Setting','RateLimit']);
  await db.organization.upsert({where:{id:'legacy'},create:{id:'legacy',name:'Immediate save tests'},update:{}});
  await db.setting.create({data:{key:'feedback:remoteRequired',value:false}});
});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();});
afterAll(()=>db.$disconnect());

function gate(){let open!:()=>void;const promise=new Promise<void>(resolve=>{open=resolve;});return {promise,open};}
async function fixture(){
  const admin=await db.user.create({data:{organizationId:'legacy',name:'Owner',role:'SUPER_ADMIN',passwordHash:'unused'}});
  const sender=await db.sender.create({data:{organizationId:'legacy',name:'WhatsApp',provider:'WEB',status:'CONNECTED'}});
  const employee=await db.employee.create({data:{organizationId:'legacy',name:'Original recipient',phone:'+919876543211',projects:[]}});
  const sheet=await db.sheet.create({data:{organizationId:'legacy',name:'Leads',project:'Project',spreadsheetId:crypto.randomUUID(),connectionType:'SIMPLE_APPS_SCRIPT',columnMapping:{customerName:'Name',mobile:'Phone'},rule:{create:{enabled:true,mode:'BATCH',senderId:sender.id,template:'Lead',recipients:{create:{employeeId:employee.id,position:0,weight:1}}}}}});
  const rows:SourceRow[]=[
    {stableId:'first',row:2,values:{customerName:'First lead',mobile:'+919800000001',sentStatus:''}},
    {stableId:'second',row:3,values:{customerName:'Second lead',mobile:'+919800000002',sentStatus:''}},
  ];
  const source:SheetProvider={
    read:vi.fn(async()=>rows),
    write:vi.fn(async(_sheet,id,_metadata,values)=>{Object.assign(rows.find(row=>row.stableId===id)!.values,values);}),
  };
  await synchronizeSheet(sheet.id,source,{queueAssignments:false,refreshQueued:false});
  const leads=await db.lead.findMany({where:{sheetId:sheet.id},orderBy:{sourceRow:'asc'}});
  const next={name:'New recipient',phone:'+919876543212',leadCount:1};
  const alternate={name:'Latest recipient',phone:'+919876543213',leadCount:2};
  const select=(recipients=[next])=>simpleAction(['sheets',sheet.id,'recipients'],'PUT',new Request('http://localhost/api/simple',{method:'PUT',body:JSON.stringify({recipients})}),admin,source);
  const apply=()=>processPendingRecipientChange(sheet.id,source);
  const state=()=>simpleAction(['state'],'GET',new Request('http://localhost'),admin) as Promise<any>;
  const assign=async(index=0)=>{await assignLead(leads[index].id);return db.message.findFirstOrThrow({where:{leadId:leads[index].id,status:'QUEUED'},orderBy:{queuedAt:'desc'}});};
  vi.mocked(source.read).mockClear();vi.mocked(source.write).mockClear();
  return {admin,sender,employee,sheet,rows,source,leads,next,alternate,select,apply,state,assign};
}
const pendingKey=(id:string)=>`simple:recipient-change:${id}`;

describe('immediate recipient selection saving',()=>{
  it('saves and displays the desired selection without reading the sheet or changing the active rule',async()=>{
    const f=await fixture();
    vi.mocked(f.source.read).mockImplementation(async()=>{throw new Error('A recipient save must not read the source');});
    expect(await f.select()).toMatchObject({saved:true,started:true,pending:true});
    expect(f.source.read).not.toHaveBeenCalled();expect(f.source.write).not.toHaveBeenCalled();
    const pending=await db.setting.findUniqueOrThrow({where:{key:pendingKey(f.sheet.id)}});
    expect(pending.value).toMatchObject({senderId:f.sender.id,recipients:[f.next],enabled:true});
    expect(await db.ruleRecipient.findFirstOrThrow({where:{rule:{sheetId:f.sheet.id}}})).toMatchObject({employeeId:f.employee.id});
    expect((await f.state()).sheets[0]).toMatchObject({recipients:[f.next],recipientChangePending:true});
    expect(await db.job.findMany({where:{type:'RECIPIENTS',entityId:f.sheet.id,status:'PENDING'}})).toHaveLength(1);
  });

  it('keeps an actual in-flight submission and feedback identity intact, then uses the new recipient for the next lead',async()=>{
    const f=await fixture(),old=await f.assign();
    const token=decrypt(old.encryptedBody).match(/\/f\/([\w-]+)/)![1];
    const submitted=gate(),started=gate();
    const send=vi.fn<WhatsAppProvider['sendMessage']>(async()=>{started.open();await submitted.promise;return {id:'accepted-original',status:'SUBMITTED'};});
    const active=dispatchMessage(old.id,{sendMessage:send} as never,f.source);
    try{
      await started.promise;
      expect(await f.select()).toMatchObject({saved:true,pending:true});
      expect(await f.apply()).toBe(false);
      expect(await db.message.findUniqueOrThrow({where:{id:old.id}})).toMatchObject({status:'PROCESSING',recipient:f.employee.phone});
      expect(await db.assignment.findUniqueOrThrow({where:{id:old.assignmentId}})).toMatchObject({active:true,generation:1});
      expect(await db.feedbackToken.findUniqueOrThrow({where:{tokenHash:hash(token)}})).toMatchObject({revokedAt:null});
      expect((await f.state()).sheets[0].recipients).toEqual([f.next]);
    }finally{submitted.open();await active;}
    await writebackLead(old.leadId,f.source);
    expect(await f.apply()).toBe(true);
    expect(send).toHaveBeenCalledOnce();expect(send).toHaveBeenCalledWith(expect.objectContaining({to:f.employee.phone}));
    expect(await getFeedbackAccess(token)).toMatchObject({assignmentId:old.assignmentId});
    const next=await f.assign(1);expect(next.recipient).toBe(f.next.phone);
    expect(await db.message.findUniqueOrThrow({where:{id:old.id}})).toMatchObject({status:'SUBMITTED',recipient:f.employee.phone});
  });

  it('waits behind an actual claimed writeback without rejecting the save or revoking its feedback token',async()=>{
    const f=await fixture(),old=await f.assign();
    await dispatchMessage(old.id,{sendMessage:vi.fn(async()=>({id:'accepted-before-writeback',status:'SUBMITTED'}))} as never,f.source);
    const token=await db.feedbackToken.findFirstOrThrow({where:{assignmentId:old.assignmentId}});
    const job=await db.job.findFirstOrThrow({where:{type:'WRITEBACK',entityId:old.leadId,status:'PENDING'}});
    const written=gate(),started=gate();
    vi.mocked(f.source.write).mockImplementationOnce(async(_sheet,id,_metadata,values)=>{started.open();await written.promise;Object.assign(f.rows.find(row=>row.stableId===id)!.values,values);});
    const active=processJob(job.id,undefined,undefined,f.source);
    try{
      await started.promise;
      await expect(f.select()).resolves.toMatchObject({saved:true,pending:true});
      expect(await f.apply()).toBe(false);
      expect(await db.feedbackToken.findUniqueOrThrow({where:{id:token.id}})).toMatchObject({revokedAt:null});
      expect(await db.assignment.findUniqueOrThrow({where:{id:old.assignmentId}})).toMatchObject({active:true,generation:1});
    }finally{written.open();await active;}
    expect(await f.apply()).toBe(true);
    expect(f.rows[0].values).toMatchObject({sentStatus:'Sent',sharedTo:f.employee.name});
    expect((await f.assign(1)).recipient).toBe(f.next.phone);
    expect(await db.assignment.findUniqueOrThrow({where:{id:old.assignmentId}})).toMatchObject({active:true,generation:1});
  });

  it('accepts a save during background synchronization and applies it after that read finishes',async()=>{
    const f=await fixture(),read=gate(),started=gate();
    const job=await db.job.create({data:{organizationId:'legacy',type:'SYNC',entityId:f.sheet.id,key:'sync-in-progress'}});
    vi.mocked(f.source.read).mockImplementationOnce(async()=>{started.open();await read.promise;return f.rows;});
    const active=processJob(job.id,undefined,undefined,f.source);
    try{
      await started.promise;
      await expect(f.select()).resolves.toMatchObject({saved:true,pending:true});
      expect(await f.apply()).toBe(false);
      expect(await db.ruleRecipient.findFirstOrThrow({where:{rule:{sheetId:f.sheet.id}}})).toMatchObject({employeeId:f.employee.id});
    }finally{read.open();await active;}
    expect(await f.apply()).toBe(true);
    expect((await f.assign()).recipient).toBe(f.next.phone);
  });

  it('defers a new writeback claim while recipients are applying, then writes the original receipt unchanged',async()=>{
    const f=await fixture(),old=await f.assign();
    const send=vi.fn<WhatsAppProvider['sendMessage']>(async()=>({id:'accepted-before-apply',status:'SUBMITTED'}));
    await dispatchMessage(old.id,{sendMessage:send} as never,f.source);
    const writeback=await db.job.findFirstOrThrow({where:{type:'WRITEBACK',entityId:old.leadId,status:'PENDING'}});
    await f.select();
    const read=gate(),started=gate();
    vi.mocked(f.source.read).mockImplementationOnce(async()=>{started.open();await read.promise;return f.rows;});
    const applying=f.apply();
    try{
      await started.promise;
      expect(await processJob(writeback.id,undefined,undefined,f.source)).toBe(false);
      expect(f.source.write).not.toHaveBeenCalled();
      expect(await db.job.findUniqueOrThrow({where:{id:writeback.id}})).toMatchObject({status:'PENDING',attempts:0});
    }finally{read.open();await applying;}
    await db.job.update({where:{id:writeback.id},data:{runAt:new Date(0)}});
    expect(await processJob(writeback.id,undefined,undefined,f.source)).toBe(true);
    expect(f.rows[0].values).toMatchObject({sentStatus:'Sent',sharedTo:f.employee.name});
    expect(await db.assignment.findUniqueOrThrow({where:{id:old.assignmentId}})).toMatchObject({active:true,generation:1});
    expect(send).toHaveBeenCalledOnce();
    expect((await f.assign(1)).recipient).toBe(f.next.phone);
  });

  it('makes the latest save win when an older application is reading the source',async()=>{
    const f=await fixture(),read=gate(),started=gate();
    await f.select();
    const first=await db.setting.findUniqueOrThrow({where:{key:pendingKey(f.sheet.id)}});
    vi.mocked(f.source.read).mockImplementationOnce(async()=>{started.open();await read.promise;return f.rows;});
    const applying=f.apply();
    try{
      await started.promise;await f.select([f.alternate]);
      const latest=await db.setting.findUniqueOrThrow({where:{key:pendingKey(f.sheet.id)}});
      expect((latest.value as any).revision).not.toBe((first.value as any).revision);
      expect((await f.state()).sheets[0]).toMatchObject({recipients:[f.alternate],recipientChangePending:true});
    }finally{read.open();await applying;}
    expect(await db.ruleRecipient.findFirstOrThrow({where:{rule:{sheetId:f.sheet.id}}})).toMatchObject({employeeId:f.employee.id});
    expect(await db.setting.findUniqueOrThrow({where:{key:pendingKey(f.sheet.id)}})).toMatchObject({value:expect.objectContaining({recipients:[f.alternate]})});
    expect(await f.apply()).toBe(true);
    expect((await f.assign()).recipient).toBe(f.alternate.phone);
    expect(await db.setting.findUnique({where:{key:pendingKey(f.sheet.id)}})).toBeNull();
  });

  it('honors a pause made while a pending recipient application is reading the source',async()=>{
    const f=await fixture(),read=gate(),started=gate();
    await f.select();
    vi.mocked(f.source.read).mockImplementationOnce(async()=>{started.open();await read.promise;return f.rows;});
    const applying=f.apply();
    try{
      await started.promise;
      await simpleAction(['sheets',f.sheet.id,'pause'],'PUT',new Request('http://localhost',{method:'PUT',body:JSON.stringify({enabled:false})}),f.admin);
      expect((await f.state()).sheets[0]).toMatchObject({enabled:false,recipients:[f.next]});
    }finally{read.open();await applying;}
    expect(await f.apply()).toBe(true);
    expect(await db.distributionRule.findUniqueOrThrow({where:{sheetId:f.sheet.id}})).toMatchObject({enabled:false});
    expect(await db.ruleRecipient.findFirstOrThrow({where:{rule:{sheetId:f.sheet.id}},include:{employee:true}})).toMatchObject({employee:{phone:f.next.phone}});
    expect(await db.message.count()).toBe(0);
  });

  it('does not apply an external read after its job claim has been revoked',async()=>{
    const f=await fixture(),read=gate(),started=gate();
    await f.select();
    const job=await db.job.findFirstOrThrow({where:{type:'RECIPIENTS',entityId:f.sheet.id,status:'PENDING'}});
    vi.mocked(f.source.read).mockImplementationOnce(async()=>{started.open();await read.promise;return f.rows;});
    const applying=f.apply();
    try{
      await started.promise;
      await db.job.update({where:{id:job.id},data:{status:'PENDING',lockToken:null,lockedAt:null,runAt:new Date(0)}});
    }finally{read.open();await applying;}
    expect(await db.ruleRecipient.findFirstOrThrow({where:{rule:{sheetId:f.sheet.id}}})).toMatchObject({employeeId:f.employee.id});
    expect(await db.setting.findUniqueOrThrow({where:{key:pendingKey(f.sheet.id)}})).toMatchObject({value:expect.objectContaining({recipients:[f.next]})});
    expect(await db.job.findUniqueOrThrow({where:{id:job.id}})).toMatchObject({status:'PENDING',lockToken:null});
    expect(await f.apply()).toBe(true);
    expect((await f.assign()).recipient).toBe(f.next.phone);
  });

  it('does not recreate a deleted connection when a pending source read completes late',async()=>{
    const f=await fixture(),read=gate(),started=gate();
    await f.select();
    vi.mocked(f.source.read).mockImplementationOnce(async()=>{started.open();await read.promise;return f.rows;});
    const applying=f.apply();
    try{
      await started.promise;
      expect(await simpleAction(['sheets',f.sheet.id],'DELETE',new Request('http://localhost',{method:'DELETE'}),f.admin)).toEqual({deleted:true});
    }finally{read.open();await applying;}
    expect(await db.sheet.findUnique({where:{id:f.sheet.id}})).toBeNull();
    expect(await db.lead.count()).toBe(0);expect(await db.message.count()).toBe(0);
    expect(await db.job.count({where:{entityId:f.sheet.id,type:'RECIPIENTS'}})).toBe(0);
    expect(await db.setting.findUnique({where:{key:pendingKey(f.sheet.id)}})).toBeNull();
    expect(f.source.write).not.toHaveBeenCalled();
  });

  it.each(['uncertain','submitted-writeback','feedback-writeback'] as const)('preserves a %s lead while updating eligible unsent leads',async kind=>{
    const f=await fixture(),old=await f.assign();
    const token=await db.feedbackToken.findFirstOrThrow({where:{assignmentId:old.assignmentId}});
    if(kind==='uncertain')await db.message.update({where:{id:old.id},data:{status:'FAILED',uncertain:true,lastAttemptAt:new Date()}});
    if(kind==='submitted-writeback'){
      await db.message.update({where:{id:old.id},data:{status:'SUBMITTED',submittedAt:new Date(),uncertain:false}});
      await db.lead.update({where:{id:old.leadId},data:{writebackStatus:'PENDING'}});
    }
    if(kind==='feedback-writeback'){
      await db.feedback.create({data:{leadId:old.leadId,assignmentId:old.assignmentId,employeeId:f.employee.id,status:'Interested',remarks:'Preserve this saved feedback'}});
      await db.lead.update({where:{id:old.leadId},data:{writebackStatus:'ERROR',lastFeedback:'Preserve this saved feedback'}});
    }
    await f.select();expect(await f.apply()).toBe(true);
    expect(await db.assignment.findUniqueOrThrow({where:{id:old.assignmentId}})).toMatchObject({active:true,generation:1});
    expect(await db.feedbackToken.findUniqueOrThrow({where:{id:token.id}})).toMatchObject({revokedAt:null});
    expect(await db.job.count({where:{type:'ASSIGN',entityId:old.leadId,status:'PENDING'}})).toBe(0);
    expect((await f.assign(1)).recipient).toBe(f.next.phone);
  });

  it('does not let late temporary cleanup remove a lead reopened by a saved selection',async()=>{
    const f=await fixture(),old=await f.assign();
    const send=vi.fn<WhatsAppProvider['sendMessage']>(async()=>({id:'accepted-before-reopen',status:'SUBMITTED'}));
    await dispatchMessage(old.id,{sendMessage:send} as never,f.source);
    await writebackLead(old.leadId,f.source);
    await db.job.updateMany({where:{OR:[{entityId:old.leadId,type:{in:['ASSIGN','WRITEBACK']}},{entityId:old.id,type:{in:['SEND','NOTIFY']}}]},data:{status:'COMPLETED',lockedAt:null,lockToken:null}});
    expect(await db.lead.findUniqueOrThrow({where:{id:old.leadId}})).toMatchObject({writebackStatus:'SYNCED',managedSnapshot:expect.objectContaining({sentStatus:'Sent'})});
    const staleSentRow=structuredClone(f.rows[0]);
    vi.stubEnv('LEAD_STORAGE_MODE','temporary');
    f.rows[0].values.sentStatus='';f.rows[0].values.sharedTo='';
    await f.select();
    expect(await purgeCompletedLead(old.leadId,staleSentRow)).toBe(false);
    expect(await db.lead.findUnique({where:{id:old.leadId}})).not.toBeNull();
    expect(await f.apply()).toBe(true);
    expect(await purgeCompletedLead(old.leadId,staleSentRow)).toBe(false);
    const reopened=await f.assign();
    expect(reopened.recipient).toBe(f.next.phone);
    expect(await db.assignment.findUniqueOrThrow({where:{id:old.assignmentId}})).toMatchObject({active:false});
    expect(send).toHaveBeenCalledOnce();
  });

  it('defers gated work without attempts and lets another sheet proceed',async()=>{
    const f=await fixture(),old=await f.assign();await f.select();
    expect(await assignLead(f.leads[1].id)).toMatchObject({assigned:false});
    expect(await db.assignment.count({where:{leadId:f.leads[1].id,active:true}})).toBe(0);
    const assign=await db.job.create({data:{organizationId:'legacy',type:'ASSIGN',entityId:f.leads[1].id,key:'gated-assign',runAt:new Date(0)}});
    const sync=await db.job.create({data:{organizationId:'legacy',type:'SYNC',entityId:f.sheet.id,key:'gated-sync',runAt:new Date(0)}});
    const send=await db.job.findFirstOrThrow({where:{type:'SEND',entityId:old.id}});
    for(const job of [assign,sync,send]){
      expect(await processJob(job.id,undefined,undefined,f.source)).toBe(false);
      const deferred=await db.job.findUniqueOrThrow({where:{id:job.id}});
      expect(deferred).toMatchObject({status:'PENDING',attempts:0,lockToken:null});
      expect(deferred.runAt.getTime()).toBeGreaterThan(Date.now()-25);
    }
    expect(f.source.read).not.toHaveBeenCalled();expect(f.source.write).not.toHaveBeenCalled();
    const other=await db.sheet.create({data:{organizationId:'legacy',name:'Other sheet',project:'Other',spreadsheetId:crypto.randomUUID(),connectionType:'DEMO',columnMapping:{},rule:{create:{enabled:true,mode:'BATCH',senderId:f.sender.id,template:'Lead',recipients:{create:{employeeId:f.employee.id,weight:1}}}}}});
    const lead=await db.lead.create({data:{sheetId:other.id,stableSourceId:'other',sourceFingerprint:'other',sourceRow:2,customerName:'Other lead',mobile:'+919800000003',project:'Other'}});
    const available=await db.job.create({data:{organizationId:'legacy',type:'ASSIGN',entityId:lead.id,key:'other-sheet-assign',runAt:new Date(0)}});
    await drainJobs(5,0,undefined,()=>true,['ASSIGN']);
    expect(await db.job.findUniqueOrThrow({where:{id:available.id}})).toMatchObject({status:'COMPLETED'});
    expect(await db.assignment.count({where:{leadId:lead.id,active:true}})).toBe(1);
    expect(await db.assignment.count({where:{leadId:f.leads[1].id,active:true}})).toBe(0);
  });
});
