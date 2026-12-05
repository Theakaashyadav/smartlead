import {EventEmitter} from 'node:events';
import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {db} from '@/lib/db';
import {decrypt} from '@/lib/security';
import {assertFollowupSubmission,dispatchFollowupMessage,whatsappFollowupAction} from '@/lib/whatsapp-followup';
import {attachWebIncomingMessages,captureSocketAdMetadata,captureWebAdMetadata,clearIncomingAdContext,normalizeSocketIncomingMessage,normalizeWebIncomingMessage,persistIncomingMessage} from '@/lib/whatsapp-incoming';
import type {FollowupConfig,FollowupRule} from '@/lib/whatsapp-followup-shared';
import type {WhatsAppProvider} from '@/lib/whatsapp';
import {clearTestModels} from './database-fixture';

const start=new Date('2026-12-04T12:00:00.000Z').getTime();
let now=start;
const advance=()=>{now+=1000;vi.setSystemTime(now);};
const propertyTrigger='Thank you for your property enquiry with Sunrise Residences!';
const resortTrigger='Thank you for your Stay booking At resort enquiry with Shubhkadam Resorts! 🌿 Please share your travel dates and number of guests.';

beforeEach(async()=>{
  vi.useFakeTimers({toFake:['Date']});now=start;vi.setSystemTime(now);
  clearIncomingAdContext();
  await clearTestModels(['WhatsAppAdContext','WhatsAppFollowupIncoming','WhatsAppFollowupMessage','WhatsAppFollowupConversation','WhatsAppFollowupRule','Job','AuditLog','Setting','User','Sender']);
  await db.organization.upsert({where:{id:'legacy'},create:{id:'legacy',name:'Trigger integration'},update:{}});
});
afterEach(()=>{clearIncomingAdContext();vi.restoreAllMocks();vi.useRealTimers();});
afterAll(()=>db.$disconnect());

async function fixture(){
  const user=await db.user.create({data:{organizationId:'legacy',name:'Owner',role:'SUPER_ADMIN',passwordHash:'unused'}});
  const sender=await db.sender.create({data:{organizationId:'legacy',name:'Shared Meta number',provider:'WEB',status:'CONNECTED',phone:'+919876543210'}});
  const config:FollowupConfig={accountId:sender.id,name:'Property enquiries',triggerMessage:propertyTrigger,fallbackProject:'Sunrise Residences',greeting:'Hello {name}, welcome to {project}.',completionMessage:'Thank you.',questions:[{id:'dates',text:'What are your preferred dates?'},{id:'guests',text:'How many guests?'}],sendTiming:'AFTER_ANSWERS',recipients:[{name:'Sales',phone:'+919876543219',leadCount:1}],executiveNotificationPhone:null,notificationPhone:null,adMappings:[],reminderAfterMinutes:5,maxReminders:0};
  const call=async(path:string[],body:unknown)=>await whatsappFollowupAction(path,path.length?'PUT':'POST',new Request('http://localhost/api/simple/whatsapp-followups',{method:path.length?'PUT':'POST',body:JSON.stringify(body)}),user) as FollowupRule;
  await db.setting.create({data:{key:'simple:worker',value:{at:Date.now(),ready:true}}});
  const property=await call([],config);
  const resort=await call([],{...config,name:'Resort stay',triggerMessage:resortTrigger,fallbackProject:'Shubhkadam Resorts'});
  const paused=await call([],{...config,name:'Paused campaign',triggerMessage:'Thank you for your event enquiry.'});
  await call([property.id,'enabled'],{enabled:true});
  await call([resort.id,'enabled'],{enabled:true});
  advance();
  const provider={sendMessage:async input=>{
    await assertFollowupSubmission(input.messageId!,sender.id,input.followupClaimToken);
    return {id:`receipt-${crypto.randomUUID()}`,status:'SUBMITTED'};
  }} as WhatsAppProvider;
  const dispatch=async(conversationId:string,kind:string,index?:number)=>{
    const message=await db.whatsAppFollowupMessage.findFirstOrThrow({where:{conversationId,kind,...(index===undefined?{}:{questionIndex:index})}});
    advance();await dispatchFollowupMessage(message.id,user.organizationId,provider);
  };
  return {sender,property,resort,paused,dispatch};
}

function socketMessage(phone:string,body:string,fromMe:boolean,id=crypto.randomUUID()){
  return {key:{id,remoteJid:`${phone.slice(1)}@s.whatsapp.net`,fromMe},messageTimestamp:Math.floor(Date.now()/1000),pushName:fromMe?'Business name':'Travel guest',message:{conversation:body}};
}
function browserMessage(phone:string,body:string,fromMe:boolean,id=crypto.randomUUID()){
  return {id:{id,fromMe},from:fromMe?'919876543210@c.us':`${phone.slice(1)}@c.us`,to:fromMe?`${phone.slice(1)}@c.us`:'919876543210@c.us',timestamp:Math.floor(Date.now()/1000),type:'chat',body,fromMe,rawData:{isNewMsg:true,notifyName:fromMe?'Business name':'Travel guest'}};
}

describe('automatic message transport and workflow integration',()=>{
  for(const transport of ['socket','browser'] as const)it(`routes unattributed ${transport} greetings to the matching active flow and keeps customer answers separate`,async()=>{
    const f=await fixture();
    const propertyPhone='+919800000001',resortPhone='+919800000002';
    const greeting=async(phone:string,body:string,id=crypto.randomUUID())=>{
      const options={receivedAt:Date.now(),contactName:()=> 'Travel guest'};
      return transport==='socket'
        ?captureSocketAdMetadata(f.sender.id,socketMessage(phone,body,true,id),options)
        :captureWebAdMetadata(f.sender.id,browserMessage(phone,body,true,id),options);
    };
    await greeting(propertyPhone,'Unrelated automatic message');
    await greeting(propertyPhone,'Thank you for your event enquiry.');
    expect(await db.whatsAppFollowupConversation.count()).toBe(0);
    expect(await db.whatsAppFollowupIncoming.count()).toBe(0);
    expect(await db.job.count()).toBe(0);

    const sourceId=crypto.randomUUID();
    await greeting(propertyPhone,propertyTrigger,sourceId);
    await greeting(resortPhone,resortTrigger);
    await greeting(propertyPhone,propertyTrigger,sourceId);
    expect(await db.whatsAppFollowupConversation.count()).toBe(2);
    const property=await db.whatsAppFollowupConversation.findFirstOrThrow({where:{phone:propertyPhone}});
    const resort=await db.whatsAppFollowupConversation.findFirstOrThrow({where:{phone:resortPhone}});
    expect(property).toMatchObject({ruleId:f.property.id,project:'Sunrise Residences',name:'Travel guest',answers:[],ad:null});
    expect(resort).toMatchObject({ruleId:f.resort.id,project:'Shubhkadam Resorts',name:'Travel guest',answers:[],ad:null});
    const source=await db.whatsAppFollowupIncoming.findFirstOrThrow({where:{conversationId:property.id}});
    expect(source).toMatchObject({providerMessageId:`auto-greeting:${sourceId}`,questionIndex:null,processed:true});
    expect(decrypt(source.encryptedBody)).toBe(propertyTrigger);
    expect(await db.whatsAppFollowupMessage.count({where:{conversationId:property.id}})).toBe(2);

    await f.dispatch(property.id,'GREETING');await f.dispatch(property.id,'QUESTION',0);
    advance();await greeting(propertyPhone,resortTrigger);await greeting(propertyPhone,propertyTrigger);
    expect(await db.whatsAppFollowupConversation.count()).toBe(2);
    expect(await db.whatsAppFollowupConversation.findUniqueOrThrow({where:{id:property.id}})).toMatchObject({ruleId:f.property.id,status:'WAITING_ANSWER',questionIndex:0,answers:[]});
    advance();
    const event=transport==='socket'
      ?await normalizeSocketIncomingMessage(f.sender.id,socketMessage(propertyPhone,'20 December',false))
      :await normalizeWebIncomingMessage(f.sender.id,browserMessage(propertyPhone,'20 December',false));
    expect(event).toMatchObject({body:'20 December'});
    expect(event?.source).toBeUndefined();expect(event?.triggerMessage).toBeUndefined();
    await persistIncomingMessage(event!,()=>true);
    expect(await db.whatsAppFollowupConversation.findUniqueOrThrow({where:{id:property.id}})).toMatchObject({ruleId:f.property.id,questionIndex:1,answers:[expect.objectContaining({questionId:'dates',answer:'20 December'})]});
    expect(await db.whatsAppFollowupConversation.findUniqueOrThrow({where:{id:resort.id}})).toMatchObject({questionIndex:0,answers:[]});
  });

  it('starts a browser lead from its late automatic greeting after an unmatched customer inquiry was ignored',async()=>{
    const f=await fixture(),phone='+919800000003';
    const client=new EventEmitter() as any;
    client.getContactLidAndPhone=async()=>[];
    let active=true;
    attachWebIncomingMessages(f.sender.id,client,()=>active);
    client.emit('message',browserMessage(phone,'Could you share details?',false));
    await new Promise(resolve=>setTimeout(resolve,850));
    expect(await db.whatsAppFollowupConversation.count()).toBe(0);
    advance();client.emit('message_create',browserMessage(phone,resortTrigger,true));
    await vi.waitFor(async()=>expect(await db.whatsAppFollowupConversation.count()).toBe(1));
    expect(await db.whatsAppFollowupConversation.findFirstOrThrow()).toMatchObject({ruleId:f.resort.id,phone,name:'Travel guest',answers:[]});
    expect(await db.whatsAppFollowupIncoming.count()).toBe(1);
    active=false;
  });
});
