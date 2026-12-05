import {EventEmitter} from 'node:events';
import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {Poll,type Client} from 'whatsapp-web.js';
import {db} from '@/lib/db';
import {decrypt} from '@/lib/security';
import {dispatchFollowupMessage,receiveFollowupMessage,whatsappFollowupAction} from '@/lib/whatsapp-followup';
import {normalizeWebPollVote} from '@/lib/whatsapp-incoming';
import {registerWebClient} from '@/lib/whatsapp';
import type {FollowupConfig,FollowupRule} from '@/lib/whatsapp-followup-shared';
import {clearTestModels} from './database-fixture';

vi.mock('@/lib/whatsapp-worker-wake',()=>({wakeWhatsAppWorker:vi.fn()}));

const start=new Date('2026-12-04T12:00:00Z').getTime();
const customer='+919800000001';
let now=start;
const clients:string[]=[];
const advance=()=>{now+=1000;vi.setSystemTime(now);};
type Handoff={senderId:string;kind:string;recipient:string;body:string;poll:boolean};

beforeEach(async()=>{
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(now=start);
  // Use the real Web provider selected by whatsappProvider, with in-memory
  // browser clients in place of a live WhatsApp connection.
  vi.stubEnv('WHATSAPP_LOGIN_MODE','headless');
  await clearTestModels(['WhatsAppAdContext','WhatsAppFollowupIncoming','WhatsAppFollowupMessage','WhatsAppFollowupConversation','WhatsAppFollowupRule','Job','AuditLog','Setting','User','Sender']);
  await db.organization.upsert({where:{id:'legacy'},create:{id:'legacy',name:'Dual-account integration'},update:{}});
});
afterEach(()=>{
  for(const id of clients.splice(0))registerWebClient(id,null);
  vi.unstubAllEnvs();vi.restoreAllMocks();vi.useRealTimers();
});
afterAll(()=>db.$disconnect());

async function fixture(sendTiming:FollowupConfig['sendTiming']='AFTER_ANSWERS'){
  const user=await db.user.create({data:{organizationId:'legacy',name:'Owner',role:'SUPER_ADMIN',passwordHash:'unused'}});
  const receiving=await db.sender.create({data:{organizationId:'legacy',name:'Meta leads 2705',phone:'+919876542705',provider:'WEB',status:'CONNECTED'}});
  const sharing=await db.sender.create({data:{organizationId:'legacy',name:'Lead sharing 2994',phone:'+919876542994',provider:'WEB',status:'CONNECTED'}});
  const handoffs:Handoff[]=[];
  let pollMessage:Record<string,unknown>|undefined;
  const clientFor=(sender:typeof receiving)=>{
    const client=Object.assign(new EventEmitter(),{
      info:{wid:{_serialized:`${sender.phone!.slice(1)}@c.us`}},
      getState:async()=> 'CONNECTED',
      getContactLidAndPhone:async()=>[],
      pupPage:{evaluate:async()=>{}},
      getNumberId:async(number:string)=>({_serialized:`${number}@c.us`}),
      sendMessage:vi.fn(async(to:string,content:string|Poll)=>{
        const recipient=`+${to.split('@')[0]}`;
        const pending=await db.whatsAppFollowupMessage.findMany({where:{senderId:sender.id,recipient,status:'PROCESSING'}});
        expect(pending).toHaveLength(1);
        const row=pending[0],isPoll=content instanceof Poll,body=isPoll?content.pollName:content;
        // This timestamp is written only by the real final submission guard.
        expect(row.sendStartedAt).toBeInstanceOf(Date);
        expect(decrypt(row.encryptedBody)).toBe(body);
        handoffs.push({senderId:sender.id,kind:row.kind,recipient,body,poll:isPoll});
        const rawId=crypto.randomUUID(),id={id:rawId,_serialized:`true_${to}_${rawId}`,fromMe:true};
        const sent={id,to,fromMe:true,type:isPoll?'poll_creation':'chat',body,rawData:{isNewMsg:true},...(isPoll?{messageSecret:content.options.messageSecret}:{})};
        if(isPoll)pollMessage=sent;
        return sent;
      }),
    });
    registerWebClient(sender.id,client as unknown as Client);clients.push(sender.id);
    return client;
  };
  const receivingClient=clientFor(receiving),sharingClient=clientFor(sharing);
  const config:FollowupConfig={accountId:receiving.id,sharingAccountId:sharing.id,name:'Resort enquiries',triggerMessage:'Thank you for your resort enquiry!',fallbackProject:'Shubhkadam Resorts',greeting:'Hello {name}, welcome to {project}.',completionMessage:'Thank you for your answers.',questions:[{id:'purpose',text:'What would you like to book?',options:['Stay booking','Day picnic']},{id:'dates',text:'What are your travel dates?'}],sendTiming,recipients:[{name:'Reservations',phone:'+919876543219',leadCount:1}],executiveNotificationPhone:'+919876543216',notificationPhone:'+919876543217',adMappings:[],reminderAfterMinutes:30,maxReminders:0};
  const call=async(path:string[],body:unknown)=>await whatsappFollowupAction(path,path.length?'PUT':'POST',new Request('http://localhost/api/simple/whatsapp-followups',{method:path.length?'PUT':'POST',body:JSON.stringify(body)}),user) as FollowupRule;
  await db.setting.create({data:{key:'simple:worker',value:{at:Date.now(),ready:true}}});
  const rule=await call([],config);await call([rule.id,'enabled'],{enabled:true});advance();
  await receiveFollowupMessage({accountId:receiving.id,messageId:crypto.randomUUID(),from:customer,name:'Travel guest',body:'',source:'AUTO_GREETING',triggerMessage:config.triggerMessage,timestamp:Date.now(),receivedAt:Date.now(),hasMedia:false});
  const conversation=await db.whatsAppFollowupConversation.findFirstOrThrow({where:{ruleId:rule.id}});
  const dispatch=async(kind:string,index?:number)=>{
    const row=await db.whatsAppFollowupMessage.findFirstOrThrow({where:{conversationId:conversation.id,kind,...(index===undefined?{}:{questionIndex:index})}});
    advance();
    // No providerOverride: the engine must choose the correct account itself.
    await dispatchFollowupMessage(row.id,user.organizationId);
    expect(await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:row.id}})).toMatchObject({status:'SUBMITTED',providerMessageId:expect.any(String)});
  };
  return {receiving,sharing,receivingClient,sharingClient,conversation,handoffs,dispatch,poll:()=>pollMessage};
}

describe('dual-account follow-up provider integration',()=>{
  it('asks and records a native poll on the receiving account, then shares lead and notifications through the sharing account',async()=>{
    const f=await fixture();
    await f.dispatch('GREETING');await f.dispatch('QUESTION',0);
    expect(f.poll()).toBeDefined();
    const vote={voter:`${customer.slice(1)}@c.us`,interractedAtTs:Date.now(),parentMessage:f.poll(),selectedOptions:[{localId:0,name:'Stay booking'}]};
    expect(await normalizeWebPollVote(f.sharing.id,vote)).toBeNull();
    advance();
    const choice=await normalizeWebPollVote(f.receiving.id,{...vote,interractedAtTs:Date.now()});
    expect(choice).toMatchObject({accountId:f.receiving.id,body:'Stay booking'});
    await receiveFollowupMessage(choice!);await f.dispatch('QUESTION',1);advance();
    const dates=`20 December. ${'Vegetarian meals and extra towels. '.repeat(150)}End of requested details.`;
    await receiveFollowupMessage({accountId:f.receiving.id,messageId:crypto.randomUUID(),from:customer,name:'Travel guest',body:dates,timestamp:Date.now(),receivedAt:Date.now(),hasMedia:false});
    await f.dispatch('THANKS');await f.dispatch('LEAD');
    await expect(f.dispatch('EXECUTIVE')).rejects.toMatchObject({code:'PAUSED'});
    await f.dispatch('LEAD_PART');await f.dispatch('EXECUTIVE');await f.dispatch('OWNER');
    expect(f.handoffs.filter(message=>message.senderId===f.receiving.id).map(message=>message.kind)).toEqual(['GREETING','QUESTION','QUESTION','THANKS']);
    expect(f.handoffs.filter(message=>message.senderId===f.sharing.id).map(message=>message.kind)).toEqual(['LEAD','LEAD_PART','EXECUTIVE','OWNER']);
    expect(f.handoffs.find(message=>message.kind==='QUESTION'&&message.poll)).toMatchObject({senderId:f.receiving.id,recipient:customer});
    expect(f.handoffs.find(message=>message.kind==='LEAD')?.body).toContain('Stay booking');
    expect(f.handoffs.find(message=>message.kind==='LEAD')?.body).toContain('20 December');
    expect(f.handoffs.find(message=>message.kind==='LEAD_PART')?.body).toContain('End of requested details.');
    expect(await db.whatsAppFollowupConversation.findUniqueOrThrow({where:{id:f.conversation.id}})).toMatchObject({senderId:f.receiving.id,status:'COMPLETED',forwardStatus:'SUBMITTED'});
    expect(f.receivingClient.sendMessage).toHaveBeenCalledTimes(4);expect(f.sharingClient.sendMessage).toHaveBeenCalledTimes(4);
  });

  it('dispatches immediate lead sharing and both notifications through the sharing provider without any receiving-account sends',async()=>{
    const f=await fixture('IMMEDIATE');
    expect(f.conversation).toMatchObject({senderId:f.receiving.id,status:'COMPLETED',config:{questions:[],sharingAccountId:f.sharing.id}});
    await f.dispatch('LEAD');await f.dispatch('EXECUTIVE');await f.dispatch('OWNER');
    expect(f.receivingClient.sendMessage).not.toHaveBeenCalled();expect(f.sharingClient.sendMessage).toHaveBeenCalledTimes(3);
    expect(f.handoffs.map(message=>({kind:message.kind,senderId:message.senderId,recipient:message.recipient}))).toEqual([
      {kind:'LEAD',senderId:f.sharing.id,recipient:'+919876543219'},
      {kind:'EXECUTIVE',senderId:f.sharing.id,recipient:'+919876543216'},
      {kind:'OWNER',senderId:f.sharing.id,recipient:'+919876543217'},
    ]);
  });
});
