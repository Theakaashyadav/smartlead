import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {db} from '@/lib/db';
import {decrypt,encrypt} from '@/lib/security';
import {assertFollowupSubmission,dispatchFollowupMessage,maintainWhatsAppFollowups,receiveFollowupMessage,whatsappFollowupAction} from '@/lib/whatsapp-followup';
import type {FollowupConfig,FollowupConversationDetail,FollowupRule,FollowupState,IncomingWhatsAppMessage} from '@/lib/whatsapp-followup-shared';
import {UncertainDelivery,type SendInput,type WhatsAppProvider} from '@/lib/whatsapp';
import {clearTestModels} from './database-fixture';

const start=new Date('2026-12-04T12:00:00.000Z').getTime();
let now=start;
const advance=(milliseconds=1000)=>{now+=milliseconds;vi.setSystemTime(now);return now;};

beforeEach(async()=>{
  vi.useFakeTimers({toFake:['Date']});now=start;vi.setSystemTime(now);
  await clearTestModels(['WhatsAppAdContext','WhatsAppFollowupIncoming','WhatsAppFollowupMessage','WhatsAppFollowupConversation','WhatsAppFollowupRule','FeedbackToken','Feedback','Followup','Message','Assignment','Lead','RuleRecipient','DistributionRule','SheetAccess','SyncLog','Sheet','Employee','AuthSession','ResetToken','User','Sender','GoogleCredential','Job','AuditLog','Setting','RateLimit']);
  await db.organization.upsert({where:{id:'legacy'},create:{id:'legacy',name:'Follow-up tests'},update:{}});
});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();vi.useRealTimers();});
afterAll(()=>db.$disconnect());

async function fixture(overrides:Partial<FollowupConfig>={},active=true){
  const user=await db.user.create({data:{organizationId:'legacy',name:'Owner',role:'SUPER_ADMIN',passwordHash:'unused'}});
  const sender=await db.sender.create({data:{organizationId:user.organizationId,name:'Ad enquiries',provider:'WEB',status:'CONNECTED',phone:'+919876543210'}});
  const otherOrganization=await db.organization.create({data:{name:'Other organisation'}});
  const foreignUser=await db.user.create({data:{organizationId:otherOrganization.id,name:'Other owner',role:'SUPER_ADMIN',passwordHash:'unused'}});
  const foreignSender=await db.sender.create({data:{organizationId:otherOrganization.id,name:'Other WhatsApp',provider:'WEB',status:'CONNECTED'}});
  const config:FollowupConfig={accountId:sender.id,name:'Property enquiries',triggerMessage:'Thank you for your property enquiry with Sunrise Residences!',fallbackProject:'Fallback project',greeting:'Hello {name}, welcome to {project}.',completionMessage:'Thanks {name}; our team will contact you.',questions:[{id:'budget',text:'What is your budget?'},{id:'city',text:'Which city are you looking in?'}],sendTiming:'AFTER_ANSWERS',recipients:[{name:'Sales A',phone:'+919876543219',leadCount:2},{name:'Sales B',phone:'+919876543218',leadCount:1}],executiveNotificationPhone:'+919876543216',notificationPhone:'+919876543217',adMappings:[{match:'ad-42',project:'Sunrise Residences'}],reminderAfterMinutes:5,maxReminders:0,...overrides};
  async function call<T=unknown>(path:string[],method='GET',body?:unknown,actor=user,query=''):Promise<T>{
    return await whatsappFollowupAction(path,method,new Request(`http://localhost/api/simple/whatsapp-followups${query}`,{method,...(body===undefined?{}:{body:JSON.stringify(body)})}),actor) as T;
  }
  const rule=await call<FollowupRule>([],'POST',config);
  await db.setting.create({data:{key:'simple:worker',value:{at:Date.now(),ready:true}}});
  const activate=async(enabled=true)=>{await db.setting.update({where:{key:'simple:worker'},data:{value:{at:Date.now(),ready:true}}});return call<FollowupRule>([rule.id,'enabled'],'PUT',{enabled});};
  if(active)await activate();
  const event=(values:Partial<IncomingWhatsAppMessage>={}):IncomingWhatsAppMessage=>({accountId:sender.id,messageId:crypto.randomUUID(),from:'+919800000001',name:'Yash Patne',body:'Hello! Can I get more information?',timestamp:Date.now(),receivedAt:Date.now(),hasMedia:false,ad:{id:'ad-42',title:'Instagram ad',sourceUrl:'https://www.instagram.com/p/ad-42/'},triggerMessage:Object.hasOwn(values,'ad')&&!values.ad?undefined:config.triggerMessage,...values});
  const incoming=async(values:Partial<IncomingWhatsAppMessage>={})=>{const value=event(values);await receiveFollowupMessage(value);return value;};
  const conversation=async(phone='+919800000001')=>db.whatsAppFollowupConversation.findFirstOrThrow({where:{ruleId:rule.id,phone},orderBy:{startedAt:'desc'}});
  const detail=async(id:string)=>call<FollowupConversationDetail>(['conversations',id]);
  const sent:SendInput[]=[];
  const sendMessage=vi.fn<WhatsAppProvider['sendMessage']>(async input=>{
    expect(input.purpose).toBe('WHATSAPP_FOLLOWUP');
    expect(input.messageId).toBeTruthy();
    await assertFollowupSubmission(input.messageId!,sender.id,input.followupClaimToken);
    sent.push({...input});return {id:`receipt-${crypto.randomUUID()}`,status:'SUBMITTED'};
  });
  const provider={sendMessage} as unknown as WhatsAppProvider;
  const outgoing=async(kind:string,conversationId?:string,index?:number)=>db.whatsAppFollowupMessage.findFirstOrThrow({where:{conversationId:conversationId||(await conversation()).id,kind,...(index===undefined?{}:{questionIndex:index})},orderBy:{createdAt:'desc'}});
  const dispatch=async(kind:string,conversationId?:string,index?:number)=>{
    const saved=await outgoing(kind,conversationId,index);advance();
    await dispatchFollowupMessage(saved.id,user.organizationId,provider);
    return db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:saved.id}});
  };
  const askFirst=async(phone='+919800000001')=>{
    advance();await incoming({from:phone});const lead=await conversation(phone);
    await dispatch('GREETING',lead.id);await dispatch('QUESTION',lead.id,0);return lead;
  };
  const reply=async(body:string,phone='+919800000001',values:Partial<IncomingWhatsAppMessage>={})=>{advance();return incoming({from:phone,body,ad:undefined,...values});};
  return {user,sender,foreignUser,foreignSender,config,rule,call,activate,event,incoming,conversation,detail,sent,sendMessage,provider,outgoing,dispatch,askFirst,reply};
}

// Maintenance pages through durable conversations. Two ticks cover a cursor
// left at the previous page without assuming test-created identifiers sort last.
const maintain=async()=>{await maintainWhatsAppFollowups();await maintainWhatsAppFollowups();};
const choiceQuestions=[{id:'budget',text:'What is your budget?',options:['Under 50 lakh','50–75 lakh','Above 75 lakh']},{id:'city',text:'Which city are you looking in?'}];

describe('separate receiving and sharing WhatsApp accounts',()=>{
  async function dualFixture(overrides:Partial<FollowupConfig>={}){
    const f=await fixture(overrides,false);
    const sharing=await db.sender.create({data:{organizationId:f.user.organizationId,name:'Lead sharing',provider:'WEB',status:'CONNECTED',phone:'+919876542994'}});
    await f.call([f.rule.id],'PUT',{...f.config,sharingAccountId:sharing.id});await f.activate();
    const shared:Array<{accountId:string;input:SendInput}>=[];
    const providerFor=(accountId:string)=>({sendMessage:async(input:SendInput)=>{
      await assertFollowupSubmission(input.messageId!,accountId,input.followupClaimToken);
      shared.push({accountId,input});return {id:`shared-${crypto.randomUUID()}`,status:'SUBMITTED'};
    }}) as unknown as WhatsAppProvider;
    const dispatchVia=async(kind:string,accountId=sharing.id,conversationId?:string)=>{
      const message=await f.outgoing(kind,conversationId);advance();
      await dispatchFollowupMessage(message.id,f.user.organizationId,providerFor(accountId));
      return db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:message.id}});
    };
    return {...f,sharing,shared,providerFor,dispatchVia};
  }

  it('keeps questions, poll answers, reminders and thanks on the receiving account and shares through the other account',async()=>{
    const f=await dualFixture({questions:choiceQuestions,maxReminders:1});const lead=await f.askFirst();const poll=await f.outgoing('QUESTION',lead.id,0);
    expect(lead.senderId).toBe(f.sender.id);expect(poll.senderId).toBe(f.sender.id);
    expect(await f.detail(lead.id)).toMatchObject({accountId:f.sender.id,sharingAccountId:f.sharing.id});
    await f.reply('',undefined,{accountId:f.sharing.id,choice:{messageId:poll.providerMessageId!,option:'Under 50 lakh'}});
    expect((await f.conversation()).answers).toEqual([]);
    await f.reply('Unsure');expect((await f.outgoing('CLARIFICATION')).senderId).toBe(f.sender.id);
    advance(5*60000+1);await maintain();expect((await f.outgoing('REMINDER')).senderId).toBe(f.sender.id);
    await f.reply('',undefined,{choice:{messageId:poll.providerMessageId!,option:'Under 50 lakh'}});
    await f.dispatch('QUESTION',lead.id,1);await f.reply('Noida');
    const thanks=await f.outgoing('THANKS'),shared=await f.outgoing('LEAD');
    expect(thanks.senderId).toBe(f.sender.id);expect(shared.senderId).toBe(f.sharing.id);
    await f.dispatch('THANKS');
    await expect(f.dispatchVia('LEAD',f.sender.id)).rejects.toMatchObject({code:'WORK_CANCELLED'});
    expect(f.shared).toEqual([]);
    await f.dispatchVia('LEAD');await f.dispatchVia('EXECUTIVE');await f.dispatchVia('OWNER');
    expect(f.shared.map(sent=>[sent.accountId,sent.input.to])).toEqual([[f.sharing.id,'+919876543219'],[f.sharing.id,'+919876543216'],[f.sharing.id,'+919876543217']]);
    expect(f.shared[0].input.body).toContain('Under 50 lakh');expect(f.shared[0].input.body).toContain('Noida');
    expect(await f.conversation()).toMatchObject({senderId:f.sender.id,status:'COMPLETED',forwardStatus:'SUBMITTED'});
  });

  it('continues customer questions during a sharing outage and forwards ready leads even if receiving later disconnects',async()=>{
    const f=await dualFixture({questions:[{id:'city',text:'Which city?'}]});advance();await f.incoming();const lead=await f.conversation();
    await db.sender.update({where:{id:f.sharing.id},data:{status:'DISCONNECTED'}});
    await f.dispatch('GREETING');await f.dispatch('QUESTION',lead.id,0);await f.reply('Noida');await f.dispatch('THANKS');
    await expect(f.dispatchVia('LEAD')).rejects.toMatchObject({code:'DISCONNECTED'});
    expect(await f.outgoing('LEAD')).toMatchObject({senderId:f.sharing.id,status:'QUEUED'});expect(f.shared).toEqual([]);
    await db.sender.update({where:{id:f.sharing.id},data:{status:'CONNECTED'}});
    await db.sender.update({where:{id:f.sender.id},data:{status:'DISCONNECTED'}});
    await f.dispatchVia('LEAD');await f.dispatchVia('EXECUTIVE');await f.dispatchVia('OWNER');
    expect(f.shared).toHaveLength(3);expect(await f.conversation()).toMatchObject({forwardStatus:'SUBMITTED'});
  });

  it('uses the selected sharing account for immediate leads and rechecks its connection at the final send guard',async()=>{
    const f=await dualFixture({sendTiming:'IMMEDIATE'});advance();await f.incoming();const message=await f.outgoing('LEAD');
    expect((await db.whatsAppFollowupMessage.findMany()).map(row=>row.senderId)).toEqual([f.sharing.id,f.sharing.id,f.sharing.id]);
    const interrupted={sendMessage:async(input:SendInput)=>{
      await db.sender.update({where:{id:f.sharing.id},data:{status:'DISCONNECTED'}});
      await assertFollowupSubmission(input.messageId!,f.sharing.id,input.followupClaimToken);
      throw new Error('A disconnected sharing account must never send');
    }} as unknown as WhatsAppProvider;
    await expect(dispatchFollowupMessage(message.id,f.user.organizationId,interrupted)).rejects.toMatchObject({code:'DISCONNECTED'});
    expect(await f.outgoing('LEAD')).toMatchObject({status:'QUEUED'});
    await db.sender.update({where:{id:f.sharing.id},data:{status:'CONNECTED'}});await f.dispatchVia('LEAD');
    expect(await f.conversation()).toMatchObject({status:'COMPLETED',forwardStatus:'SUBMITTED',answers:[]});
  });

  it('validates both accounts and requires both connected for activation while retaining the legacy same-account default',async()=>{
    const f=await fixture({},false);expect(f.rule.sharingAccountId).toBe(f.sender.id);
    const sharing=await db.sender.create({data:{organizationId:f.user.organizationId,name:'Sharing',provider:'WEB',status:'DISCONNECTED'}});
    const meta=await db.sender.create({data:{organizationId:f.user.organizationId,name:'Cloud API',provider:'META',status:'CONNECTED'}});
    for(const sharingAccountId of ['missing',f.foreignSender.id,meta.id])await expect(f.call([f.rule.id],'PUT',{...f.config,sharingAccountId})).rejects.toMatchObject({status:404});
    await expect(f.call([],'POST',{...f.config,triggerMessage:'A unique other enquiry',sharingAccountId:f.foreignSender.id})).rejects.toMatchObject({status:404});
    await expect(f.call([f.rule.id],'PUT',{...f.config,sharingAccountId:''})).rejects.toMatchObject({name:'ZodError'});
    await f.call([f.rule.id],'PUT',{...f.config,sharingAccountId:sharing.id});
    await expect(f.activate()).rejects.toMatchObject({status:409});
    await db.sender.update({where:{id:sharing.id},data:{status:'CONNECTED'}});await db.sender.update({where:{id:f.sender.id},data:{status:'DISCONNECTED'}});
    await expect(f.activate()).rejects.toMatchObject({status:409});
    await db.sender.update({where:{id:f.sender.id},data:{status:'CONNECTED'}});await expect(f.activate()).resolves.toMatchObject({enabled:true,sharingAccountId:sharing.id});
    await db.whatsAppFollowupRule.update({where:{id:f.rule.id},data:{config:f.config}});
    expect((await f.call<FollowupState>([])).rules[0].sharingAccountId).toBe(f.sender.id);
    advance();await f.incoming();expect((await f.outgoing('GREETING')).senderId).toBe(f.sender.id);
  });

  it('preserves an old lead’s sharing account when future leads switch accounts or an older editor omits the field',async()=>{
    const f=await dualFixture({questions:[{id:'city',text:'Which city?'}]});const previous=await f.askFirst();
    const changed=await db.sender.create({data:{organizationId:f.user.organizationId,name:'New sharing',provider:'WEB',status:'CONNECTED'}});
    await f.call([f.rule.id],'PUT',{...f.config,sharingAccountId:changed.id});
    await expect(f.call([f.rule.id],'PUT',{...f.config,name:'Older editor save'})).resolves.toMatchObject({sharingAccountId:changed.id});
    await f.reply('Noida');expect((await f.outgoing('LEAD',previous.id)).senderId).toBe(f.sharing.id);
    await f.dispatchVia('LEAD',f.sharing.id,previous.id);
    await f.askFirst('+919800000002');await f.reply('Delhi','+919800000002');const next=await f.conversation('+919800000002');
    expect((await f.outgoing('LEAD',next.id)).senderId).toBe(changed.id);await f.dispatchVia('LEAD',changed.id,next.id);
    expect(await f.detail(previous.id)).toMatchObject({sharingAccountId:f.sharing.id});expect(await f.detail(next.id)).toMatchObject({sharingAccountId:changed.id});
  });
});

describe('sharing timing and optional questionnaires',()=>{
  it('accepts immediate flows without questionnaire fields and ignores hidden invalid drafts',async()=>{
    const f=await fixture({},false);
    const immediate=await f.call<FollowupRule>([f.rule.id],'PUT',{...f.config,sendTiming:'IMMEDIATE',questions:undefined,greeting:undefined,completionMessage:undefined});
    expect(immediate).toMatchObject({sendTiming:'IMMEDIATE',questions:[],greeting:'',completionMessage:'',maxReminders:0});
    const created=await f.call<FollowupRule>([],'POST',{...f.config,triggerMessage:'Another unique automatic greeting',sendTiming:'IMMEDIATE',questions:[{id:'',text:'',options:['STOP']}],greeting:{invalid:true},completionMessage:'x'.repeat(2500),maxReminders:2,reminderAfterMinutes:0});
    expect(created).toMatchObject({questions:[],greeting:'',completionMessage:'',maxReminders:0,reminderAfterMinutes:30});
    for(const questions of [undefined,[]])await expect(f.call([f.rule.id],'PUT',{...f.config,sendTiming:'AFTER_ANSWERS',questions})).rejects.toMatchObject({name:'ZodError'});
    await expect(f.call([f.rule.id],'PUT',{...f.config,sendTiming:'AFTER_ANSWERS',greeting:''})).rejects.toMatchObject({name:'ZodError'});
    await expect(f.call([f.rule.id],'PUT',{...f.config,sendTiming:'AFTER_ANSWERS'})).resolves.toMatchObject({questions:f.config.questions});
  });

  it('completes immediate leads without customer messages, forwards once, and never schedules reminders',async()=>{
    const f=await fixture({sendTiming:'IMMEDIATE',questions:[],greeting:'',maxReminders:2});advance();
    const original=await f.incoming();const lead=await f.conversation();
    expect(lead).toMatchObject({status:'COMPLETED',questionIndex:0,answers:[],forwardStatus:'QUEUED',completedAt:expect.any(Date),config:{questions:[],greeting:'',completionMessage:'',maxReminders:0}});
    expect((await f.detail(lead.id)).questions).toEqual([]);
    const outbox=await db.whatsAppFollowupMessage.findMany({where:{conversationId:lead.id}});
    expect(outbox.map(message=>message.kind).sort()).toEqual(['EXECUTIVE','LEAD','OWNER']);
    await receiveFollowupMessage(original);await f.reply('Just adding a detail');
    expect(await db.whatsAppFollowupConversation.count()).toBe(1);
    expect(await db.whatsAppFollowupMessage.count()).toBe(3);
    await expect(f.dispatch('OWNER')).rejects.toMatchObject({code:'PAUSED'});
    await f.dispatch('LEAD');await f.dispatch('EXECUTIVE');await f.dispatch('OWNER');
    expect(f.sent.map(message=>message.to)).toEqual(['+919876543219','+919876543216','+919876543217']);
    expect(f.sent[0].body).toContain('Name: *Yash Patne*');expect(f.sent[0].body).not.toContain('Hello! Can I get more information?');
    advance(6*60000);await maintain();
    expect(await db.whatsAppFollowupMessage.count()).toBe(3);
    expect(await f.conversation()).toMatchObject({status:'COMPLETED',forwardStatus:'SUBMITTED',answers:[]});
    advance(25*60*60000);await f.incoming();
    expect(await db.whatsAppFollowupConversation.count()).toBe(2);
    expect(await f.conversation()).toMatchObject({status:'COMPLETED',answers:[]});
  });

  it('applies immediate mode to new leads after editing without replacing an existing questionnaire snapshot',async()=>{
    const f=await fixture();const previous=await f.askFirst();const savedConfig=previous.config;
    await f.call([f.rule.id],'PUT',{...f.config,sendTiming:'IMMEDIATE',questions:[]});
    await f.reply('70 lakh');await f.dispatch('QUESTION',previous.id,1);await f.reply('Noida');
    expect(await f.conversation()).toMatchObject({config:savedConfig,status:'COMPLETED',questionIndex:2,answers:[expect.objectContaining({answer:'70 lakh'}),expect.objectContaining({answer:'Noida'})]});
    await f.incoming({from:'+919800000002'});
    const direct=await f.conversation('+919800000002');
    expect(direct).toMatchObject({status:'COMPLETED',config:{questions:[],sendTiming:'IMMEDIATE'},answers:[]});
    expect((await db.whatsAppFollowupMessage.findMany({where:{conversationId:direct.id}})).map(message=>message.kind).sort()).toEqual(['EXECUTIVE','LEAD','OWNER']);
  });

  it('normalizes legacy immediate rules for new leads while retaining old immediate conversation questions',async()=>{
    const f=await fixture({questions:choiceQuestions});const previous=await f.askFirst();const poll=await f.outgoing('QUESTION',previous.id,0);
    const legacyConfig={...(previous.config as Record<string,unknown>),sendTiming:'IMMEDIATE'};
    await db.whatsAppFollowupRule.update({where:{id:f.rule.id},data:{config:legacyConfig}});
    await db.whatsAppFollowupConversation.update({where:{id:previous.id},data:{config:legacyConfig,forwardStatus:'SUBMITTED',recipient:{name:'Sales A',phone:'+919876543219'}}});
    const state=await f.call<FollowupState>([]);
    expect(state.rules[0]).toMatchObject({sendTiming:'IMMEDIATE',questions:[],greeting:'',maxReminders:0});
    expect(state.conversations[0].questions).toHaveLength(2);
    await f.reply('',undefined,{choice:{messageId:poll.providerMessageId!,option:'Under 50 lakh'}});await f.dispatch('QUESTION',previous.id,1);await f.reply('Noida');
    expect(await f.conversation()).toMatchObject({status:'COMPLETED',questionIndex:2,answers:[expect.objectContaining({answer:'Under 50 lakh'}),expect.objectContaining({answer:'Noida'})]});
    await f.incoming({from:'+919800000002'});
    expect(await f.conversation('+919800000002')).toMatchObject({status:'COMPLETED',questionIndex:0,config:{questions:[],sendTiming:'IMMEDIATE'}});
  });
});

describe('deleting WhatsApp follow-ups and incoming leads',()=>{
  it('deletes one lead, its incoming messages, outbox and follow-up jobs while preserving other records',async()=>{
    const f=await fixture({sendTiming:'IMMEDIATE'});advance();await f.incoming();
    const lead=await f.conversation(),messages=await db.whatsAppFollowupMessage.findMany({where:{conversationId:lead.id}});
    await f.incoming({from:'+919800000002'});const other=await f.conversation('+919800000002');
    const unrelated=await db.job.create({data:{organizationId:f.user.organizationId,type:'TEST_FLOW',entityId:messages[0].id,key:'unrelated-delete-test'}});
    expect(messages).toHaveLength(3);
    await expect(f.call(['conversations',lead.id],'DELETE')).resolves.toMatchObject({deleted:true});
    expect(await db.whatsAppFollowupConversation.findUnique({where:{id:lead.id}})).toBeNull();
    expect(await db.whatsAppFollowupIncoming.count({where:{conversationId:lead.id}})).toBe(0);
    expect(await db.whatsAppFollowupMessage.count({where:{conversationId:lead.id}})).toBe(0);
    expect(await db.job.count({where:{type:'WHATSAPP_FOLLOWUP',entityId:{in:messages.map(message=>message.id)}}})).toBe(0);
    expect(await db.whatsAppFollowupRule.findUniqueOrThrow({where:{id:f.rule.id}})).toMatchObject({enabled:true});
    expect(await db.whatsAppFollowupConversation.findUnique({where:{id:other.id}})).not.toBeNull();
    expect(await db.job.findUnique({where:{id:unrelated.id}})).not.toBeNull();
    expect(await db.sender.findUnique({where:{id:f.sender.id}})).not.toBeNull();
    await dispatchFollowupMessage(messages[0].id,f.user.organizationId,f.provider);
    expect(f.sendMessage).not.toHaveBeenCalled();
    await expect(f.call(['conversations',lead.id],'DELETE')).rejects.toMatchObject({status:404});
  });

  it('deletes a flow with all its leads and rotation settings, preserving another flow on the same number',async()=>{
    const f=await fixture({sendTiming:'IMMEDIATE'});advance();await f.incoming();await f.incoming({from:'+919800000002'});
    const other=await f.call<FollowupRule>([],'POST',{...f.config,name:'Resort',triggerMessage:'Thanks for your resort enquiry.'});
    await f.call([other.id,'enabled'],'PUT',{enabled:true});advance();
    await f.incoming({from:'+919800000003',triggerMessage:other.triggerMessage});
    const surviving=await db.whatsAppFollowupConversation.findFirstOrThrow({where:{ruleId:other.id}});
    const cursor=`whatsapp-followup-cursor:${f.rule.id}:extra-revision`;
    const otherCursor=`whatsapp-followup-cursor:${other.id}:revision`;
    await db.setting.create({data:{key:cursor,value:{cursor:7}}});await db.setting.create({data:{key:otherCursor,value:{cursor:5}}});
    await expect(f.call([f.rule.id],'DELETE')).resolves.toMatchObject({deleted:true,deletedLeads:2});
    expect(await db.whatsAppFollowupRule.findUnique({where:{id:f.rule.id}})).toBeNull();
    expect(await db.whatsAppFollowupConversation.count({where:{ruleId:f.rule.id}})).toBe(0);
    expect(await db.whatsAppFollowupIncoming.count()).toBe(1);
    expect(await db.whatsAppFollowupMessage.count({where:{conversationId:{not:surviving.id}}})).toBe(0);
    expect(await db.setting.count({where:{key:{startsWith:`whatsapp-followup-cursor:${f.rule.id}:`}}})).toBe(0);
    expect(await db.setting.findUnique({where:{key:otherCursor}})).not.toBeNull();
    expect(await db.whatsAppFollowupRule.findUnique({where:{id:other.id}})).not.toBeNull();
    expect((await f.call<FollowupState>([])).summary.total).toBe(1);
    await expect(f.call([f.rule.id],'DELETE')).rejects.toMatchObject({status:404});
  });

  it('requires an administrator in the owning organisation for both delete actions',async()=>{
    const f=await fixture();advance();await f.incoming();const lead=await f.conversation();
    const staff=await db.user.create({data:{organizationId:f.user.organizationId,name:'Staff',role:'EMPLOYEE',passwordHash:'unused'}});
    for(const path of [[f.rule.id],['conversations',lead.id]]){
      await expect(f.call(path,'DELETE',undefined,f.foreignUser)).rejects.toMatchObject({status:404});
      await expect(f.call(path,'DELETE',undefined,staff)).rejects.toMatchObject({status:403});
    }
    expect(await db.whatsAppFollowupConversation.count()).toBe(1);
    expect(await db.whatsAppFollowupMessage.count()).toBe(2);
  });

  it('blocks deletion during a provider submission without partially deleting or disabling the flow',async()=>{
    const f=await fixture();advance();await f.incoming();const lead=await f.conversation(),message=await f.outgoing('GREETING');
    await db.whatsAppFollowupMessage.update({where:{id:message.id},data:{status:'PROCESSING',processingAt:new Date(),sendStartedAt:new Date(),claimToken:'direct:active'}});
    for(const path of [['conversations',lead.id],[f.rule.id]])await expect(f.call(path,'DELETE')).rejects.toMatchObject({status:409,code:'FOLLOWUP_BUSY'});
    expect(await db.whatsAppFollowupRule.findUniqueOrThrow({where:{id:f.rule.id}})).toMatchObject({enabled:true});
    expect(await db.whatsAppFollowupIncoming.count()).toBe(1);expect(await db.whatsAppFollowupMessage.count()).toBe(2);
    expect(await db.setting.count({where:{key:{startsWith:'whatsapp-followup-deleted-contact:'}}})).toBe(0);
    await db.whatsAppFollowupMessage.update({where:{id:message.id},data:{status:'UNCERTAIN',claimToken:null}});
    await expect(f.call([f.rule.id],'DELETE')).resolves.toMatchObject({deleted:true});
  });

  it('revokes a claimed message before submission and stops a waiting send from reaching WhatsApp',async()=>{
    const f=await fixture();advance();await f.incoming();const lead=await f.conversation(),message=await f.outgoing('GREETING');
    let deleting!:Promise<unknown>;
    const provider={sendMessage:async(input:SendInput)=>{
      deleting=f.call(['conversations',lead.id],'DELETE');await deleting;
      await assertFollowupSubmission(input.messageId!,f.sender.id,input.followupClaimToken);
      throw new Error('A deleted lead must never reach this send');
    }} as unknown as WhatsAppProvider;
    await expect(dispatchFollowupMessage(message.id,f.user.organizationId,provider)).rejects.toMatchObject({code:'WORK_CANCELLED'});
    await expect(deleting).resolves.toMatchObject({deleted:true});
    expect(await db.whatsAppFollowupConversation.count()).toBe(0);expect(await db.whatsAppFollowupMessage.count()).toBe(0);
  });

  it('does not recreate deleted leads from replayed or ordinary messages but accepts a fresh matching enquiry',async()=>{
    const f=await fixture();advance();const original=await f.incoming();const lead=await f.conversation();advance();
    await f.call(['conversations',lead.id],'DELETE');advance();
    await receiveFollowupMessage({...original,receivedAt:Date.now()});
    await f.incoming({ad:undefined});expect(await db.whatsAppFollowupConversation.count()).toBe(0);
    await f.incoming();expect(await db.whatsAppFollowupConversation.count()).toBe(1);
    expect((await f.conversation()).id).not.toBe(lead.id);
  });

  for(const deleteFlow of [false,true])it(`retains opt-outs after deleting ${deleteFlow?'and recreating a flow':'a lead'}`,async()=>{
      const f=await fixture({testMode:true});advance();await f.incoming();await f.reply('STOP');const lead=await f.conversation();advance();
      await f.call(deleteFlow?[f.rule.id]:['conversations',lead.id],'DELETE');
      if(deleteFlow){const replacement=await f.call<FollowupRule>([],'POST',f.config);await f.call([replacement.id,'enabled'],'PUT',{enabled:true});}
      advance(25*60*60000);await f.incoming();await f.incoming({ad:undefined});
      expect(await db.whatsAppFollowupConversation.count({where:{senderId:f.sender.id}})).toBe(0);
      expect(await db.whatsAppFollowupMessage.count({where:{senderId:f.sender.id}})).toBe(0);
  });

  it('keeps Test mode usable with genuinely newer messages and blocks future-skew replays',async()=>{
    const f=await fixture({testMode:true});advance();
    const original=await f.incoming({ad:undefined,timestamp:Date.now()+120000});const lead=await f.conversation();advance();
    await f.call(['conversations',lead.id],'DELETE');advance();await receiveFollowupMessage({...original,receivedAt:Date.now()});
    expect(await db.whatsAppFollowupConversation.count()).toBe(0);
    advance(121000);await f.incoming({ad:undefined});expect(await db.whatsAppFollowupConversation.count()).toBe(1);
  });
});

describe('automatic ad message routing',()=>{
  const resortTrigger='Thank you for your Stay booking At resort enquiry with Shubhkadam Resorts! 🌿 Please share your travel dates and number of guests.';
  const greeting=(triggerMessage:string,values:Partial<IncomingWhatsAppMessage>={}):Partial<IncomingWhatsAppMessage>=>({source:'AUTO_GREETING',triggerMessage,body:'',ad:undefined,...values});

  it('requires a unique automatic message when saving and preserves old flows for editing',async()=>{
    const f=await fixture({},false);
    for(const triggerMessage of ['', ' \n ', undefined, 'x'.repeat(2001)])await expect(f.call([],'POST',{...f.config,triggerMessage})).rejects.toBeDefined();
    await expect(f.call([],'POST',{...f.config,triggerMessage:f.config.triggerMessage!.replaceAll(' ','\n ')})).rejects.toMatchObject({status:409});
    const other=await f.call<FollowupRule>([],'POST',{...f.config,name:'Resort stay',triggerMessage:resortTrigger});
    expect(other).toMatchObject({accountId:f.sender.id,enabled:false,triggerMessage:resortTrigger});
    await expect(f.call([other.id],'PUT',{...f.config,name:other.name})).rejects.toMatchObject({status:409});
    const {triggerMessage:unused,...legacy}=f.config;
    void unused;
    await db.whatsAppFollowupRule.update({where:{id:f.rule.id},data:{config:legacy}});
    expect((await f.call<FollowupState>([])).rules.find(rule=>rule.id===f.rule.id)?.triggerMessage).toBe('');
    await expect(f.activate()).rejects.toMatchObject({status:400});
  });

  it('starts only the matching active flow on a shared WhatsApp number and keeps the source greeting out of answers',async()=>{
    const f=await fixture();
    const resort=await f.call<FollowupRule>([],'POST',{...f.config,name:'Resort stay',fallbackProject:'Shubhkadam Resorts',triggerMessage:resortTrigger});
    await f.call([resort.id,'enabled'],'PUT',{enabled:true});advance();
    await f.incoming(greeting(resortTrigger,{from:'+919800000002'}));
    const lead=await db.whatsAppFollowupConversation.findFirstOrThrow({where:{phone:'+919800000002'}});
    expect(lead).toMatchObject({ruleId:resort.id,project:'Shubhkadam Resorts',status:'ASKING',answers:[]});
    await f.incoming(greeting(f.config.triggerMessage!));
    expect((await f.conversation()).ruleId).toBe(f.rule.id);
    expect(await db.whatsAppFollowupConversation.count()).toBe(2);
    const detail=await f.detail(lead.id);
    expect(detail.messages).toContainEqual(expect.objectContaining({direction:'OUT',kind:'AUTO_GREETING',body:resortTrigger}));
    await f.dispatch('GREETING',lead.id);await f.dispatch('QUESTION',lead.id,0);
    const count=await db.whatsAppFollowupMessage.count();
    await f.incoming(greeting(f.config.triggerMessage!,{from:lead.phone}));
    await f.incoming(greeting(resortTrigger,{from:lead.phone}));
    expect(await db.whatsAppFollowupConversation.count()).toBe(2);
    expect(await db.whatsAppFollowupMessage.count()).toBe(count);
    expect((await db.whatsAppFollowupConversation.findUniqueOrThrow({where:{id:lead.id}})).answers).toEqual([]);
    // WhatsApp can retain the original greeting field on a real client reply.
    await f.reply('Five guests',lead.phone,{triggerMessage:resortTrigger});
    expect(await db.whatsAppFollowupConversation.findUniqueOrThrow({where:{id:lead.id}})).toMatchObject({ruleId:resort.id,questionIndex:1,answers:[expect.objectContaining({answer:'Five guests'})]});
  });

  it('ignores missing, mismatched, partial and inactive messages even when ad metadata matches',async()=>{
    const f=await fixture({triggerMessage:resortTrigger});advance();
    for(const triggerMessage of [undefined,'Other resort enquiry',resortTrigger.slice(0,-1),resortTrigger.toLowerCase(),`Prefix ${resortTrigger}`])await f.incoming({triggerMessage});
    await f.incoming({body:resortTrigger,triggerMessage:undefined});
    expect(await db.whatsAppFollowupConversation.count()).toBe(0);expect(await db.whatsAppFollowupIncoming.count()).toBe(0);expect(await db.job.count()).toBe(0);
    await f.activate(false);await f.incoming(greeting(resortTrigger));
    expect(await db.whatsAppFollowupConversation.count()).toBe(0);
    await f.activate();advance();
    await f.incoming(greeting(resortTrigger.replaceAll(' ',' \n ')));
    expect(await db.whatsAppFollowupConversation.count()).toBe(1);
  });

  it('deduplicates simultaneous greetings and respects activation time, account ownership and opt-out across flows',async()=>{
    const f=await fixture();advance();
    await f.incoming(greeting(f.config.triggerMessage!,{timestamp:start-60000}));
    await f.incoming(greeting(f.config.triggerMessage!,{timestamp:Date.now()-16*60000}));
    await f.incoming(greeting(f.config.triggerMessage!,{accountId:f.foreignSender.id}));
    expect(await db.whatsAppFollowupConversation.count()).toBe(0);
    const event=f.event(greeting(f.config.triggerMessage!));
    await Promise.all([receiveFollowupMessage(event),receiveFollowupMessage(event),f.incoming(greeting(f.config.triggerMessage!))]);
    expect(await db.whatsAppFollowupConversation.count()).toBe(1);expect(await db.whatsAppFollowupIncoming.count()).toBe(1);expect(await db.whatsAppFollowupMessage.count()).toBe(2);
    await f.reply('STOP');
    const resort=await f.call<FollowupRule>([],'POST',{...f.config,name:'Resort stay',triggerMessage:resortTrigger});
    await f.call([resort.id,'enabled'],'PUT',{enabled:true});advance(25*60*60000);
    await f.incoming(greeting(resortTrigger));
    expect(await db.whatsAppFollowupConversation.count()).toBe(1);expect((await f.conversation()).status).toBe('OPTED_OUT');
  });

  it('does not enroll legacy flows without a saved message or guess between multiple test flows',async()=>{
    const f=await fixture();
    await db.whatsAppFollowupRule.update({where:{id:f.rule.id},data:{config:{...f.config,triggerMessage:''}}});advance();
    await f.incoming();expect(await db.whatsAppFollowupConversation.count()).toBe(0);
    await f.call([f.rule.id],'PUT',{...f.config,testMode:true});
    const other=await f.call<FollowupRule>([],'POST',{...f.config,name:'Resort',triggerMessage:resortTrigger,testMode:true});
    await f.call([other.id,'enabled'],'PUT',{enabled:true});advance();
    await f.incoming({ad:undefined});expect(await db.whatsAppFollowupConversation.count()).toBe(0);
    await f.incoming(greeting('Unmatched greeting'));expect(await db.whatsAppFollowupConversation.count()).toBe(0);
    await f.incoming(greeting(resortTrigger));expect(await db.whatsAppFollowupConversation.findFirstOrThrow()).toMatchObject({ruleId:other.id});
  });
});

describe('multiple-choice WhatsApp questionnaires',()=>{
  it('validates choices and preserves the existing text-only contract',async()=>{
    const f=await fixture({},false);
    expect(f.rule.questions[0]).not.toHaveProperty('options');
    await expect(f.call([f.rule.id],'PUT',{...f.config,questions:[{id:'text',text:'x'.repeat(500)}]})).resolves.toMatchObject({questions:[{text:'x'.repeat(500)}]});
    for(const question of [
      {id:'q',text:'Choice?',options:[]},{id:'q',text:'Choice?',options:['Only one']},
      {id:'q',text:'Choice?',options:Array.from({length:13},(_,i)=>`Option ${i}`)},
      {id:'q',text:'Choice?',options:['Yes',' yes ']},{id:'q',text:'Choice?',options:['','Other']},
      {id:'q',text:'Choice?',options:['x'.repeat(101),'Other']},{id:'q',text:'x'.repeat(256),options:['Yes','No']},
      {id:'q',text:'Choice?',options:['STOP!','Other']},{id:'q',text:'Choice?',options:['Not interested','Other']},
    ])await expect(f.call([f.rule.id],'PUT',{...f.config,questions:[question]})).rejects.toMatchObject({name:'ZodError'});
    const valid=await f.call<FollowupRule>([f.rule.id],'PUT',{...f.config,questions:[{id:'q',text:' Pick one ',options:[' Yes ',' No ']}]});
    expect(valid.questions).toEqual([{id:'q',text:'Pick one',options:['Yes','No']}]);
  });

  it('sends a poll, stores the selected label, continues text questions, and shares the mixed answers',async()=>{
    const f=await fixture({questions:choiceQuestions});const lead=await f.askFirst();const poll=await f.outgoing('QUESTION',lead.id,0);
    expect(f.sent[1]).toMatchObject({body:choiceQuestions[0].text,poll:{options:choiceQuestions[0].options}});
    expect(JSON.parse(decrypt(poll.encryptedPayload!))).toEqual({kind:'POLL',options:choiceQuestions[0].options});
    expect(poll.encryptedPayload).not.toContain('Under 50 lakh');
    const detail=await f.detail(lead.id);expect(detail.messages.find(message=>message.id===poll.id)?.body).toContain('2. 50–75 lakh');
    await f.reply('',undefined,{choice:{messageId:poll.providerMessageId!,option:'50–75 LAKH'}});
    expect(await f.conversation()).toMatchObject({status:'ASKING',questionIndex:1,answers:[expect.objectContaining({questionId:'budget',answer:'50–75 lakh'})]});
    await f.dispatch('QUESTION',lead.id,1);expect(f.sent.at(-1)).not.toHaveProperty('poll');await f.reply('Noida');
    const shared=await f.outgoing('LEAD',lead.id);expect(decrypt(shared.encryptedBody)).toContain('What is your budget?\n50–75 lakh');expect(decrypt(shared.encryptedBody)).toContain('Which city are you looking in?\nNoida');
    await f.dispatch('LEAD',lead.id);await f.dispatch('EXECUTIVE',lead.id);await f.dispatch('OWNER',lead.id);
    expect(await f.conversation()).toMatchObject({status:'COMPLETED',forwardStatus:'SUBMITTED'});
  });

  it('accepts exact typed labels or numbers and clarifies invalid text/media only once',async()=>{
    const f=await fixture({questions:choiceQuestions});await f.askFirst();
    await f.reply('Maybe later');await f.reply('',undefined,{hasMedia:true});await f.reply('Anything');
    expect(await f.conversation()).toMatchObject({status:'WAITING_ANSWER',questionIndex:0,answers:[]});
    expect(await db.whatsAppFollowupMessage.count({where:{kind:'CLARIFICATION'}})).toBe(1);
    await f.reply(' 2 ');expect((await f.conversation()).answers).toEqual([expect.objectContaining({answer:'50–75 lakh'})]);
    expect((await f.outgoing('CLARIFICATION')).status).toBe('CANCELLED');
    await f.askFirst('+919800000002');await f.reply('under 50 LAKH','+919800000002');
    expect((await f.conversation('+919800000002')).answers).toEqual([expect.objectContaining({answer:'Under 50 lakh'})]);
  });

  it('never starts a lead from a vote and ignores cross-customer/account and stale/retracted poll votes',async()=>{
    const f=await fixture({questions:choiceQuestions,testMode:true});advance();
    await f.incoming({choice:{messageId:'not-a-poll',option:'Under 50 lakh'}});expect(await db.whatsAppFollowupConversation.count()).toBe(0);
    const lead=await f.askFirst();const poll=await f.outgoing('QUESTION',lead.id,0);
    await f.reply('',undefined,{choice:{messageId:'unrelated-poll',option:'Under 50 lakh'}});
    await f.reply('',undefined,{accountId:f.foreignSender.id,choice:{messageId:poll.providerMessageId!,option:'Under 50 lakh'}});
    await f.reply('','+919800000002',{choice:{messageId:poll.providerMessageId!,option:'Under 50 lakh'}});
    await f.reply('',undefined,{choice:{messageId:poll.providerMessageId!,option:''}});
    expect(await db.whatsAppFollowupConversation.count()).toBe(1);expect((await f.conversation()).answers).toEqual([]);
    await f.askFirst('+919800000002');
    await f.reply('','+919800000002',{choice:{messageId:poll.providerMessageId!,option:'Under 50 lakh'}});
    expect((await f.conversation('+919800000002')).answers).toEqual([]);
    await f.reply('',undefined,{choice:{messageId:poll.providerMessageId!,option:'Under 50 lakh'}});await f.dispatch('QUESTION',lead.id,1);
    await f.reply('',undefined,{choice:{messageId:poll.providerMessageId!,option:'Above 75 lakh'}});
    expect(await f.conversation()).toMatchObject({status:'WAITING_ANSWER',questionIndex:1,answers:[expect.objectContaining({answer:'Under 50 lakh'})]});
    await f.reply('Noida');
    for(const kind of ['THANKS','LEAD','EXECUTIVE','OWNER'])await f.dispatch(kind,lead.id);
    await f.reply('',undefined,{choice:{messageId:poll.providerMessageId!,option:'50–75 lakh'}});
    expect(await db.whatsAppFollowupConversation.count({where:{phone:lead.phone}})).toBe(1);
  });

  it('buffers a fast vote only after the poll send starts and consumes the first valid buffered answer',async()=>{
    const f=await fixture({questions:choiceQuestions});advance();await f.incoming();await f.dispatch('GREETING');const poll=await f.outgoing('QUESTION',undefined,0);
    const provider={sendMessage:async(input:SendInput)=>{
      await db.whatsAppFollowupMessage.update({where:{id:poll.id},data:{providerMessageId:'fast-poll-id'}});
      await f.reply('',undefined,{choice:{messageId:'fast-poll-id',option:'Above 75 lakh'}});
      expect(await db.whatsAppFollowupIncoming.count({where:{questionIndex:0}})).toBe(0);
      await assertFollowupSubmission(input.messageId!,f.sender.id,input.followupClaimToken);
      await f.reply('Not a valid option');await f.reply('',undefined,{choice:{messageId:'fast-poll-id',option:'50–75 lakh'}});await f.reply('1');
      expect((await f.conversation()).answers).toEqual([]);
      return {id:'fast-poll-id',status:'SUBMITTED' as const};
    }} as unknown as WhatsAppProvider;
    await dispatchFollowupMessage(poll.id,f.user.organizationId,provider);
    expect(await f.conversation()).toMatchObject({status:'ASKING',questionIndex:1,answers:[expect.objectContaining({answer:'50–75 lakh'})]});
    expect((await f.outgoing('CLARIFICATION')).status).toBe('CANCELLED');
  });

  it('retains an uncertain poll ID and buffers its vote until an explicit sent confirmation',async()=>{
    const f=await fixture({questions:choiceQuestions});advance();await f.incoming();await f.dispatch('GREETING');const poll=await f.outgoing('QUESTION',undefined,0);
    const provider={sendMessage:async(input:SendInput)=>{
      await assertFollowupSubmission(input.messageId!,f.sender.id,input.followupClaimToken);
      await db.whatsAppFollowupMessage.update({where:{id:poll.id},data:{providerMessageId:'uncertain-poll-id'}});
      throw new UncertainDelivery('Receipt lost after sending the poll');
    }} as unknown as WhatsAppProvider;
    await dispatchFollowupMessage(poll.id,f.user.organizationId,provider);await f.reply('',undefined,{choice:{messageId:'uncertain-poll-id',option:'Above 75 lakh'}});
    expect(await f.conversation()).toMatchObject({status:'NEEDS_REVIEW',answers:[]});
    await f.call(['messages',poll.id,'resolve'],'PUT',{resolution:'SENT'});
    expect(await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:poll.id}})).toMatchObject({providerMessageId:'uncertain-poll-id',status:'SUBMITTED'});
    expect(await f.conversation()).toMatchObject({status:'ASKING',questionIndex:1,answers:[expect.objectContaining({answer:'Above 75 lakh'})]});
  });

  it('holds a poll choice during manual handover and keeps STOP permanent',async()=>{
    const f=await fixture({questions:choiceQuestions});const lead=await f.askFirst(),poll=await f.outgoing('QUESTION',lead.id,0);
    await f.call(['conversations',lead.id,'paused'],'PUT',{paused:true});await f.reply('',undefined,{choice:{messageId:poll.providerMessageId!,option:'Under 50 lakh'}});
    expect(await f.conversation()).toMatchObject({status:'PAUSED',answers:[]});
    await f.call(['conversations',lead.id,'paused'],'PUT',{paused:false});await maintain();expect((await f.conversation()).answers).toEqual([expect.objectContaining({answer:'Under 50 lakh'})]);
    await f.reply('STOP');await f.reply('',undefined,{choice:{messageId:poll.providerMessageId!,option:'Above 75 lakh'}});
    expect(await f.conversation()).toMatchObject({status:'OPTED_OUT',questionIndex:1});expect(await db.whatsAppFollowupMessage.count({where:{status:'QUEUED'}})).toBe(0);
    await expect(f.call(['conversations',lead.id,'paused'],'PUT',{paused:false})).rejects.toMatchObject({status:409});
  });

  it('invalidates the old poll binding and transport secret before a confirmed-unsent retry',async()=>{
    const f=await fixture({questions:choiceQuestions});advance();await f.incoming();await f.dispatch('GREETING');const poll=await f.outgoing('QUESTION',undefined,0);
    const lost={sendMessage:async(input:SendInput)=>{
      await assertFollowupSubmission(input.messageId!,f.sender.id,input.followupClaimToken);
      await db.whatsAppFollowupMessage.update({where:{id:poll.id},data:{providerMessageId:'old-poll-id',encryptedPayload:encrypt(JSON.stringify({kind:'POLL',options:choiceQuestions[0].options,socket:{secret:'old-secret'}}))}});
      throw new UncertainDelivery('Lost receipt');
    }} as unknown as WhatsAppProvider;
    await dispatchFollowupMessage(poll.id,f.user.organizationId,lost);
    await f.reply('',undefined,{choice:{messageId:'old-poll-id',option:'Under 50 lakh'}});
    expect(await db.whatsAppFollowupIncoming.count({where:{questionIndex:0,processed:false}})).toBe(1);
    await f.call(['messages',poll.id,'resolve'],'PUT',{resolution:'NOT_SENT'});
    const retry=await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:poll.id}});
    expect(retry.providerMessageId).toBeNull();expect(JSON.parse(decrypt(retry.encryptedPayload!))).toEqual({kind:'POLL',options:choiceQuestions[0].options});
    expect(await db.whatsAppFollowupIncoming.count({where:{questionIndex:0,processed:false}})).toBe(0);
    const replacement={sendMessage:async(input:SendInput)=>{
      await assertFollowupSubmission(input.messageId!,f.sender.id,input.followupClaimToken);
      await f.reply('',undefined,{choice:{messageId:'old-poll-id',option:'Under 50 lakh'}});
      await db.whatsAppFollowupMessage.update({where:{id:poll.id},data:{providerMessageId:'replacement-poll-id'}});
      return {id:'replacement-poll-id',status:'SUBMITTED' as const};
    }} as unknown as WhatsAppProvider;
    await dispatchFollowupMessage(poll.id,f.user.organizationId,replacement);
    expect(await f.conversation()).toMatchObject({status:'WAITING_ANSWER',questionIndex:0,answers:[]});
    await f.reply('',undefined,{choice:{messageId:'replacement-poll-id',option:'Above 75 lakh'}});
    expect((await f.conversation()).answers).toEqual([expect.objectContaining({answer:'Above 75 lakh'})]);
  });

  it('sends a full expanded prompt before a short poll and keeps prompt gates and reminder options',async()=>{
    const text='Please tell us your preference for {project}. '.repeat(5),f=await fixture({fallbackProject:'Residence '.repeat(10),adMappings:[],questions:[{id:'choice',text,options:['Apartment','Villa']}],maxReminders:1});
    expect(text.length).toBeLessThanOrEqual(255);advance();await f.incoming({ad:{title:'Instagram ad'}});const lead=await f.conversation(),greeting=await f.outgoing('GREETING'),prompt=await f.outgoing('QUESTION_PROMPT'),poll=await f.outgoing('QUESTION');
    expect(prompt.dependsOnId).toBe(greeting.id);expect(poll.dependsOnId).toBe(prompt.id);expect(decrypt(prompt.encryptedBody).length).toBeGreaterThan(255);expect(decrypt(poll.encryptedBody)).toBe('Question 1: choose one answer');
    await expect(dispatchFollowupMessage(poll.id,f.user.organizationId,f.provider)).rejects.toMatchObject({code:'PAUSED'});
    await f.dispatch('GREETING');await f.call(['conversations',lead.id,'paused'],'PUT',{paused:true});
    await expect(dispatchFollowupMessage(prompt.id,f.user.organizationId,f.provider)).rejects.toMatchObject({code:'PAUSED'});
    await f.call(['conversations',lead.id,'paused'],'PUT',{paused:false});await f.dispatch('QUESTION_PROMPT');expect(f.sent.at(-1)).not.toHaveProperty('poll');await f.dispatch('QUESTION');
    expect(f.sent.at(-1)).toMatchObject({body:'Question 1: choose one answer',poll:{options:['Apartment','Villa']}});
    advance(5*60000+1);await maintain();expect(decrypt((await f.outgoing('REMINDER')).encryptedBody)).toContain('1. Apartment\n2. Villa');
    await f.reply('STOP');expect((await f.outgoing('REMINDER')).status).toBe('CANCELLED');
  });
});

describe('WhatsApp lead questionnaires',()=>{
  it('defaults old setups to normal mode and persists a test toggle without activating or changing existing work',async()=>{
    const f=await fixture({},false);
    expect(f.rule).toMatchObject({enabled:false,testMode:false,activatedAt:null});
    const saved=await db.whatsAppFollowupRule.findUniqueOrThrow({where:{id:f.rule.id}});
    expect(saved.config).toMatchObject({testMode:false});
    const legacy=JSON.parse(JSON.stringify(saved.config));delete legacy.testMode;
    await db.whatsAppFollowupRule.update({where:{id:saved.id},data:{config:legacy}});
    expect((await f.call<FollowupState>([])).rules[0].testMode).toBe(false);
    await db.setting.delete({where:{key:'simple:worker'}});
    const toggled=await f.call<FollowupRule>([f.rule.id,'test-mode'],'PUT',{testMode:true});
    expect(toggled).toMatchObject({testMode:true,enabled:false,activatedAt:null});
    const persisted=await db.whatsAppFollowupRule.findUniqueOrThrow({where:{id:f.rule.id}});
    expect(persisted.config).toMatchObject({...legacy,testMode:true,testModeActivatedAt:Date.now()});
    expect(persisted.version).toBe(saved.version+1);
    await f.incoming({ad:undefined});expect(await db.whatsAppFollowupConversation.count()).toBe(0);
    expect(await db.whatsAppFollowupMessage.count()).toBe(0);
    const edited=await f.call<FollowupRule>([f.rule.id],'PUT',{...f.config,name:'Edited by an older client'});
    expect(edited).toMatchObject({testMode:true,enabled:false});
    expect((await f.call<FollowupState>([])).rules[0].testMode).toBe(true);
    const explicit=await f.call<FollowupRule>([f.rule.id],'PUT',{...f.config,testMode:false});
    expect(explicit.testMode).toBe(false);
    expect(await db.auditLog.count({where:{action:'ENABLE_WHATSAPP_FOLLOWUP_TEST_MODE',entityId:f.rule.id}})).toBe(1);
  });

  it('accepts only boolean test toggles from this setup’s organisation administrator',async()=>{
    const f=await fixture();
    for(const body of [{},{testMode:'true'},{testMode:1},{testMode:null},{testMode:true,enabled:true}]){
      await expect(f.call([f.rule.id,'test-mode'],'PUT',body)).rejects.toMatchObject({name:'ZodError'});
    }
    await expect(f.call([f.rule.id],'PUT',{...f.config,testMode:'true'})).rejects.toMatchObject({name:'ZodError'});
    await expect(f.call([f.rule.id,'test-mode'],'PUT',{testMode:true},f.foreignUser)).rejects.toMatchObject({status:404});
    await expect(f.call(['missing','test-mode'],'PUT',{testMode:true})).rejects.toMatchObject({status:404});
    const manager=await db.user.create({data:{organizationId:f.user.organizationId,name:'Manager',role:'MANAGER',passwordHash:'unused'}});
    await expect(f.call([f.rule.id,'test-mode'],'PUT',{testMode:true},manager)).rejects.toMatchObject({status:403});
    expect((await f.call<FollowupState>([])).rules[0].testMode).toBe(false);
    expect((await f.call<FollowupState>([],'GET',undefined,f.foreignUser)).rules).toEqual([]);
  });

  it('starts only fresh direct messages while test mode and the setup are both enabled',async()=>{
    const f=await fixture({},false);
    await f.incoming({ad:undefined});
    await f.call([f.rule.id,'test-mode'],'PUT',{testMode:true});
    await f.incoming({ad:undefined});
    expect(await db.whatsAppFollowupConversation.count()).toBe(0);
    advance();await f.activate();
    await f.incoming({ad:undefined,timestamp:start-60000});
    await f.incoming({ad:undefined,from:f.sender.phone!});
    await f.incoming({ad:undefined,from:'120000000@g.us'});
    await f.incoming({ad:undefined,timestamp:Date.now()+10*60000});
    await f.incoming({ad:undefined,accountId:f.foreignSender.id});
    expect(await db.whatsAppFollowupConversation.count()).toBe(0);
    advance();const fresh=await f.incoming({ad:undefined});
    await receiveFollowupMessage(fresh);
    const lead=await f.conversation();
    expect(lead).toMatchObject({name:'Yash Patne',project:'Fallback project',ad:null,status:'ASKING',answers:[]});
    expect(lead.config).toMatchObject({testMode:true});
    expect(await db.whatsAppFollowupConversation.count()).toBe(1);
    await f.call([f.rule.id,'test-mode'],'PUT',{testMode:false});
    advance();await f.incoming({ad:undefined,from:'+919800000002'});
    expect(await db.whatsAppFollowupConversation.count()).toBe(1);
    await f.incoming({from:'+919800000002'});
    expect(await db.whatsAppFollowupConversation.count()).toBe(2);
  });

  it('does not replay a plain inquiry captured before test mode was enabled or reset its cutoff on an idempotent toggle',async()=>{
    const f=await fixture();advance();
    const beforeMode=f.event({ad:undefined}),normalAd=f.event({from:'+919800000002'});
    advance();await f.call([f.rule.id,'test-mode'],'PUT',{testMode:true});
    await receiveFollowupMessage(beforeMode);expect(await db.whatsAppFollowupConversation.count()).toBe(0);
    await receiveFollowupMessage(normalAd);expect(await db.whatsAppFollowupConversation.count()).toBe(1);
    const eligible=f.event({ad:undefined});
    advance();await f.call([f.rule.id,'test-mode'],'PUT',{testMode:true});
    await receiveFollowupMessage(eligible);expect(await db.whatsAppFollowupConversation.count()).toBe(2);
    await f.call([f.rule.id,'test-mode'],'PUT',{testMode:false});
    const whileOff=f.event({ad:undefined,from:'+919800000003'});
    advance();await f.call([f.rule.id],'PUT',{...f.config,testMode:true});
    await receiveFollowupMessage(whileOff);expect(await db.whatsAppFollowupConversation.count()).toBe(2);
    advance();await f.incoming({ad:undefined,from:'+919800000003'});
    expect(await db.whatsAppFollowupConversation.count()).toBe(3);
  });

  it('keeps test greetings, sequential answers, handoff, notifications, and paused conversations working after toggling off',async()=>{
    const f=await fixture({testMode:true});advance();await f.incoming({ad:undefined});
    const lead=await f.conversation(),originalConfig=lead.config;
    await f.dispatch('GREETING');await f.dispatch('QUESTION',lead.id,0);
    expect(f.sent[0].body).toContain('Hello Yash Patne, welcome to Fallback project.');
    await f.call(['conversations',lead.id,'paused'],'PUT',{paused:true});
    await f.call([f.rule.id,'test-mode'],'PUT',{testMode:false});
    await f.reply('70 lakh');await maintain();
    expect(await f.conversation()).toMatchObject({id:lead.id,status:'PAUSED',answers:[],config:originalConfig});
    expect(await db.whatsAppFollowupConversation.count()).toBe(1);
    await f.call(['conversations',lead.id,'paused'],'PUT',{paused:false});await maintain();
    expect(await f.conversation()).toMatchObject({id:lead.id,status:'ASKING',questionIndex:1});
    await f.dispatch('QUESTION',lead.id,1);await f.reply('Noida');
    expect(await f.conversation()).toMatchObject({status:'COMPLETED',questionIndex:2});
    const body=decrypt((await f.outgoing('LEAD')).encryptedBody);
    expect(body).toContain('Project – *Fallback project*');
    expect(body).toContain('Name: *Yash Patne*');expect(body).toContain(lead.phone);
    expect(body).toContain('What is your budget?\n70 lakh');expect(body).toContain('Which city are you looking in?\nNoida');
    await f.dispatch('THANKS');await f.dispatch('LEAD');await f.dispatch('EXECUTIVE');await f.dispatch('OWNER');
    expect(f.sent.slice(-3).map(message=>message.to)).toEqual(['+919876543219','+919876543216','+919876543217']);
    expect(await f.conversation()).toMatchObject({forwardStatus:'SUBMITTED',config:originalConfig});
  });

  it('can rerun a completed test after its entire outbox settles and restores normal ad repeat rules when turned off',async()=>{
    const f=await fixture({testMode:true,questions:[{id:'city',text:'Which city?'}]});
    advance();await f.incoming({ad:undefined});const first=await f.conversation();
    await f.dispatch('GREETING');await f.dispatch('QUESTION',first.id,0);await f.reply('Noida');
    expect(await f.conversation()).toMatchObject({status:'COMPLETED'});
    await f.reply('Try again while messages are queued');
    expect(await db.whatsAppFollowupConversation.count()).toBe(1);
    const capturedDuringHandoff=f.event({body:'One more detail before the handoff finishes',ad:undefined});
    await f.dispatch('THANKS');await f.dispatch('LEAD');await f.dispatch('EXECUTIVE');
    const owner=await f.outgoing('OWNER');
    await dispatchFollowupMessage(owner.id,f.user.organizationId,{sendMessage:async()=>{throw new Error('Receipt lost');}} as unknown as WhatsAppProvider);
    await f.reply('Try again while a notification needs review');
    expect(await db.whatsAppFollowupConversation.count()).toBe(1);
    await f.call(['messages',owner.id,'resolve'],'PUT',{resolution:'SENT'});
    await receiveFollowupMessage(capturedDuringHandoff);
    expect(await db.whatsAppFollowupConversation.count()).toBe(1);
    await f.reply('Try again now');
    const second=await f.conversation();
    expect(second.id).not.toBe(first.id);expect(second).toMatchObject({status:'ASKING',answers:[]});
    expect(await db.whatsAppFollowupConversation.count()).toBe(2);
    await f.reply('Another message before the question');
    expect(await db.whatsAppFollowupConversation.count()).toBe(2);
    expect((await f.conversation()).answers).toEqual([]);
    await f.dispatch('GREETING');await f.dispatch('QUESTION',second.id,0);await f.reply('Delhi');
    await f.dispatch('THANKS');await f.dispatch('LEAD');await f.dispatch('EXECUTIVE');await f.dispatch('OWNER');
    await f.call([f.rule.id,'test-mode'],'PUT',{testMode:false});
    await f.reply('An ordinary message after test mode is off');advance();await f.incoming();
    expect(await db.whatsAppFollowupConversation.count()).toBe(2);
    advance(25*60*60000);await f.incoming({ad:undefined});
    expect(await db.whatsAppFollowupConversation.count()).toBe(2);
    advance(25*60*60000);await f.incoming();
    expect(await db.whatsAppFollowupConversation.count()).toBe(3);
    expect(await f.conversation()).toMatchObject({status:'ASKING',project:'Sunrise Residences'});
  });

  it('keeps STOP permanent in test mode, including a first inquiry that opts out',async()=>{
    const f=await fixture({testMode:true,sendTiming:'IMMEDIATE'});
    advance();await f.incoming({ad:undefined,body:'STOP!'});
    expect(await f.conversation()).toMatchObject({status:'OPTED_OUT'});
    expect(await db.whatsAppFollowupMessage.count()).toBe(0);
    await f.call([f.rule.id,'test-mode'],'PUT',{testMode:false});
    await f.call([f.rule.id,'test-mode'],'PUT',{testMode:true});
    advance(25*60*60000);await f.incoming({ad:undefined});advance();await f.incoming();
    expect(await db.whatsAppFollowupConversation.count()).toBe(1);
    expect(await db.whatsAppFollowupMessage.count()).toBe(0);
    expect(await f.conversation()).toMatchObject({status:'OPTED_OUT'});
  });

  it('saves inactive and ignores old, ordinary, own-account, and far-future messages',async()=>{
    const f=await fixture({},false);
    expect(f.rule).toMatchObject({enabled:false,activatedAt:null,conversationCount:0});
    await f.incoming();expect(await db.whatsAppFollowupConversation.count()).toBe(0);
    advance();await f.activate();
    await f.incoming({timestamp:start-60000,receivedAt:Date.now()});
    await f.incoming({ad:undefined});
    await f.incoming({from:f.sender.phone!});
    await f.incoming({timestamp:Date.now()+10*60000});
    expect(await db.whatsAppFollowupConversation.count()).toBe(0);
    expect(await db.whatsAppFollowupMessage.count()).toBe(0);
    expect(await db.whatsAppFollowupIncoming.count()).toBe(0);
  });

  it('requires a ready worker and connected account to activate and unique messages per account',async()=>{
    const f=await fixture({},false);
    await db.setting.delete({where:{key:'simple:worker'}});
    await expect(f.call([f.rule.id,'enabled'],'PUT',{enabled:true})).rejects.toMatchObject({code:'WHATSAPP_WORKER_OFFLINE'});
    await db.setting.create({data:{key:'simple:worker',value:{at:Date.now(),ready:true}}});
    await db.sender.update({where:{id:f.sender.id},data:{status:'DISCONNECTED'}});
    await expect(f.call([f.rule.id,'enabled'],'PUT',{enabled:true})).rejects.toMatchObject({status:409});
    expect(await db.whatsAppFollowupRule.findUniqueOrThrow({where:{id:f.rule.id}})).toMatchObject({enabled:false});
    await expect(f.call([],'POST',f.config)).rejects.toMatchObject({status:409});
    await expect(f.call([],'POST',{...f.config,accountId:f.foreignSender.id})).rejects.toMatchObject({status:404});
    const another=await db.sender.create({data:{organizationId:f.user.organizationId,name:'Other own account',provider:'WEB'}});
    await expect(f.call([f.rule.id],'PUT',{...f.config,accountId:another.id})).rejects.toMatchObject({status:400});
  });

  it('greets before the first question, uses ad mapping and contact name, and never treats the inquiry as an answer',async()=>{
    const f=await fixture();advance();await f.incoming();
    const lead=await f.conversation();
    expect(lead).toMatchObject({name:'Yash Patne',project:'Sunrise Residences',status:'ASKING',questionIndex:0,answers:[],forwardStatus:'NOT_READY'});
    const greeting=await f.outgoing('GREETING'),question=await f.outgoing('QUESTION',lead.id,0);
    expect(question.dependsOnId).toBe(greeting.id);
    await expect(dispatchFollowupMessage(question.id,f.user.organizationId,f.provider)).rejects.toMatchObject({code:'PAUSED'});
    expect(f.sendMessage).not.toHaveBeenCalled();
    await f.dispatch('GREETING');
    expect(f.sent[0]).toMatchObject({to:lead.phone,messageId:greeting.id});
    expect(f.sent[0].body).toContain('Hello Yash Patne, welcome to Sunrise Residences.');
    expect(f.sent[0].body).toContain('Reply STOP');
    await f.dispatch('QUESTION',lead.id,0);
    expect(f.sent[1].body).toBe(f.config.questions[0].text);
    expect(await f.conversation()).toMatchObject({status:'WAITING_ANSWER',answers:[],questionIndex:0});
    expect(await db.whatsAppFollowupMessage.count({where:{kind:'LEAD'}})).toBe(0);
  });

  it('uses an explicit ad project title or fallback when creative text is generic or absent',async()=>{
    const f=await fixture();advance();
    await f.incoming({from:'+919800000001',ad:{title:'Lakeside Villas'}});
    await f.incoming({from:'+919800000002',ad:{title:'Instagram ad'}});
    await f.incoming({from:'+919800000003',name:null,ad:{sourceUrl:'https://www.facebook.com/ads/example'}});
    expect(await f.conversation('+919800000001')).toMatchObject({project:'Lakeside Villas'});
    expect(await f.conversation('+919800000002')).toMatchObject({project:'Fallback project'});
    expect(await f.conversation('+919800000003')).toMatchObject({project:'Fallback project',name:'+919800000003'});
  });

  it('asks one question at a time, shares all answers after completion, and orders both notifications after lead submission',async()=>{
    const f=await fixture();const lead=await f.askFirst();
    await f.reply('Around 70 lakh');
    expect(await f.conversation()).toMatchObject({status:'ASKING',questionIndex:1,forwardStatus:'NOT_READY'});
    expect(await db.whatsAppFollowupMessage.count({where:{kind:'LEAD'}})).toBe(0);
    await f.dispatch('QUESTION',lead.id,1);
    await f.reply('Noida');
    const complete=await f.conversation();
    expect(complete).toMatchObject({status:'COMPLETED',questionIndex:2,forwardStatus:'QUEUED',recipient:expect.objectContaining({name:'Sales A'})});
    expect(complete.answers).toEqual([{questionId:'budget',question:'What is your budget?',answer:'Around 70 lakh',answeredAt:expect.any(String)},{questionId:'city',question:'Which city are you looking in?',answer:'Noida',answeredAt:expect.any(String)}]);
    const shared=await f.outgoing('LEAD'),executive=await f.outgoing('EXECUTIVE'),owner=await f.outgoing('OWNER');
    const body=decrypt(shared.encryptedBody);
    expect(body).toContain('Sunrise Residences');expect(body).toContain('Yash Patne');expect(body).toContain(lead.phone);
    expect(body).toContain('What is your budget?\nAround 70 lakh');expect(body).toContain('Which city are you looking in?\nNoida');
    expect(executive.dependsOnId).toBe(shared.id);expect(owner.dependsOnId).toBe(executive.id);
    await expect(dispatchFollowupMessage(owner.id,f.user.organizationId,f.provider)).rejects.toMatchObject({code:'PAUSED'});
    await f.dispatch('LEAD');await f.dispatch('EXECUTIVE');await f.dispatch('OWNER');
    expect(f.sent.slice(-3).map(message=>message.to)).toEqual(['+919876543219','+919876543216','+919876543217']);
    expect(await f.conversation()).toMatchObject({forwardStatus:'SUBMITTED'});
  });

  it('includes body-only creative enquiry purpose with completed answers while preserving the fallback project',async()=>{
    const f=await fixture({adMappings:[],questions:[{id:'budget',text:'What is your budget?'}]});advance();
    await f.incoming({ad:{id:'creative-only',title:'Instagram ad',body:'2 BHK apartments near Noida with a payment plan'}});
    await f.dispatch('GREETING');await f.dispatch('QUESTION',undefined,0);await f.reply('70 lakh');
    const lead=await f.outgoing('LEAD'),body=decrypt(lead.encryptedBody);
    expect(body).toContain(`Project – *${f.config.fallbackProject}*`);
    expect(body).toContain('Enquiry: 2 BHK apartments near Noida with a payment plan');
    expect(body).toContain('What is your budget?\n70 lakh');
    await f.dispatch('LEAD');expect(f.sent.at(-1)?.body).toBe(body);
  });

  it('does not apply a rapid earlier reply to a future question after delayed handling',async()=>{
    const f=await fixture();const lead=await f.askFirst();
    await f.reply('70 lakh');const originalReceivedAt=Date.now()+10;
    advance(2000);await f.dispatch('QUESTION',lead.id,1);
    await f.incoming({body:'This was another part of my first answer',ad:undefined,timestamp:originalReceivedAt,receivedAt:originalReceivedAt});
    const current=await f.conversation();
    expect(current).toMatchObject({status:'WAITING_ANSWER',questionIndex:1});
    expect(current.answers).toHaveLength(1);
    await f.reply('Noida');expect(await f.conversation()).toMatchObject({status:'COMPLETED'});
  });

  it('rotates complete leads using recipient lead counts without broadcasting every lead',async()=>{
    const f=await fixture({questions:[{id:'city',text:'Which city?'}],executiveNotificationPhone:null,notificationPhone:null});
    const recipients:string[]=[];
    for(const phone of ['+919800000001','+919800000002','+919800000003','+919800000004']){
      const lead=await f.askFirst(phone);await f.reply('Noida',phone);
      const shared=await f.outgoing('LEAD',lead.id);recipients.push(shared.recipient);
      expect(await db.whatsAppFollowupMessage.count({where:{conversationId:lead.id,kind:'LEAD'}})).toBe(1);
    }
    expect(recipients).toEqual(['+919876543219','+919876543219','+919876543218','+919876543219']);
  });

  it('shares only basic details immediately and holds uncertain sharing without adding a questionnaire',async()=>{
    const f=await fixture({sendTiming:'IMMEDIATE'});advance();await f.incoming();
    const lead=await f.conversation(),shared=await f.outgoing('LEAD');
    expect(shared.dependsOnId).toBeNull();
    const body=decrypt(shared.encryptedBody);expect(body).toContain('Name: *Yash Patne*');expect(body).toContain(lead.phone);
    expect(body).not.toContain('What is your budget?');expect(body).not.toContain('Hello! Can I get more information?');
    const ambiguous={sendMessage:vi.fn(async()=>{await assertFollowupSubmission(shared.id,f.sender.id);throw new Error('Connection lost after submission');})} as unknown as WhatsAppProvider;
    await dispatchFollowupMessage(shared.id,f.user.organizationId,ambiguous);
    expect(await f.conversation()).toMatchObject({status:'COMPLETED',forwardStatus:'UNCERTAIN'});
    await dispatchFollowupMessage(shared.id,f.user.organizationId,ambiguous);
    expect(ambiguous.sendMessage).toHaveBeenCalledOnce();
    expect((await db.whatsAppFollowupMessage.findMany({where:{conversationId:lead.id}})).map(message=>message.kind).sort()).toEqual(['EXECUTIVE','LEAD','OWNER']);
    await f.call(['messages',shared.id,'resolve'],'PUT',{resolution:'SENT'});
    expect(await f.conversation()).toMatchObject({status:'COMPLETED',forwardStatus:'SUBMITTED'});
  });

  it('deduplicates repeated inquiry and answer identifiers and does not send an accepted outbox message again',async()=>{
    const f=await fixture();advance();const event=f.event();
    await Promise.all([receiveFollowupMessage(event),receiveFollowupMessage(event)]);
    expect(await db.whatsAppFollowupConversation.count()).toBe(1);
    expect(await db.whatsAppFollowupIncoming.count()).toBe(1);
    expect(await db.whatsAppFollowupMessage.count()).toBe(2);
    const greeting=await f.dispatch('GREETING');await dispatchFollowupMessage(greeting.id,f.user.organizationId,f.provider);
    expect(f.sendMessage).toHaveBeenCalledOnce();
    await f.dispatch('QUESTION',undefined,0);advance();const answer=f.event({body:'70 lakh',ad:undefined});
    await receiveFollowupMessage(answer);await receiveFollowupMessage(answer);
    expect((await f.conversation()).answers).toHaveLength(1);
    expect(await db.whatsAppFollowupMessage.count({where:{kind:'QUESTION',questionIndex:1}})).toBe(1);
  });

  it('keeps an existing lead on its saved questions and recipients when the flow is edited',async()=>{
    const f=await fixture({questions:[{id:'budget',text:'Original budget question?'}]});const original=await f.askFirst();
    const updated={...f.config,name:'Updated flow',questions:[{id:'purpose',text:'New purpose question?'}],recipients:[{name:'New team',phone:'+919876543218',leadCount:1}]};
    await f.call([f.rule.id],'PUT',updated);
    await f.reply('70 lakh');
    const existingMessage=await f.outgoing('LEAD',original.id);
    expect(existingMessage.recipient).toBe('+919876543219');expect(decrypt(existingMessage.encryptedBody)).toContain('Original budget question?\n70 lakh');
    const fresh=await f.askFirst('+919800000002');await f.reply('Investment','+919800000002');
    const newMessage=await f.outgoing('LEAD',fresh.id);
    expect(newMessage.recipient).toBe('+919876543218');expect(decrypt(newMessage.encryptedBody)).toContain('New purpose question?\nInvestment');
    expect((await f.detail(original.id)).ruleName).toBe('Property enquiries');expect((await f.detail(fresh.id)).ruleName).toBe('Updated flow');
  });

  it('holds replies while manually paused and resumes only after an explicit owner action',async()=>{
    const f=await fixture();const lead=await f.askFirst();
    await f.call(['conversations',lead.id,'paused'],'PUT',{paused:true});
    await f.reply('70 lakh');await maintain();
    expect(await f.conversation()).toMatchObject({status:'PAUSED',questionIndex:0,answers:[]});
    await f.call(['conversations',lead.id,'paused'],'PUT',{paused:false});await maintain();
    expect(await f.conversation()).toMatchObject({status:'ASKING',questionIndex:1});
    expect((await f.conversation()).answers).toHaveLength(1);
    await f.activate(false);
    const next=await f.outgoing('QUESTION',lead.id,1);
    await expect(dispatchFollowupMessage(next.id,f.user.organizationId,f.provider)).rejects.toMatchObject({code:'PAUSED'});
    await f.activate(true);await f.dispatch('QUESTION',lead.id,1);
    expect(await f.conversation()).toMatchObject({status:'WAITING_ANSWER'});
  });

  it('honours STOP, cancels queued sends, and never automatically resumes an opted-out contact',async()=>{
    const f=await fixture({sendTiming:'IMMEDIATE'});advance();await f.incoming();const lead=await f.conversation();
    expect(lead.status).toBe('COMPLETED');
    await f.reply('STOP!');
    expect(await f.conversation()).toMatchObject({status:'OPTED_OUT'});
    expect(await db.whatsAppFollowupMessage.count({where:{conversationId:lead.id,status:'QUEUED'}})).toBe(0);
    await expect(f.call(['conversations',lead.id,'paused'],'PUT',{paused:false})).rejects.toMatchObject({status:409});
    const count=await db.whatsAppFollowupMessage.count();advance(25*60*60000);await f.incoming({body:'Another ad enquiry'});await maintain();
    expect(await f.conversation()).toMatchObject({status:'OPTED_OUT'});
    expect(await db.whatsAppFollowupMessage.count()).toBe(count);
    expect(await db.whatsAppFollowupConversation.count()).toBe(1);
  });

  it('does not remind by default and bounds enabled reminders to the configured count',async()=>{
    const f=await fixture();const lead=await f.askFirst();advance(6*60000);await maintain();
    expect(await db.whatsAppFollowupMessage.count({where:{kind:'REMINDER'}})).toBe(0);
    // Existing leads retain their no-reminder snapshot; the next lead adopts it.
    await f.call([f.rule.id],'PUT',{...f.config,maxReminders:2});
    const next=await f.askFirst('+919800000002');advance(6*60000);await maintain();
    expect(await db.whatsAppFollowupMessage.count({where:{conversationId:lead.id,kind:'REMINDER'}})).toBe(0);
    expect(await db.whatsAppFollowupMessage.count({where:{conversationId:next.id,kind:'REMINDER'}})).toBe(1);
    await f.dispatch('REMINDER',next.id);advance(6*60000);await maintain();
    expect(await db.whatsAppFollowupMessage.count({where:{conversationId:next.id,kind:'REMINDER'}})).toBe(2);
    await f.dispatch('REMINDER',next.id);advance(6*60000);await maintain();
    expect(await db.whatsAppFollowupMessage.count({where:{conversationId:next.id,kind:'REMINDER'}})).toBe(2);
  });

  it('does not create or send follow-up messages beyond the 24-hour inbound window',async()=>{
    const f=await fixture({maxReminders:1});const lead=await f.askFirst();advance(6*60000);await maintain();
    const reminder=await f.outgoing('REMINDER',lead.id);const count=f.sent.length;
    advance(24*60*60000);await maintain();
    await expect(dispatchFollowupMessage(reminder.id,f.user.organizationId,f.provider)).rejects.toMatchObject({code:'PAUSED'});
    expect(f.sent).toHaveLength(count);
    expect(await db.whatsAppFollowupMessage.count({where:{conversationId:lead.id,kind:'REMINDER'}})).toBe(1);
  });

  it('asks for text when the current answer is only media and cancels that clarification after a text answer',async()=>{
    const f=await fixture();const lead=await f.askFirst();
    await f.reply('',lead.phone,{hasMedia:true});
    expect((await f.conversation()).answers).toHaveLength(0);
    const clarification=await f.outgoing('CLARIFICATION');expect(decrypt(clarification.encryptedBody)).toContain('Please reply in text');
    await f.reply('70 lakh');
    expect((await f.conversation()).answers).toHaveLength(1);
    expect(await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:clarification.id}})).toMatchObject({status:'CANCELLED'});
  });

  it('buffers an answer during question submission and advances only after the question has a receipt',async()=>{
    const f=await fixture();advance();await f.incoming();await f.dispatch('GREETING');
    const question=await f.outgoing('QUESTION',undefined,0);
    const duringSubmission={sendMessage:vi.fn(async(input:SendInput)=>{
      await assertFollowupSubmission(input.messageId!,f.sender.id,input.followupClaimToken);
      await f.reply('70 lakh');
      expect(await f.conversation()).toMatchObject({status:'ASKING',questionIndex:0,answers:[]});
      return {id:'accepted-question',status:'SUBMITTED' as const};
    })} as unknown as WhatsAppProvider;
    await dispatchFollowupMessage(question.id,f.user.organizationId,duringSubmission);
    expect(await f.conversation()).toMatchObject({status:'ASKING',questionIndex:1});
    expect((await f.conversation()).answers).toEqual([expect.objectContaining({questionId:'budget',answer:'70 lakh'})]);
    expect(await db.whatsAppFollowupMessage.count({where:{kind:'QUESTION',questionIndex:1}})).toBe(1);
  });

  it('does not treat a reply during provider lookup as an answer before the final send guard',async()=>{
    const f=await fixture();advance();await f.incoming();await f.dispatch('GREETING');
    const question=await f.outgoing('QUESTION',undefined,0);
    let startedAt=0;
    const lookingUpRecipient={sendMessage:async(input:SendInput)=>{
      const early=await f.reply('An extra detail before the first question');
      expect(await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:question.id}})).toMatchObject({status:'PROCESSING',sendStartedAt:null});
      expect(await db.whatsAppFollowupIncoming.findFirstOrThrow({where:{providerMessageId:early.messageId}})).toMatchObject({questionIndex:null,processed:true});
      startedAt=advance();await assertFollowupSubmission(input.messageId!,f.sender.id,input.followupClaimToken);
      return {id:'question-handed-to-provider',status:'SUBMITTED' as const};
    }} as unknown as WhatsAppProvider;
    await dispatchFollowupMessage(question.id,f.user.organizationId,lookingUpRecipient);
    const lead=await f.conversation();
    expect(lead).toMatchObject({status:'WAITING_ANSWER',questionIndex:0,answers:[],questionSentAt:new Date(startedAt)});
    await f.reply('70 lakh');
    expect((await f.conversation()).answers).toEqual([expect.objectContaining({questionId:'budget',answer:'70 lakh'})]);
  });

  it('keeps a post-handoff answer buffered until an uncertain question is manually confirmed sent',async()=>{
    const f=await fixture();advance();await f.incoming();await f.dispatch('GREETING');
    const question=await f.outgoing('QUESTION',undefined,0);
    const lostReceipt={sendMessage:vi.fn(async(input:SendInput)=>{
      await assertFollowupSubmission(input.messageId!,f.sender.id,input.followupClaimToken);
      await f.reply('70 lakh');
      throw new UncertainDelivery('The network ended after handing the question to WhatsApp.');
    })} as unknown as WhatsAppProvider;
    await dispatchFollowupMessage(question.id,f.user.organizationId,lostReceipt);
    expect(await f.conversation()).toMatchObject({status:'NEEDS_REVIEW',questionIndex:0,answers:[]});
    await f.reply('These details also belong to my budget answer');
    expect((await f.conversation()).answers).toEqual([]);
    await dispatchFollowupMessage(question.id,f.user.organizationId,lostReceipt);
    expect(lostReceipt.sendMessage).toHaveBeenCalledOnce();
    await f.call(['messages',question.id,'resolve'],'PUT',{resolution:'SENT'});
    expect(await f.conversation()).toMatchObject({status:'ASKING',questionIndex:1});
    expect((await f.conversation()).answers).toEqual([expect.objectContaining({questionId:'budget',answer:'70 lakh'})]);
    expect(await db.whatsAppFollowupMessage.count({where:{kind:'QUESTION',questionIndex:1}})).toBe(1);
    await dispatchFollowupMessage(question.id,f.user.organizationId,lostReceipt);
    expect(lostReceipt.sendMessage).toHaveBeenCalledOnce();
    await expect(f.call(['messages',question.id,'resolve'],'PUT',{resolution:'SENT'})).rejects.toMatchObject({status:404});
  });

  it('rejects a stale final send claim without sending or clearing the replacement owner',async()=>{
    const f=await fixture();advance();await f.incoming();const greeting=await f.outgoing('GREETING');
    const externalSend=vi.fn();
    const lostClaim={sendMessage:async(input:SendInput)=>{
      expect(input.followupClaimToken).toBeTruthy();
      await db.whatsAppFollowupMessage.update({where:{id:greeting.id},data:{claimToken:'direct:replacement-owner'}});
      await assertFollowupSubmission(input.messageId!,f.sender.id,input.followupClaimToken);
      externalSend();return {id:'must-not-send',status:'SUBMITTED' as const};
    }} as unknown as WhatsAppProvider;
    await expect(dispatchFollowupMessage(greeting.id,f.user.organizationId,lostClaim)).rejects.toMatchObject({code:'WORK_CANCELLED'});
    expect(externalSend).not.toHaveBeenCalled();
    expect(await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:greeting.id}})).toMatchObject({status:'PROCESSING',claimToken:'direct:replacement-owner',sendStartedAt:null});
  });

  it('shares every long answer in ordered lead parts and waits for the tail before notifications',async()=>{
    const f=await fixture();const lead=await f.askFirst();
    const budget='My budget is flexible 🏡 with financing available. '.repeat(125);
    const city='Preferred location near Noida and good transport links. '.repeat(115);
    expect(budget.length).toBeLessThan(8000);expect(city.length).toBeLessThan(8000);
    await f.reply(budget);await f.dispatch('QUESTION',lead.id,1);await f.reply(city);
    const rawParts=await db.whatsAppFollowupMessage.findMany({where:{conversationId:lead.id,kind:{in:['LEAD','LEAD_PART']}}});
    expect(rawParts.length).toBeGreaterThan(2);
    const parts=[rawParts.find(part=>part.kind==='LEAD')!];
    while(parts.length<rawParts.length){const next=rawParts.find(part=>part.dependsOnId===parts[parts.length-1].id);expect(next).toBeTruthy();parts.push(next!);}
    const fullBody=parts.map(part=>decrypt(part.encryptedBody).replace(/^\[Lead details \d+\/\d+\]\n/,'')).join('');
    expect(fullBody).toContain(`What is your budget?\n${budget.trim()}`);
    expect(fullBody).toContain(`Which city are you looking in?\n${city.trim()}`);
    for(const part of parts)expect(Array.from(decrypt(part.encryptedBody)).length).toBeLessThan(3600);
    const executive=await f.outgoing('EXECUTIVE',lead.id),owner=await f.outgoing('OWNER',lead.id);
    expect(executive.dependsOnId).toBe(parts[parts.length-1].id);expect(owner.dependsOnId).toBe(executive.id);
    for(const [index,part] of parts.entries()){
      await expect(dispatchFollowupMessage(executive.id,f.user.organizationId,f.provider)).rejects.toMatchObject({code:'PAUSED'});
      advance();await dispatchFollowupMessage(part.id,f.user.organizationId,f.provider);
      expect((await f.conversation()).forwardStatus).toBe(index===parts.length-1?'SUBMITTED':'QUEUED');
    }
    await f.dispatch('EXECUTIVE',lead.id);await f.dispatch('OWNER',lead.id);
    const deliveredParts=f.sent.filter(message=>parts.some(part=>part.id===message.messageId));
    expect(deliveredParts.map(message=>message.messageId)).toEqual(parts.map(part=>part.id));
    expect(deliveredParts.every(message=>message.to===parts[0].recipient)).toBe(true);
    expect(f.sent.slice(-2).map(message=>message.to)).toEqual(['+919876543216','+919876543217']);
  });

  it('keeps a buffered text answer when a media reply arrives just before it during submission',async()=>{
    const f=await fixture();advance();await f.incoming();await f.dispatch('GREETING');
    const question=await f.outgoing('QUESTION',undefined,0);
    const duringSubmission={sendMessage:async(input:SendInput)=>{
      await assertFollowupSubmission(input.messageId!,f.sender.id,input.followupClaimToken);
      await f.reply('',undefined,{hasMedia:true});await f.reply('70 lakh');
      return {id:'accepted-question',status:'SUBMITTED' as const};
    }} as unknown as WhatsAppProvider;
    await dispatchFollowupMessage(question.id,f.user.organizationId,duringSubmission);
    expect(await f.conversation()).toMatchObject({status:'ASKING',questionIndex:1});
    expect((await f.conversation()).answers).toEqual([expect.objectContaining({questionId:'budget',answer:'70 lakh'})]);
  });

  it('does not reactivate a contact who opts out while a question submission finishes',async()=>{
    const f=await fixture();advance();await f.incoming();await f.dispatch('GREETING');
    const question=await f.outgoing('QUESTION',undefined,0);
    const duringSubmission={sendMessage:async(input:SendInput)=>{
      await assertFollowupSubmission(input.messageId!,f.sender.id,input.followupClaimToken);await f.reply('STOP');
      return {id:'accepted-before-optout',status:'SUBMITTED' as const};
    }} as unknown as WhatsAppProvider;
    await dispatchFollowupMessage(question.id,f.user.organizationId,duringSubmission);
    expect(await f.conversation()).toMatchObject({status:'OPTED_OUT',answers:[]});
    expect(await db.whatsAppFollowupMessage.count({where:{status:'QUEUED'}})).toBe(0);
    expect(await db.whatsAppFollowupMessage.count({where:{kind:'LEAD'}})).toBe(0);
    expect(f.sent).toHaveLength(1);
  });

  it('holds unknown submission outcomes without automatic retry and only retries after explicit confirmation',async()=>{
    const f=await fixture();advance();await f.incoming();const greeting=await f.outgoing('GREETING');
    const uncertainProvider={sendMessage:vi.fn(async()=>{await assertFollowupSubmission(greeting.id,f.sender.id);throw new Error('Provider connection vanished');})} as unknown as WhatsAppProvider;
    await dispatchFollowupMessage(greeting.id,f.user.organizationId,uncertainProvider);
    await dispatchFollowupMessage(greeting.id,f.user.organizationId,uncertainProvider);
    expect(uncertainProvider.sendMessage).toHaveBeenCalledOnce();
    expect(await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:greeting.id}})).toMatchObject({status:'UNCERTAIN',attemptCount:1});
    expect(await f.conversation()).toMatchObject({status:'NEEDS_REVIEW'});
    await f.call(['messages',greeting.id,'resolve'],'PUT',{resolution:'NOT_SENT'});
    await f.dispatch('GREETING');await f.dispatch('QUESTION',undefined,0);
    expect(await f.conversation()).toMatchObject({status:'WAITING_ANSWER'});
    expect(await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:greeting.id}})).toMatchObject({status:'SUBMITTED',attemptCount:2,manualResolution:'NOT_SENT'});
  });

  it('manually confirms an uncertain question without re-sending and preserves its answer progression',async()=>{
    const f=await fixture();advance();await f.incoming();await f.dispatch('GREETING');
    const question=await f.outgoing('QUESTION',undefined,0);
    const uncertainProvider={sendMessage:vi.fn(async()=>{await assertFollowupSubmission(question.id,f.sender.id);return {id:'',status:'SUBMITTED'};})} as unknown as WhatsAppProvider;
    await dispatchFollowupMessage(question.id,f.user.organizationId,uncertainProvider);
    expect(await f.conversation()).toMatchObject({status:'NEEDS_REVIEW'});
    await f.call(['messages',question.id,'resolve'],'PUT',{resolution:'SENT'});
    await dispatchFollowupMessage(question.id,f.user.organizationId,uncertainProvider);
    expect(uncertainProvider.sendMessage).toHaveBeenCalledOnce();
    expect(await f.conversation()).toMatchObject({status:'WAITING_ANSWER',questionIndex:0});
    await f.reply('70 lakh');expect((await f.conversation()).answers).toHaveLength(1);
    const detail=await f.detail((await f.conversation()).id);
    expect(detail.messages.find(message=>message.id===question.id)).toMatchObject({status:'SUBMITTED',manuallyConfirmed:true});
  });

  it('clears a resolved immediate lead-sharing error without changing completion',async()=>{
    const f=await fixture({sendTiming:'IMMEDIATE'});advance();await f.incoming();const shared=await f.outgoing('LEAD');
    await dispatchFollowupMessage(shared.id,f.user.organizationId,{sendMessage:async()=>{throw new Error('Acceptance unknown');}} as unknown as WhatsAppProvider);
    expect(await f.conversation()).toMatchObject({forwardStatus:'UNCERTAIN',error:expect.any(String)});
    await f.call(['messages',shared.id,'resolve'],'PUT',{resolution:'SENT'});
    expect(await f.conversation()).toMatchObject({status:'COMPLETED',forwardStatus:'SUBMITTED',error:null});
  });

  it('marks interrupted submissions uncertain and honours account changes at the final provider guard',async()=>{
    const f=await fixture();advance();await f.incoming();const greeting=await f.outgoing('GREETING');
    await expect(dispatchFollowupMessage(greeting.id,f.user.organizationId,f.provider,async()=>{
      await db.sender.update({where:{id:f.sender.id},data:{status:'DISCONNECTING'}});
    })).rejects.toMatchObject({code:'DISCONNECTED'});
    expect(f.sendMessage).not.toHaveBeenCalled();
    await db.sender.update({where:{id:f.sender.id},data:{status:'CONNECTED'}});
    await db.whatsAppFollowupMessage.update({where:{id:greeting.id},data:{status:'PROCESSING',processingAt:new Date(Date.now()-6*60000),claimToken:'crashed-worker'}});
    await maintain();
    expect(await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:greeting.id}})).toMatchObject({status:'UNCERTAIN',claimToken:null});
    expect(await f.conversation()).toMatchObject({status:'NEEDS_REVIEW'});
    await expect(assertFollowupSubmission(greeting.id,f.foreignSender.id)).rejects.toMatchObject({code:'WORK_CANCELLED'});
  });

  it('scopes rules, conversations, delivery review, and list filters to the signed-in organisation',async()=>{
    const f=await fixture();advance();await f.incoming();const lead=await f.conversation(),greeting=await f.outgoing('GREETING');
    await dispatchFollowupMessage(greeting.id,f.user.organizationId,{sendMessage:async()=>{throw new Error('Unknown result');}} as unknown as WhatsAppProvider);
    await expect(f.call(['conversations',lead.id],'GET',undefined,f.foreignUser)).rejects.toMatchObject({status:404});
    await expect(f.call(['conversations',lead.id,'paused'],'PUT',{paused:true},f.foreignUser)).rejects.toMatchObject({status:404});
    await expect(f.call([f.rule.id,'enabled'],'PUT',{enabled:false},f.foreignUser)).rejects.toMatchObject({status:404});
    await expect(f.call(['messages',greeting.id,'resolve'],'PUT',{resolution:'SENT'},f.foreignUser)).rejects.toMatchObject({status:404});
    const outside=await f.call<FollowupState>([],'GET',undefined,f.foreignUser,`?ruleId=${f.rule.id}`);
    expect(outside).toMatchObject({rules:[],conversations:[],total:0});expect(JSON.stringify(outside)).not.toContain(f.sender.id);
    const sends=vi.fn();await dispatchFollowupMessage(greeting.id,f.foreignUser.organizationId,{sendMessage:sends} as unknown as WhatsAppProvider);expect(sends).not.toHaveBeenCalled();
    const manager=await db.user.create({data:{organizationId:f.user.organizationId,name:'Manager',role:'MANAGER',passwordHash:'unused'}});
    await expect(f.call([],'GET',undefined,manager)).rejects.toMatchObject({status:403});
  });
});
