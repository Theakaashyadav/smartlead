import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {db} from '@/lib/db';
import {decrypt} from '@/lib/security';
import {maintainWhatsAppAdContexts,recordWhatsAppAdContext,recentWhatsAppAdContext,sanitizeWhatsAppAd,sameWhatsAppAd,whatsappAdEvidence} from '@/lib/whatsapp-ad-context';
import {receiveFollowupMessage,whatsappFollowupAction} from '@/lib/whatsapp-followup';
import type {FollowupConfig,FollowupRule,WhatsAppAdContextDTO,WhatsAppAdMetadata} from '@/lib/whatsapp-followup-shared';
import {clearTestModels} from './database-fixture';

const {recognize}=vi.hoisted(()=>({recognize:vi.fn()}));
vi.mock('@/lib/whatsapp-creative-ocr',()=>({recognizeWhatsAppCreative:recognize}));
const thumbnail='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2m8AAAAASUVORK5CYII=';
const start=new Date('2026-12-04T12:00:00Z').getTime();
beforeEach(async()=>{
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(start);recognize.mockReset();recognize.mockResolvedValue({text:'Project: Sunrise Gardens\n2 BHK homes in Noida',confidence:95,status:'DONE'});
  await clearTestModels(['WhatsAppAdContext','WhatsAppFollowupIncoming','WhatsAppFollowupMessage','WhatsAppFollowupConversation','WhatsAppFollowupRule','FeedbackToken','Feedback','Followup','Message','Assignment','Lead','RuleRecipient','DistributionRule','SheetAccess','SyncLog','Sheet','Employee','AuthSession','ResetToken','User','Sender','GoogleCredential','Job','AuditLog','Setting','RateLimit']);
  await db.organization.upsert({where:{id:'legacy'},create:{id:'legacy',name:'Ad context tests'},update:{}});
});
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();});afterAll(()=>db.$disconnect());

async function fixture(){
  const user=await db.user.create({data:{organizationId:'legacy',name:'Owner',role:'SUPER_ADMIN',passwordHash:'unused'}});
  const sender=await db.sender.create({data:{organizationId:user.organizationId,name:'Ads account',provider:'WEB',status:'CONNECTED'}});
  const second=await db.sender.create({data:{organizationId:user.organizationId,name:'Other linked account',provider:'WEB',status:'CONNECTED'}});
  const outside=await db.organization.create({data:{name:'Outside'}}),foreign=await db.user.create({data:{organizationId:outside.id,name:'Outside owner',role:'SUPER_ADMIN',passwordHash:'unused'}});
  const phone='+919800000777';
  const config:FollowupConfig={accountId:sender.id,name:'Ads',triggerMessage:'Thank you for your property enquiry!',fallbackProject:'Configured fallback',greeting:'Hello {name}',completionMessage:'Thanks',questions:[{id:'budget',text:'Your budget?'}],sendTiming:'AFTER_ANSWERS',recipients:[{name:'Team',phone:'+919876543211',leadCount:1}],executiveNotificationPhone:null,notificationPhone:null,adMappings:[],reminderAfterMinutes:30,maxReminders:0};
  const call=<T=unknown>(path:string[],actor=user,query='')=>whatsappFollowupAction(path,'GET',new Request(`http://localhost/api/simple/whatsapp-followups${query}`),actor) as Promise<T>;
  const rule=await whatsappFollowupAction([],'POST',new Request('http://localhost/api/simple/whatsapp-followups',{method:'POST',body:JSON.stringify(config)}),user) as FollowupRule;
  const record=(ad:WhatsAppAdMetadata={id:'ad-777',title:'Instagram ad',thumbnail},extra:Partial<Parameters<typeof recordWhatsAppAdContext>[0]>={})=>recordWhatsAppAdContext({accountId:sender.id,phone,ad,providerMessageId:crypto.randomUUID(),sourceTimestamp:Date.now(),receivedAt:Date.now(),sourceKind:'AUTO_GREETING',name:'Lead Name',...extra});
  const stored=()=>db.whatsAppAdContext.findFirstOrThrow({where:{senderId:sender.id,phone}});
  const incoming=()=>receiveFollowupMessage({accountId:sender.id,messageId:crypto.randomUUID(),from:phone,name:'Lead Name',body:'Hi',hasMedia:false,timestamp:Date.now(),receivedAt:Date.now()});
  const activate=()=>db.whatsAppFollowupRule.update({where:{id:rule.id},data:{enabled:true,activatedAt:new Date(Date.now()-1000)}});
  return {user,sender,second,foreign,phone,config,rule,call,record,stored,incoming,activate};
}

describe('durable WhatsApp ad creative context',()=>{
  it('records encrypted creative metadata while paused without creating a lead, job, or outgoing message',async()=>{
    const f=await fixture();await f.record();const row=await f.stored();
    expect(row).toMatchObject({organizationId:f.user.organizationId,phone:f.phone,contactName:'Lead Name',sourceKind:'AUTO_GREETING',ocrStatus:'PENDING'});
    expect(row.encryptedAd).not.toContain('Instagram');expect(JSON.parse(decrypt(row.encryptedAd))).toMatchObject({id:'ad-777',thumbnail});
    expect(row.expiresAt.getTime()-row.sourceTimestamp.getTime()).toBe(30*86400000);
    expect(await db.whatsAppFollowupConversation.count()).toBe(0);expect(await db.whatsAppFollowupMessage.count()).toBe(0);expect(await db.job.count()).toBe(0);
    await f.record(undefined,{accountId:'missing'});expect(await db.whatsAppAdContext.count()).toBe(1);
  });

  it('isolates accounts and never replaces a newer campaign with an old card or history item',async()=>{
    const f=await fixture();await f.record({id:'new-campaign',title:'New Residences',sourceUrl:'https://www.instagram.com/p/new/',thumbnail});
    await f.record({id:'old-campaign',title:'Old Residences',sourceUrl:'https://www.instagram.com/p/old/'},{sourceKind:'HISTORY',sourceTimestamp:start-60000});
    expect(JSON.parse(decrypt((await f.stored()).encryptedAd))).toMatchObject({id:'new-campaign',title:'New Residences'});
    await f.record({id:'second-account',title:'Second project'},{accountId:f.second.id});
    expect(await db.whatsAppAdContext.count()).toBe(2);
    expect(await recentWhatsAppAdContext(f.sender.id,f.phone,start)).toMatchObject({id:'new-campaign'});
    expect(await recentWhatsAppAdContext(f.second.id,f.phone,start)).toMatchObject({id:'second-account'});
  });

  it('uses explicit ad IDs before referral links and keeps meaningful URL query identifiers',()=>{
    expect(sameWhatsAppAd({id:'same',sourceUrl:'https://www.facebook.com/ads?id=first'},{id:'same',sourceUrl:'https://www.instagram.com/p/updated/'})).toBe(true);
    expect(sameWhatsAppAd({id:'first',sourceUrl:'https://www.facebook.com/ads?id=same'},{id:'second',sourceUrl:'https://www.facebook.com/ads?id=same'})).toBe(false);
    expect(sameWhatsAppAd({sourceUrl:'https://www.facebook.com/ads?id=AD1'},{sourceUrl:'https://www.facebook.com/ads?id=AD2'})).toBe(false);
    expect(sameWhatsAppAd({sourceUrl:'https://www.facebook.com/ads?utm_source=ig&id=AD1&fbclid=old'},{sourceUrl:'https://www.facebook.com/ads?id=AD1&utm_source=fb&fbclid=new'})).toBe(true);
  });

  it('replaces different image-only creatives without inheriting old project text, but merges richer known campaigns',async()=>{
    const f=await fixture();await f.record({imageUrl:'https://scontent.fbcdn.net/first.jpg',title:'Old project',body:'Project: Old project'});
    vi.setSystemTime(start+1000);await f.record({imageUrl:'https://scontent.fbcdn.net/second.jpg'});
    const replaced=JSON.parse(decrypt((await f.stored()).encryptedAd));expect(replaced.imageUrl).toContain('/second.jpg');expect(replaced).not.toHaveProperty('title');expect(replaced).not.toHaveProperty('body');
    expect(sameWhatsAppAd({thumbnail},{thumbnail:`data:image/png;base64,${Buffer.from([137,80,78,71,13,10,26,10,1]).toString('base64')}`})).toBe(false);
    expect(sameWhatsAppAd({imageUrl:'https://scontent.fbcdn.net/same.jpg?token=old'},{imageUrl:'https://scontent.fbcdn.net/same.jpg?token=new',thumbnail})).toBe(true);
    vi.setSystemTime(start+2000);await f.record({id:'known',sourceUrl:'https://www.facebook.com/ads?id=known',title:'Known project'});
    vi.setSystemTime(start+3000);await f.record({id:'known',sourceUrl:'https://www.instagram.com/p/known/',thumbnail});
    expect(JSON.parse(decrypt((await f.stored()).encryptedAd))).toMatchObject({id:'known',title:'Known project',thumbnail,sourceUrl:'https://www.instagram.com/p/known/'});
  });

  it('associates recent live creative context only after the configured greeting enrolls a lead',async()=>{
    const f=await fixture();await f.activate();await f.record(undefined,{sourceKind:'HISTORY'});await f.incoming();
    expect(await db.whatsAppFollowupConversation.count()).toBe(0);expect(await recentWhatsAppAdContext(f.sender.id,f.phone,start)).toBeUndefined();
    await f.record(undefined,{sourceKind:'CARD'});await f.incoming();expect(await db.whatsAppFollowupConversation.count()).toBe(0);
    vi.setSystemTime(start+1000);await f.record(undefined,{sourceKind:'AUTO_GREETING'});await f.incoming();
    expect(await db.whatsAppFollowupConversation.count()).toBe(0);
    await receiveFollowupMessage({accountId:f.sender.id,messageId:'matching-business-greeting',from:f.phone,name:'Lead Name',body:'',triggerMessage:f.config.triggerMessage,source:'AUTO_GREETING',hasMedia:false,timestamp:Date.now(),receivedAt:Date.now()});
    expect(await db.whatsAppFollowupConversation.count()).toBe(1);expect(await db.whatsAppFollowupMessage.count()).toBe(2);
    expect((await db.whatsAppFollowupConversation.findFirstOrThrow()).ad).toMatchObject({id:'ad-777'});
    expect(await recentWhatsAppAdContext(f.sender.id,f.phone,start+16*60000+1000)).toBeUndefined();
  });

  it('enriches a matching unshared fallback lead after OCR without changing its questions, jobs, or routing',async()=>{
    const f=await fixture();await f.activate();await receiveFollowupMessage({accountId:f.sender.id,messageId:'first',triggerMessage:f.config.triggerMessage,from:f.phone,name:'Lead Name',body:'Hi',hasMedia:false,timestamp:start,ad:{id:'ad-777',title:'Instagram ad'}});
    const before=await db.whatsAppFollowupConversation.findFirstOrThrow({where:{senderId:f.sender.id}}),jobs=await db.job.count(),messages=await db.whatsAppFollowupMessage.count();
    await f.record();await maintainWhatsAppAdContexts();const after=await db.whatsAppFollowupConversation.findUniqueOrThrow({where:{id:before.id}});
    expect(after).toMatchObject({project:'Sunrise Gardens',questionIndex:before.questionIndex,status:before.status,answers:before.answers,recipient:before.recipient});
    expect(after.ad).toMatchObject({creativeText:'Project: Sunrise Gardens\n2 BHK homes in Noida',purposeSource:'IMAGE_TEXT'});
    expect(await db.job.count()).toBe(jobs);expect(await db.whatsAppFollowupMessage.count()).toBe(messages);
    const detail=await f.call<{purpose:string}>(['conversations',before.id]);expect(detail.purpose).toContain('Sunrise Gardens');
  });

  it('never changes a shared project or mixes a different campaign into an existing conversation',async()=>{
    const f=await fixture();await f.activate();await receiveFollowupMessage({accountId:f.sender.id,messageId:'first',triggerMessage:f.config.triggerMessage,from:f.phone,name:null,body:'Hi',hasMedia:false,timestamp:start,ad:{id:'original',title:'Instagram ad'}});
    const conversation=await db.whatsAppFollowupConversation.findFirstOrThrow({where:{senderId:f.sender.id}});
    await db.whatsAppFollowupConversation.update({where:{id:conversation.id},data:{forwardStatus:'SUBMITTED'}});
    await f.record({id:'original',title:'Better project name'});expect((await db.whatsAppFollowupConversation.findUniqueOrThrow({where:{id:conversation.id}})).project).toBe(f.config.fallbackProject);
    await f.record({id:'different',title:'Wrong campaign'});expect((await db.whatsAppFollowupConversation.findUniqueOrThrow({where:{id:conversation.id}})).ad).toMatchObject({id:'original'});
    expect(await db.whatsAppFollowupMessage.count()).toBe(2);
  });

  it('rejects an OCR result for an obsolete version and recognizes the replacement creative independently',async()=>{
    const f=await fixture();await f.record();let finish!:(value:unknown)=>void,entered!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;});
    recognize.mockImplementationOnce(()=>{entered();return new Promise(resolve=>{finish=resolve;});});
    const pending=maintainWhatsAppAdContexts();await started;vi.setSystemTime(start+1000);await f.record({id:'replacement',thumbnail});
    finish({text:'Project: WRONG OLD OCR',confidence:99,status:'DONE'});await pending;
    expect(JSON.parse(decrypt((await f.stored()).encryptedAd))).toMatchObject({id:'replacement'});expect(decrypt((await f.stored()).encryptedAd)).not.toContain('WRONG');expect((await f.stored()).ocrStatus).toBe('PENDING');
    await maintainWhatsAppAdContexts();expect((await f.stored()).ocrStatus).toBe('DONE');expect(JSON.parse(decrypt((await f.stored()).encryptedAd))).toMatchObject({creativeText:expect.stringContaining('Sunrise Gardens')});
  });

  it('keeps the fallback when image recognition is unavailable and removes expired contexts only',async()=>{
    const f=await fixture();await f.record();recognize.mockResolvedValueOnce({text:'',confidence:0,status:'UNAVAILABLE',reason:'No readable creative image'});await maintainWhatsAppAdContexts();
    expect(await f.stored()).toMatchObject({ocrStatus:'UNAVAILABLE',ocrError:'No readable creative image'});expect(whatsappAdEvidence(JSON.parse(decrypt((await f.stored()).encryptedAd))).project).toBeUndefined();
    vi.setSystemTime(start+31*86400000);await maintainWhatsAppAdContexts();expect(await db.whatsAppAdContext.count()).toBe(0);expect(await db.whatsAppFollowupRule.count()).toBe(1);
  });

  it('scopes list/detail APIs and exposes thumbnails only on authorized detail with mapped purpose',async()=>{
    const f=await fixture();await f.record();await db.whatsAppFollowupRule.update({where:{id:f.rule.id},data:{config:{...f.config,adMappings:[{match:'ad-777',project:'Mapped development'}]}}});
    const list=await f.call<{contexts:WhatsAppAdContextDTO[];total:number}>(['ad-contexts']);expect(list.total).toBe(1);expect(list.contexts[0].ad).not.toHaveProperty('thumbnail');expect(list.contexts[0]).toMatchObject({purpose:'Mapped development',ad:{purposeSource:'MAPPING'}});
    const detail=await f.call<WhatsAppAdContextDTO>(['ad-contexts',list.contexts[0].id]);expect(detail.ad.thumbnail).toBe(thumbnail);
    expect(await f.call(['ad-contexts'],f.foreign)).toMatchObject({contexts:[],total:0});await expect(f.call(['ad-contexts',detail.id],f.foreign)).rejects.toMatchObject({status:404});
    expect(await f.call(['ad-contexts'],f.user,`?accountId=${f.second.id}`)).toMatchObject({contexts:[],total:0});
    const manager=await db.user.create({data:{organizationId:f.user.organizationId,name:'Manager',role:'MANAGER',passwordHash:'unused'}});await expect(f.call(['ad-contexts'],manager)).rejects.toMatchObject({status:403});
  });

  it('does not apply an arbitrary flow mapping to ad cards on an account with multiple flows',async()=>{
    const f=await fixture();await f.record();
    await db.whatsAppFollowupRule.update({where:{id:f.rule.id},data:{config:{...f.config,adMappings:[{match:'ad-777',project:'Stay development'}]}}});
    await db.whatsAppFollowupRule.create({data:{organizationId:f.user.organizationId,senderId:f.sender.id,name:'Event enquiries',config:{...f.config,triggerMessage:'Thank you for your event enquiry',adMappings:[{match:'ad-777',project:'Event development'}]}}});
    const list=await f.call<{contexts:WhatsAppAdContextDTO[]}>(['ad-contexts']);
    expect(list.contexts).toHaveLength(1);expect(list.contexts[0].purpose).toBeNull();expect(list.contexts[0].ad).not.toHaveProperty('purposeSource');
    const detail=await f.call<WhatsAppAdContextDTO>(['ad-contexts',list.contexts[0].id]);
    expect(detail.purpose).toBeNull();expect(detail.ad).not.toHaveProperty('purposeSource');expect(detail.ad.thumbnail).toBe(thumbnail);
  });

  it('retains only safe image metadata and derives purpose from evidence rather than a generic greeting',()=>{
    expect(sanitizeWhatsAppAd({imageUrl:'http://127.0.0.1/private',thumbnailUrl:'https://example.com/tracker',sourceUrl:'javascript:alert(1)',thumbnail:'data:image/png;base64,bm90YW5pbWFnZQ=='})).toEqual({});
    expect(whatsappAdEvidence({title:'Instagram ad',body:'Welcome! Please fill out the form.'})).toMatchObject({purpose:null,project:undefined});
    expect(whatsappAdEvidence({creativeText:'2 BHK homes near Noida'})).toMatchObject({purpose:'2 BHK homes near Noida',project:undefined,ad:{purposeSource:'IMAGE_TEXT'}});
    expect(whatsappAdEvidence({title:'Launch',body:'Project: Explicit Homes'})).toMatchObject({project:'Explicit Homes',ad:{purposeSource:'DESCRIPTION'}});
  });
});
