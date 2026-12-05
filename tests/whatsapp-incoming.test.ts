import {EventEmitter} from 'node:events';
import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';

const received=vi.hoisted(()=>({capture:vi.fn(),bulkReply:vi.fn(),recordAd:vi.fn(),guard:vi.fn(),make:vi.fn(),instances:[] as any[]}));
vi.mock('@/lib/whatsapp-followup',()=>({receiveFollowupMessage:received.capture,assertFollowupSubmission:received.guard}));
vi.mock('@/lib/bulk-messaging',()=>({receiveBulkMessagingReply:received.bulkReply}));
vi.mock('@/lib/whatsapp-ad-context',()=>({recordWhatsAppAdContext:received.recordAd}));
vi.mock('baileys',async original=>({...await original<typeof import('baileys')>(),default:received.make,fetchLatestWaWebVersion:vi.fn(async()=>({version:[2,3000,1056942037],isLatest:true}))}));

import {incomingPhoneFromJid,normalizeSocketIncomingMessage,normalizeWebIncomingMessage,normalizeWebPollVote,captureWebFollowupPoll,attachWebIncomingMessages,captureSocketAutomatedAdContext,captureWebAutomatedAdContext,captureSocketAdMetadata,captureWebAdMetadata,clearIncomingAdContext,persistIncomingMessage} from '@/lib/whatsapp-incoming';
import {SocketWhatsAppProvider,closeSocketWhatsApp} from '@/lib/whatsapp-socket';
import {db} from '@/lib/db';
import {decrypt,encrypt} from '@/lib/security';
import {ensureWhatsAppFollowupStorage} from '@/lib/whatsapp-followup-storage';
import {registerWebClient,WebWhatsAppProvider} from '@/lib/whatsapp';
import {Poll} from 'whatsapp-web.js';
import {bindWebFollowupPoll} from '@/lib/whatsapp-followup-polls';

const now=()=>Math.floor(Date.now()/1000);
const socketMessage=(overrides:Record<string,unknown>={})=>({key:{id:'incoming-one',remoteJid:'919876543211@s.whatsapp.net',fromMe:false},messageTimestamp:now(),pushName:'Yash Patne',message:{conversation:'Hello! Can I get more info on this?'},...overrides});
const webMessage=(overrides:Record<string,unknown>={})=>({id:{id:'incoming-one',_serialized:'false_919876543211@c.us_incoming-one',fromMe:false},from:'919876543211@c.us',timestamp:now(),type:'chat',body:'Hello',rawData:{isNewMsg:true,notifyName:'Yash Patne'},...overrides});
const automatedAd=(phone='919876543211@s.whatsapp.net',extra:Record<string,unknown>={})=>socketMessage({key:{id:'meta-greeting',remoteJid:phone,fromMe:true},pushName:'The business name',message:{extendedTextMessage:{text:'Welcome! Please fill out the form below.',contextInfo:{externalAdReply:{sourceType:'ad',sourceId:'ad-home-1',title:'Meadows Apartments',containsAutoReply:true,...extra}}}}});
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');

beforeEach(()=>{received.capture.mockReset().mockResolvedValue(undefined);received.bulkReply.mockReset().mockResolvedValue(undefined);received.recordAd.mockReset().mockResolvedValue(undefined);received.guard.mockReset().mockResolvedValue(undefined);});
afterEach(async()=>{await closeSocketWhatsApp();clearIncomingAdContext();vi.useRealTimers();vi.unstubAllEnvs();vi.restoreAllMocks();});
afterAll(()=>db.$disconnect());

async function browserPollFixture(){
  await ensureWhatsAppFollowupStorage();
  await db.organization.upsert({where:{id:'legacy'},create:{id:'legacy',name:'Browser poll'},update:{}});
  const sender=await db.sender.create({data:{organizationId:'legacy',name:'Poll account',provider:'WEB',status:'CONNECTED',phone:'+919876543210'}});
  const rule=await db.whatsAppFollowupRule.create({data:{organizationId:'legacy',senderId:sender.id,name:'Poll',enabled:true,activatedAt:new Date(),config:{}}});
  const conversation=await db.whatsAppFollowupConversation.create({data:{id:crypto.randomUUID(),organizationId:'legacy',senderId:sender.id,ruleId:rule.id,phone:'+919876543211',name:'Customer',project:'Homes',questionIndex:0,status:'WAITING_ANSWER',questionSentAt:new Date(Date.now()-1000),config:{},answers:[],lastInboundAt:new Date()}});
  const options=['Investment','Own use'],secret=Array.from({length:32},(_,index)=>index+1),id=`true_919876543211@c.us_poll-${crypto.randomUUID()}`;
  const message=await db.whatsAppFollowupMessage.create({data:{id:crypto.randomUUID(),organizationId:'legacy',conversationId:conversation.id,senderId:sender.id,kind:'QUESTION',questionIndex:0,recipient:conversation.phone,encryptedBody:encrypt('What is your purpose?'),encryptedPayload:encrypt(JSON.stringify({kind:'POLL',options,web:{secret:Buffer.from(secret).toString('base64')}})),status:'PROCESSING',claimToken:'direct:browser-poll',processingAt:new Date(),sendStartedAt:new Date(Date.now()-1000)}});
  const parent={id:{_serialized:id,fromMe:true,remote:'919876543211@c.us'},fromMe:true,type:'poll_creation',to:'919876543211@c.us',messageSecret:secret,rawData:{isNewMsg:false}};
  const vote=(values:Record<string,unknown>={})=>({voter:'919876543211@c.us',selectedOptions:[{localId:0,name:options[0]}],interractedAtTs:Date.now(),parentMessage:parent,...values});
  return {sender,rule,conversation,message,options,secret,id,parent,vote};
}

describe('browser and native poll choices',()=>{
  it('adopts the same secret-bound poll when creation and send-result callbacks race to bind its ID',async()=>{
    const f=await browserPollFixture();
    // Both callbacks saw the question before either callback reserved its key.
    vi.spyOn(db.whatsAppFollowupMessage,'findFirst').mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    vi.spyOn(db.whatsAppFollowupMessage,'findMany').mockResolvedValue([f.message]);
    const writes=vi.spyOn(db.whatsAppFollowupMessage,'updateMany');
    const results=await Promise.all([
      bindWebFollowupPoll(f.sender.id,f.conversation.phone,f.parent),
      bindWebFollowupPoll(f.sender.id,f.conversation.phone,f.parent),
    ]);
    expect((await Promise.all(writes.mock.results.map(result=>result.value))).map(result=>result.count).sort()).toEqual([0,1]);
    for(const result of results)expect(result?.row).toMatchObject({id:f.message.id,providerMessageId:f.id});
    expect(await bindWebFollowupPoll(f.sender.id,f.conversation.phone,{...f.parent,messageSecret:Array(32).fill(9)})).toBeNull();
  });

  it('binds the pre-persisted secret to its own poll and accepts a new vote on an old cached parent',async()=>{
    const f=await browserPollFixture();
    expect(await captureWebFollowupPoll(f.sender.id,{...f.parent,rawData:{isNewMsg:true}})).toBe(true);
    const row=await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:f.message.id}});
    expect(row.providerMessageId).toBe(f.id);expect(row.encryptedPayload).not.toContain(f.options[0]);
    expect(await normalizeWebPollVote(f.sender.id,f.vote())).toMatchObject({from:f.conversation.phone,body:f.options[0],choice:{messageId:f.id,option:f.options[0]}});
    // The browser may not retain the parent model after restart. Its registered
    // key and local option index still identify the current question exactly.
    expect(await normalizeWebPollVote(f.sender.id,f.vote({parentMessage:undefined,parentMsgKey:{_serialized:f.id},selectedOptions:[{localId:1}]}))).toMatchObject({body:f.options[1],choice:{messageId:f.id,option:f.options[1]}});
  });

  it('accepts an early vote through the secret binding and rejects other accounts, contacts, own/group votes, withdrawal and stale polls',async()=>{
    const f=await browserPollFixture();
    expect(await normalizeWebPollVote(f.sender.id,f.vote())).toMatchObject({choice:{messageId:f.id}});
    for(const vote of [f.vote({voter:'919876543210@c.us'}),f.vote({voter:'919876543212@c.us'}),f.vote({selectedOptions:[]}),f.vote({selectedOptions:[{localId:0},{localId:1}]}),f.vote({selectedOptions:[{localId:0,name:'Unknown'}]}),f.vote({parentMessage:{...f.parent,to:'123456@g.us'}}),f.vote({parentMessage:{...f.parent,messageSecret:Array(32).fill(9)}})])expect(await normalizeWebPollVote(f.sender.id,vote)).toBeNull();
    expect(await normalizeWebPollVote('another-account',f.vote())).toBeNull();
    expect(await normalizeWebPollVote(f.sender.id,f.vote(),{isActive:()=>false})).toBeNull();
    const lid=f.vote({voter:{_serialized:'12345@lid'},parentMessage:{...f.parent,to:'12345@lid'}});
    expect(await normalizeWebPollVote(f.sender.id,lid,{resolvePhone:async()=> '919876543211@c.us'})).toMatchObject({from:f.conversation.phone});
    await db.whatsAppFollowupConversation.update({where:{id:f.conversation.id},data:{questionIndex:1}});
    expect(await normalizeWebPollVote(f.sender.id,f.vote())).toBeNull();
  });

  it('captures one durable answer through vote_update and fences a retired browser/native session',async()=>{
    const f=await browserPollFixture(),client=new EventEmitter() as any;client.getContactLidAndPhone=async()=>[];
    let active=true;attachWebIncomingMessages(f.sender.id,client,()=>active);
    const at=Date.now();vi.spyOn(Date,'now').mockReturnValue(at);client.emit('vote_update',f.vote());
    await vi.waitFor(()=>expect(received.capture).toHaveBeenCalledOnce());
    expect(received.capture.mock.calls[0][0]).toMatchObject({receivedAt:at,choice:{messageId:f.id,option:f.options[0]}});
    active=false;client.emit('vote_update',f.vote({selectedOptions:[{localId:1}]}));
    await new Promise(resolve=>setTimeout(resolve,20));expect(received.capture).toHaveBeenCalledOnce();
  });

  it('uses the supported single-choice Poll API and binds its result without a plain-text fallback',async()=>{
    const f=await browserPollFixture(),client=new EventEmitter() as any;
    client.getState=async()=> 'CONNECTED';client.getContactLidAndPhone=async()=>[];client.pupPage={evaluate:async()=>{}};client.getNumberId=async()=>({_serialized:'919876543211@c.us'});
    client.sendMessage=vi.fn(async(_to:string,content:Poll)=>{
      expect(content).toBeInstanceOf(Poll);expect(content.pollName).toBe('What is your purpose?');
      expect(content.pollOptions.map(option=>option.name)).toEqual(f.options);expect(content.options.allowMultipleAnswers).toBe(false);
      const saved=JSON.parse(decrypt((await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:f.message.id}})).encryptedPayload!));
      expect([...Buffer.from(saved.web.secret,'base64')]).toEqual(content.options.messageSecret);
      return {...f.parent,messageSecret:content.options.messageSecret};
    });
    registerWebClient(f.sender.id,client);
    try{
      const result=await new WebWhatsAppProvider(f.sender).sendMessage({to:f.conversation.phone,body:'What is your purpose?',poll:{options:f.options},parameters:[],purpose:'WHATSAPP_FOLLOWUP',messageId:f.message.id,followupClaimToken:f.message.claimToken!});
      expect(result.id).toBe(f.id);expect(client.sendMessage).toHaveBeenCalledOnce();expect(received.guard).toHaveBeenCalled();
    }finally{registerWebClient(f.sender.id,null);}
  });

  it('rejects a browser retired during the final poll guard before its network handoff',async()=>{
    const f=await browserPollFixture(),client=new EventEmitter() as any;
    client.getState=async()=> 'CONNECTED';client.getContactLidAndPhone=async()=>[];client.pupPage={evaluate:async()=>{}};client.getNumberId=async()=>({_serialized:'919876543211@c.us'});client.sendMessage=vi.fn();
    registerWebClient(f.sender.id,client);received.guard.mockImplementationOnce(async()=>{registerWebClient(f.sender.id,null);});
    try{
      await expect(new WebWhatsAppProvider(f.sender).sendMessage({to:f.conversation.phone,body:'What is your purpose?',poll:{options:f.options},parameters:[],purpose:'WHATSAPP_FOLLOWUP',messageId:f.message.id,followupClaimToken:f.message.claimToken!})).rejects.toMatchObject({code:'DISCONNECTED'});
      expect(client.sendMessage).not.toHaveBeenCalled();
    }finally{registerWebClient(f.sender.id,null);}
  });
});

describe('live incoming WhatsApp normalization',()=>{
  it('captures a fresh outgoing text greeting without ad metadata as a trigger, never as a customer answer',async()=>{
    const body='Thank you for your Stay booking At resort enquiry with Shubhkadam Resorts! 🌿 Please share your travel dates and number of guests.';
    const message=socketMessage({key:{id:'resort-auto-greeting',remoteJid:'919876543211@s.whatsapp.net',fromMe:true},pushName:'Business name',message:{conversation:body}});
    const receivedAt=Date.now();
    expect(await captureSocketAdMetadata('sales',message,{receivedAt,contactName:()=> 'Travel guest'})).toBe(true);
    expect(received.recordAd).not.toHaveBeenCalled();
    expect(received.capture).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({accountId:'sales',messageId:'resort-auto-greeting',source:'AUTO_GREETING',from:'+919876543211',name:'Travel guest',triggerMessage:body,body:'',receivedAt,hasMedia:false,timestamp:message.messageTimestamp*1000}));
    expect(received.capture.mock.calls[0][0].ad).toBeUndefined();
    expect(await normalizeSocketIncomingMessage('sales',message)).toBeNull();
  });

  it('ignores history, expired greetings, group/self chats, edits and media captions when detecting outgoing triggers',async()=>{
    const outgoing=socketMessage({key:{id:'outgoing',remoteJid:'919876543211@s.whatsapp.net',fromMe:true}});
    expect(await captureSocketAdMetadata('sales',outgoing,{history:true})).toBe(false);
    expect(await captureSocketAdMetadata('sales',{...outgoing,messageTimestamp:now()-16*60})).toBe(false);
    expect(await captureSocketAdMetadata('sales',outgoing,{ownJids:['919876543211:2@s.whatsapp.net']})).toBe(false);
    expect(await captureSocketAdMetadata('sales',{...outgoing,key:{...outgoing.key,remoteJid:'120363111111111111@g.us'}})).toBe(false);
    expect(await captureSocketAdMetadata('sales',{...outgoing,message:{imageMessage:{caption:'Greeting text'}}})).toBe(false);
    expect(await captureSocketAdMetadata('sales',{...outgoing,message:{protocolMessage:{editedMessage:{conversation:'Greeting text'}}}})).toBe(false);
    expect(await captureSocketAdMetadata('sales',outgoing,{isActive:()=>false})).toBe(false);
    expect(received.capture).not.toHaveBeenCalled();
  });

  it('captures browser greetings without attribution, preserving recipient identity and filtering old/self/nontext messages',async()=>{
    await normalizeWebIncomingMessage('browser-sales',webMessage());
    const greeting=webMessage({fromMe:true,to:'919876543211@c.us',id:{id:'browser-trigger',fromMe:true},body:'Thank you for your resort enquiry',rawData:{isNewMsg:true}});
    expect(await captureWebAdMetadata('browser-sales',greeting)).toBe(true);
    expect(received.capture).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({messageId:'browser-trigger',source:'AUTO_GREETING',from:'+919876543211',name:'Yash Patne',triggerMessage:greeting.body,body:''}));
    expect(await captureWebAdMetadata('browser-sales',{...greeting,rawData:{isNewMsg:false}})).toBe(false);
    expect(await captureWebAdMetadata('browser-sales',greeting,{history:true})).toBe(false);
    expect(await captureWebAdMetadata('browser-sales',{...greeting,timestamp:now()-16*60})).toBe(false);
    expect(await captureWebAdMetadata('browser-sales',greeting,{ownJids:['919876543211@s.whatsapp.net']})).toBe(false);
    expect(await captureWebAdMetadata('browser-sales',{...greeting,type:'image'})).toBe(false);
    expect(await captureWebAdMetadata('browser-sales',{...greeting,latestEditSenderTimestampMs:Date.now()})).toBe(false);
    expect(received.capture).toHaveBeenCalledOnce();
  });

  it('extracts the authoritative automatic greeting field without confusing it with the ad description or customer text',async()=>{
    const body='Thank you for your resort enquiry';
    const event=await normalizeSocketIncomingMessage('sales',socketMessage({message:{extendedTextMessage:{text:'Interested',contextInfo:{externalAdReply:{sourceType:'ad',body:'Weekend offer',greetingMessageBody:body}}}}}));
    expect(event).toMatchObject({body:'Interested',triggerMessage:body});
    const plain=await normalizeSocketIncomingMessage('sales',socketMessage({message:{extendedTextMessage:{text:body,contextInfo:{externalAdReply:{sourceType:'ad',body}}}}}));
    expect(plain?.triggerMessage).toBeUndefined();
    const browser=await normalizeWebIncomingMessage('browser-sales',webMessage({rawData:{isNewMsg:true,ctwaContext:{sourceId:'resort-ad',body:'Weekend offer',greetingMessageBody:body}}}));
    expect(browser).toMatchObject({body:'Hello',triggerMessage:body});
  });

  it('captures the actual image creative and preview from an automated ad card with no external source link',async()=>{
    const card=automatedAd(undefined,{sourceType:undefined,sourceId:'creative-42',sourceApp:'instagram',automatedGreetingMessageShown:true,mediaType:1,originalImageUrl:'https://scontent.example/creative.jpg',thumbnailUrl:'https://mmg.example/preview.png',adPreviewUrl:'https://www.instagram.com/ad/creative-42',thumbnail:png});
    expect(await captureSocketAdMetadata('sales',card)).toBe(true);
    expect(received.recordAd).toHaveBeenCalledWith(expect.objectContaining({accountId:'sales',phone:'+919876543211',sourceKind:'AUTO_GREETING',providerMessageId:'socket:sales:meta-greeting',ad:expect.objectContaining({id:'creative-42',mediaType:'IMAGE',sourceApp:'instagram',imageUrl:'https://scontent.example/creative.jpg',previewUrl:'https://www.instagram.com/ad/creative-42',thumbnailUrl:'https://mmg.example/preview.png',thumbnail:`data:image/png;base64,${png.toString('base64')}`})}));
    expect(received.recordAd.mock.calls[0][0].ad.sourceUrl).toBeUndefined();
    expect((await normalizeSocketIncomingMessage('sales',socketMessage()))?.ad?.id).toBe('creative-42');
    expect(received.capture).toHaveBeenCalledWith(expect.objectContaining({source:'AUTO_GREETING',triggerMessage:'Welcome! Please fill out the form below.',body:''}));
  });

  it('retains quoted-ad advertiser and caption, and uses image-message pixels only with explicit ad context',async()=>{
    const ad=await normalizeSocketIncomingMessage('sales',socketMessage({message:{imageMessage:{caption:'Sector 150 project enquiries',jpegThumbnail:png,contextInfo:{quotedAd:{advertiserName:'North Homes',caption:'3 BHK luxury apartments',mediaType:1}}}}}));
    expect(ad?.ad).toMatchObject({title:'North Homes',body:'3 BHK luxury apartments\nSector 150 project enquiries',mediaType:'IMAGE',thumbnail:`data:image/png;base64,${png.toString('base64')}`});
    expect(received.recordAd).toHaveBeenCalledWith(expect.objectContaining({sourceKind:'INCOMING',name:'Yash Patne'}));
    clearIncomingAdContext();
    const ordinary=await normalizeSocketIncomingMessage('sales',socketMessage({message:{imageMessage:{caption:'A normal shared image',jpegThumbnail:png}}}));
    expect(ordinary?.ad).toBeUndefined();
    const preview=await normalizeSocketIncomingMessage('sales',socketMessage({message:{extendedTextMessage:{text:'See this',contextInfo:{externalAdReply:{title:'Normal website',thumbnail:png,thumbnailUrl:'https://example.com/image.png',sourceUrl:'https://example.com/page'}}}}}));
    expect(preview?.ad).toBeUndefined();
  });

  it('bounds raster thumbnails, rejects SVG or unsafe links, and never uses a video URL as an image',async()=>{
    const atLimit=Buffer.alloc(128*1024);png.copy(atLimit,0,0,8);
    const values=[png,new Uint8Array(png),[...png],{type:'Buffer',data:[...png]},Object.fromEntries([...png].map((byte,index)=>[String(index),byte])),png.toString('base64'),`data:image/png;base64,${png.toString('base64')}`,atLimit];
    for(const thumbnail of values){clearIncomingAdContext();const event=await normalizeSocketIncomingMessage('sales',socketMessage({message:{extendedTextMessage:{text:'Interested',contextInfo:{externalAdReply:{sourceType:'ad',thumbnail}}}}}));expect(event?.ad?.thumbnail).toMatch(/^data:image\/png;base64,/);}
    for(const thumbnail of [Buffer.alloc(128*1024+1),Buffer.from('<svg><script/></svg>'),`data:image/svg+xml;base64,${png.toString('base64')}`,'data:image/png;base64,%%%%']){clearIncomingAdContext();const event=await normalizeSocketIncomingMessage('sales',socketMessage({message:{extendedTextMessage:{text:'Interested',contextInfo:{externalAdReply:{sourceType:'ad',thumbnail}}}}}));expect(event?.ad?.thumbnail).toBeUndefined();}
    clearIncomingAdContext();
    const video=await normalizeSocketIncomingMessage('sales',socketMessage({message:{extendedTextMessage:{text:'Interested',contextInfo:{externalAdReply:{sourceType:'ad',mediaType:2,mediaUrl:'https://example.com/ad.mp4',originalImageUrl:'https://name:secret@example.com/image.jpg',thumbnailUrl:'https://example.com/unsafe.svg',adPreviewUrl:'javascript:alert(1)'}}}}}));
    expect(video?.ad).toEqual({mediaType:'VIDEO'});
  });

  it('persists manual and historical ad metadata without making later ordinary chats eligible as ad inquiries',async()=>{
    const manual=automatedAd(undefined,{containsAutoReply:false,thumbnail:png});
    expect(await captureSocketAdMetadata('sales',manual)).toBe(true);
    expect(received.recordAd.mock.lastCall?.[0]).toMatchObject({sourceKind:'CARD'});
    expect((await normalizeSocketIncomingMessage('sales',socketMessage()))?.ad).toBeUndefined();
    expect(await captureSocketAdMetadata('sales',automatedAd(undefined,{thumbnail:png}),{history:true})).toBe(true);
    expect(received.recordAd.mock.lastCall?.[0]).toMatchObject({sourceKind:'HISTORY'});
    expect((await normalizeSocketIncomingMessage('sales',socketMessage()))?.ad).toBeUndefined();
    expect((await normalizeSocketIncomingMessage('another-account',socketMessage()))?.ad).toBeUndefined();
    expect((await normalizeSocketIncomingMessage('sales',socketMessage({key:{id:'different-phone',remoteJid:'919876543212@s.whatsapp.net'}})))?.ad).toBeUndefined();
    expect(received.capture).toHaveBeenCalledOnce();
    expect(received.capture.mock.calls[0][0]).toMatchObject({source:'AUTO_GREETING',triggerMessage:'Welcome! Please fill out the form below.',body:''});
  });

  it('captures browser image-only CTWA cards and keeps recovered history metadata separate from automatic starts',async()=>{
    const card=webMessage({fromMe:true,to:'919876543211@c.us',id:{id:'browser-card',fromMe:true},rawData:{isNewMsg:true,ctwaContext:{sourceId:'browser-creative',automatedGreetingMessageShown:true,title:'North Homes',mediaType:'IMAGE',mediaUrl:'https://example.com/creative.jpg',thumbnail:png.toString('base64')}}});
    expect(await captureWebAdMetadata('browser-sales',card)).toBe(true);
    expect(received.recordAd.mock.lastCall?.[0]).toMatchObject({sourceKind:'AUTO_GREETING',ad:{imageUrl:'https://example.com/creative.jpg',thumbnail:`data:image/png;base64,${png.toString('base64')}`}});
    clearIncomingAdContext();
    expect(await captureWebAdMetadata('browser-sales',{...card,rawData:{...card.rawData,isNewMsg:false}})).toBe(true);
    expect(received.recordAd.mock.lastCall?.[0]).toMatchObject({sourceKind:'HISTORY'});
    expect((await normalizeWebIncomingMessage('browser-sales',webMessage()))?.ad).toBeUndefined();
    expect(received.capture).toHaveBeenCalledOnce();
    expect(received.capture.mock.calls[0][0]).toMatchObject({source:'AUTO_GREETING',triggerMessage:'Hello',body:''});
  });

  it('isolates a metadata persistence failure from a valid incoming inquiry and omits raw error text from logs',async()=>{
    received.recordAd.mockRejectedValueOnce(new Error('private-referral-secret'));
    const log=vi.spyOn(console,'error').mockImplementation(()=>{});
    const event=await normalizeSocketIncomingMessage('sales',socketMessage({message:{extendedTextMessage:{text:'Please share details',contextInfo:{alwaysShowAdAttribution:true,externalAdReply:{thumbnail:png}}}}}));
    expect(event?.ad?.thumbnail).toBeDefined();await persistIncomingMessage(event!,()=>true);
    expect(received.capture).toHaveBeenCalledOnce();expect(JSON.stringify(log.mock.calls)).not.toContain('private-referral-secret');
  });

  it('extracts a click-to-WhatsApp inquiry with the contact name, ad context and synchronous arrival time',async()=>{
    const receivedAt=Date.now()-20;
    const event=await normalizeSocketIncomingMessage('sales',socketMessage({message:{extendedTextMessage:{text:'More details, please',contextInfo:{externalAdReply:{sourceType:'ad',sourceId:'123456',title:'Noida Residences',body:'Book your visit',sourceUrl:'https://www.instagram.com/p/advertisement/'}}}}}),{receivedAt,contactName:()=> 'Saved customer'});
    expect(event).toMatchObject({accountId:'sales',messageId:'incoming-one',from:'+919876543211',name:'Saved customer',body:'More details, please',hasMedia:false,receivedAt,ad:{id:'123456',title:'Noida Residences',body:'Book your visit',sourceUrl:'https://www.instagram.com/p/advertisement/'}});
    expect(event?.timestamp).toBe(now()*1000);
  });

  it('does not mistake an ordinary rich URL preview for a Meta ad',async()=>{
    const event=await normalizeSocketIncomingMessage('sales',socketMessage({message:{extendedTextMessage:{text:'Have you seen this?',contextInfo:{externalAdReply:{title:'A normal website',body:'Website preview',sourceUrl:'https://example.com/article'}}}}}));
    expect(event?.body).toBe('Have you seen this?');expect(event?.ad).toBeUndefined();
  });

  it('recognizes explicit CTWA attribution even when the creative title is unavailable',async()=>{
    const event=await normalizeSocketIncomingMessage('sales',socketMessage({message:{extendedTextMessage:{text:'Interested',contextInfo:{ctwaPayload:new Uint8Array([1,2]),externalAdReply:{sourceUrl:'https://www.facebook.com/ads/'}}}}}));
    expect(event?.ad).toEqual({sourceUrl:'https://www.facebook.com/ads/'});
  });

  it('can recover the original ad metadata from the quoted automated greeting without using the quoted text as an answer',async()=>{
    const event=await normalizeSocketIncomingMessage('sales',socketMessage({message:{extendedTextMessage:{text:'Interested in a viewing',contextInfo:{quotedMessage:{extendedTextMessage:{text:'Welcome! Please fill out the form.',contextInfo:{externalAdReply:{showAdAttribution:true,title:'Studio Apartments'}}}}}}}}));
    expect(event?.body).toBe('Interested in a viewing');expect(event?.ad).toEqual({title:'Studio Apartments'});
  });

  it('resolves an opaque LID only through an actual phone mapping or alternate PN JID',async()=>{
    const key={id:'lid-inquiry',remoteJid:'1234567890@lid',fromMe:false};
    expect(await normalizeSocketIncomingMessage('sales',socketMessage({key}))).toBeNull();
    const resolvePhone=vi.fn(async()=> '919876543212@s.whatsapp.net');
    expect(await normalizeSocketIncomingMessage('sales',socketMessage({key}),{resolvePhone})).toMatchObject({from:'+919876543212'});
    expect(resolvePhone).toHaveBeenCalledWith('1234567890@lid');
    expect(await normalizeSocketIncomingMessage('sales',socketMessage({key:{...key,remoteJidAlt:'919876543213@s.whatsapp.net'}}))).toMatchObject({from:'+919876543213'});
    expect(incomingPhoneFromJid('1234567890@lid')).toBeNull();
  });

  it.each([
    {key:{id:'own',remoteJid:'919876543211@s.whatsapp.net',fromMe:true}},
    {key:{id:'group',remoteJid:'120363111111111111@g.us',participant:'919876543211@s.whatsapp.net'}},
    {key:{id:'status',remoteJid:'status@broadcast'}},
    {key:{id:'channel',remoteJid:'123456@newsletter'}},
    {broadcast:true},
    {message:{reactionMessage:{text:'👍'}}},
    {message:{protocolMessage:{editedMessage:{conversation:'Changed answer'}}}},
    {message:{editedMessage:{message:{conversation:'Changed answer'}}}},
    {messageTimestamp:null},
    {messageTimestamp:Math.floor(Date.now()/1000)+3600},
  ])('ignores an outgoing, non-direct, protocol, edited, or undated event %#',async overrides=>{
    expect(await normalizeSocketIncomingMessage('sales',socketMessage(overrides))).toBeNull();
  });

  it('unwraps ephemeral messages and distinguishes media-only replies from protocol events',async()=>{
    expect(await normalizeSocketIncomingMessage('sales',socketMessage({message:{ephemeralMessage:{message:{extendedTextMessage:{text:'Two bedrooms'}}}}}))).toMatchObject({body:'Two bedrooms',hasMedia:false});
    expect(await normalizeSocketIncomingMessage('sales',socketMessage({message:{audioMessage:{ptt:true}}}))).toMatchObject({body:'',hasMedia:true});
    expect(await normalizeSocketIncomingMessage('sales',socketMessage({message:{listResponseMessage:{title:'Within a month',singleSelectReply:{selectedRowId:'soon'}}}}))).toMatchObject({body:'Within a month'});
  });

  it('reads browser contact names without losing the SDK method receiver and keeps canonical stanza IDs',async()=>{
    const message=webMessage({marker:'correct receiver',getContact:async function(this:{marker:string}){expect(this.marker).toBe('correct receiver');return {name:'Saved customer',pushname:'Yash'};},rawData:{isNewMsg:true,ctwaContext:{sourceId:'ad-12',title:'Branch Homes',description:'Instagram campaign',sourceUrl:'https://www.instagram.com/p/campaign/'}}});
    expect(await normalizeWebIncomingMessage('branch',message,{receivedAt:1234})).toMatchObject({accountId:'branch',messageId:'incoming-one',name:'Saved customer',from:'+919876543211',receivedAt:1234,ad:{id:'ad-12',title:'Branch Homes',body:'Instagram campaign'}});
  });

  it('accepts the SDK serialized message-key variants without changing the durable stanza identity',async()=>{
    for(const property of ['_serialized','$1']){
      const value=webMessage({id:{[property]:'false_919876543211@c.us_original-stanza'}});
      expect(await normalizeWebIncomingMessage('branch',value)).toMatchObject({messageId:'original-stanza'});
    }
  });

  it('does not convert a browser LID into a phone number or accept a historical/own event',async()=>{
    const value=webMessage({from:'1234567890@lid'});
    expect(await normalizeWebIncomingMessage('branch',value)).toBeNull();
    expect(await normalizeWebIncomingMessage('branch',value,{resolvePhone:async()=> '919876543213@c.us'})).toMatchObject({from:'+919876543213'});
    expect(await normalizeWebIncomingMessage('branch',webMessage({rawData:{isNewMsg:false}}))).toBeNull();
    expect(await normalizeWebIncomingMessage('branch',webMessage({fromMe:true}))).toBeNull();
  });

  it('does not let a stalled browser contact lookup hold incoming lead capture indefinitely',async()=>{
    vi.useFakeTimers();
    const pending=normalizeWebIncomingMessage('branch',webMessage({getContact:()=>new Promise(()=>{})}));
    await vi.advanceTimersByTimeAsync(2100);
    expect(await pending).toMatchObject({from:'+919876543211',name:'Yash Patne',body:'Hello'});
  });

  it('does not retain unsafe creative links or treat regular browser previews as ads',async()=>{
    const normal=await normalizeWebIncomingMessage('branch',webMessage({rawData:{linkPreview:{title:'A website',url:'https://example.com'}}}));
    expect(normal?.ad).toBeUndefined();
    const unsafe=await normalizeWebIncomingMessage('branch',webMessage({rawData:{ctwaContext:{sourceId:'ad',title:'Homes',sourceUrl:'javascript:alert(1)'}}}));
    expect(unsafe?.ad).toEqual({id:'ad',title:'Homes'});
  });

  it('associates only metadata from the business automated Meta greeting with the following customer inquiry',async()=>{
    const greeting=automatedAd();
    expect(await normalizeSocketIncomingMessage('sales',greeting)).toBeNull();
    expect(await captureSocketAutomatedAdContext('sales',greeting)).toBe(true);
    const message=socketMessage();
    const event=await normalizeSocketIncomingMessage('sales',message,{receivedAt:12345});
    expect(event).toMatchObject({accountId:'sales',messageId:'incoming-one',from:'+919876543211',name:'Yash Patne',body:message.message.conversation,timestamp:message.messageTimestamp*1000,receivedAt:12345,ad:{id:'ad-home-1',title:'Meadows Apartments'}});
    expect(received.capture).not.toHaveBeenCalled();
  });

  it('does not use an ordinary outgoing manual preview or manually shared ad as an automated referral',async()=>{
    const ordinary=socketMessage({key:{id:'manual',remoteJid:'919876543211@s.whatsapp.net',fromMe:true},message:{extendedTextMessage:{text:'Take a look',contextInfo:{externalAdReply:{title:'A website',sourceUrl:'https://example.com',containsAutoReply:true}}}}});
    expect(await captureSocketAutomatedAdContext('sales',ordinary)).toBe(false);
    expect(await captureSocketAutomatedAdContext('sales',automatedAd(undefined,{containsAutoReply:false}))).toBe(false);
    expect((await normalizeSocketIncomingMessage('sales',socketMessage()))?.ad).toBeUndefined();
  });

  it('keeps automated creative metadata isolated by account and phone, expires it after fifteen minutes, and clears logout state',async()=>{
    const at=Date.now();const clock=vi.spyOn(Date,'now').mockReturnValue(at);
    await captureSocketAutomatedAdContext('sales',automatedAd());
    expect((await normalizeSocketIncomingMessage('branch',socketMessage()))?.ad).toBeUndefined();
    expect((await normalizeSocketIncomingMessage('sales',socketMessage({key:{id:'other',remoteJid:'919876543212@s.whatsapp.net'}})))?.ad).toBeUndefined();
    await captureSocketAutomatedAdContext('branch',automatedAd());
    clearIncomingAdContext('sales');
    expect((await normalizeSocketIncomingMessage('sales',socketMessage()))?.ad).toBeUndefined();
    expect((await normalizeSocketIncomingMessage('branch',socketMessage()))?.ad).toMatchObject({id:'ad-home-1'});
    clock.mockReturnValue(at+15*60000+1);
    expect((await normalizeSocketIncomingMessage('branch',socketMessage()))?.ad).toBeUndefined();
    expect(await captureSocketAutomatedAdContext('sales',automatedAd(undefined,{automatedGreetingMessageShown:true}))).toBe(true);
    const stale=automatedAd();stale.messageTimestamp=now()-16*60;
    expect(await captureSocketAutomatedAdContext('sales',stale)).toBe(false);
  });

  it('does not refresh the original ad expiry when a later plain answer inherits its metadata',async()=>{
    const at=Date.now();const clock=vi.spyOn(Date,'now').mockReturnValue(at);
    await captureSocketAutomatedAdContext('sales',automatedAd());
    clock.mockReturnValue(at+14*60000);
    const answer=await normalizeSocketIncomingMessage('sales',socketMessage());
    expect(answer?.ad).toMatchObject({id:'ad-home-1'});
    await persistIncomingMessage(answer!,()=>true);
    clock.mockReturnValue(at+15*60000+1);
    expect((await normalizeSocketIncomingMessage('sales',socketMessage()))?.ad).toBeUndefined();
  });

  it('reuses a directly attributed incoming ad for the same contact without extending its expiry on plain answers',async()=>{
    const at=Date.now();const clock=vi.spyOn(Date,'now').mockReturnValue(at);
    const first=socketMessage({message:{extendedTextMessage:{text:'Interested',contextInfo:{externalAdReply:{sourceType:'ad',sourceId:'incoming-ad',title:'City Homes'}}}}});
    expect((await normalizeSocketIncomingMessage('sales',first))?.ad).toMatchObject({id:'incoming-ad'});
    clock.mockReturnValue(at+14*60000);
    expect((await normalizeSocketIncomingMessage('sales',socketMessage()))?.ad).toMatchObject({id:'incoming-ad'});
    expect((await normalizeSocketIncomingMessage('branch',socketMessage()))?.ad).toBeUndefined();
    clock.mockReturnValue(at+15*60000+1);
    expect((await normalizeSocketIncomingMessage('sales',socketMessage()))?.ad).toBeUndefined();
  });
});

describe('incoming transport handoff',()=>{
  it('looks up the browser greeting recipient without using the business contact name',async()=>{
    const client=new EventEmitter() as any;
    client.getContactLidAndPhone=async()=>[];
    client.getContactById=vi.fn(async()=>({name:'Resort guest'}));
    attachWebIncomingMessages('recipient-lookup',client,()=>true);
    client.emit('message_create',webMessage({fromMe:true,from:'919876543210@c.us',to:'919876543211@c.us',id:{id:'lookup-greeting',fromMe:true},body:'Thank you for your resort enquiry',rawData:{isNewMsg:true,notifyName:'Business name'}}));
    await vi.waitFor(()=>expect(received.capture).toHaveBeenCalledOnce());
    expect(client.getContactById).toHaveBeenCalledExactlyOnceWith('919876543211@c.us');
    expect(received.capture.mock.calls[0][0]).toMatchObject({source:'AUTO_GREETING',from:'+919876543211',name:'Resort guest',body:''});
  });

  it('captures a late automatic greeting as its own trigger after the inquiry wait has ended',async()=>{
    const client=new EventEmitter() as any;client.getContactLidAndPhone=async()=>[];
    attachWebIncomingMessages('late-creative-account',client,()=>true);
    client.emit('message',webMessage());
    await vi.waitFor(()=>expect(received.capture).toHaveBeenCalledOnce(),{timeout:2500});
    expect(received.capture.mock.calls[0][0].ad).toBeUndefined();
    client.emit('message_create',webMessage({fromMe:true,to:'919876543211@c.us',id:{id:'late-own-card',fromMe:true},rawData:{isNewMsg:true,ctwaContext:{sourceId:'late-creative',automatedGreetingMessageShown:true,mediaType:1,thumbnail:png.toString('base64')}}}));
    await vi.waitFor(()=>expect(received.recordAd).toHaveBeenCalledWith(expect.objectContaining({accountId:'late-creative-account',phone:'+919876543211',sourceKind:'AUTO_GREETING',ad:expect.objectContaining({id:'late-creative',thumbnail:`data:image/png;base64,${png.toString('base64')}`})})));
    await vi.waitFor(()=>expect(received.capture).toHaveBeenCalledTimes(2));
    expect(received.capture.mock.calls[1][0]).toMatchObject({source:'AUTO_GREETING',messageId:'late-own-card',triggerMessage:'Hello',body:'',name:'Yash Patne'});
  });

  it('serializes browser arrivals independently, captures arrival before contact lookup, and fences logout',async()=>{
    const client=new EventEmitter() as EventEmitter&{getContactLidAndPhone:()=>Promise<[]>};
    client.getContactLidAndPhone=async()=>[];
    let active=true,release!:()=>void;
    const wait=new Promise<void>(resolve=>{release=resolve;});
    const first=webMessage({getContact:async()=>{await wait;return {pushname:'First customer'};}});
    attachWebIncomingMessages('browser-account',client as unknown as import('whatsapp-web.js').Client,()=>active);
    attachWebIncomingMessages('browser-account',client as unknown as import('whatsapp-web.js').Client,()=>active);
    const at=Date.now();const clock=vi.spyOn(Date,'now').mockReturnValue(at);
    client.emit('message',first);client.emit('message',webMessage({id:{id:'second'}}));
    await Promise.resolve();clock.mockReturnValue(at+5000);release();
    await vi.waitFor(()=>expect(received.capture).toHaveBeenCalledTimes(2),{timeout:3000});
    expect(received.capture.mock.calls.map(([event])=>event.receivedAt)).toEqual([at,at]);
    expect(received.capture.mock.calls.map(([event])=>event.messageId)).toEqual(['incoming-one','second']);
    active=false;client.emit('message',webMessage({id:{id:'after-logout'}}));
    await new Promise(resolve=>setTimeout(resolve,10));expect(received.capture).toHaveBeenCalledTimes(2);
  });

  it('still records bulk opt-outs when the follow-up capture fails',async()=>{
    const event={accountId:'bulk-account',messageId:'customer-stop',from:'+919876543211',name:'Customer',body:'STOP',timestamp:Date.now(),receivedAt:Date.now(),hasMedia:false,ad:{id:'stop-context'}};
    received.capture.mockRejectedValue(new Error('Follow-up storage unavailable'));
    await expect(persistIncomingMessage(event,()=>true)).rejects.toThrow('Follow-up storage unavailable');
    expect(received.bulkReply).toHaveBeenCalledTimes(3);
    expect(received.bulkReply.mock.calls.every(([message])=>message.messageId===event.messageId&&message.body==='STOP')).toBe(true);
  });

  it('retries a transient durable-capture failure using the same message identity before moving to the next browser arrival',async()=>{
    const client=new EventEmitter() as EventEmitter&{getContactLidAndPhone:()=>Promise<[]>};client.getContactLidAndPhone=async()=>[];
    received.capture.mockRejectedValueOnce(new Error('Storage response interrupted'));
    attachWebIncomingMessages('browser-retry',client as unknown as import('whatsapp-web.js').Client,()=>true);
    client.emit('message',webMessage());client.emit('message',webMessage({id:{id:'next-customer'}}));
    await vi.waitFor(()=>expect(received.capture).toHaveBeenCalledTimes(3),{timeout:3000});
    expect(received.capture.mock.calls.map(([event])=>event.messageId)).toEqual(['incoming-one','incoming-one','next-customer']);
  });

  it('briefly pairs a new browser inquiry with a later explicit automated greeting without ever capturing the own greeting as a reply',async()=>{
    const client=new EventEmitter() as EventEmitter&{getContactLidAndPhone:()=>Promise<[]>};client.getContactLidAndPhone=async()=>[];
    attachWebIncomingMessages('browser-ad',client as unknown as import('whatsapp-web.js').Client,()=>true);
    const inquiry=webMessage();const at=Date.now();const clock=vi.spyOn(Date,'now').mockReturnValue(at);
    client.emit('message',inquiry);
    await new Promise(resolve=>setTimeout(resolve,30));
    clock.mockReturnValue(at+1000);
    const greeting=webMessage({fromMe:true,from:'919876543210@c.us',to:'919876543211@c.us',id:{id:'own-meta-greeting',fromMe:true},body:'Welcome!',rawData:{isNewMsg:true,ctwaContext:{sourceId:'browser-ad-1',title:'City Residences',automatedGreetingMessageShown:true}}});
    client.emit('message_create',greeting);
    await vi.waitFor(()=>expect(received.capture).toHaveBeenCalledTimes(2));
    const inbound=received.capture.mock.calls.find(([event])=>event.messageId==='incoming-one')?.[0];
    expect(inbound).toMatchObject({messageId:'incoming-one',name:'Yash Patne',body:'Hello',ad:{id:'browser-ad-1',title:'City Residences'}});
    expect(inbound.receivedAt).toBe(at);
    expect(received.capture.mock.calls.find(([event])=>event.source==='AUTO_GREETING')?.[0]).toMatchObject({messageId:'own-meta-greeting',name:'Yash Patne',triggerMessage:'Welcome!',body:'',receivedAt:at+1000});
    expect(await captureWebAutomatedAdContext('other-account',webMessage({fromMe:true,to:'919876543211@c.us',rawData:{isNewMsg:false,ctwaContext:{containsAutoReply:true,sourceId:'old'}}}))).toBe(false);
  });

  it('captures live socket batches while ignoring append/history and keeps receipt processing separate',async()=>{
    vi.stubEnv('WHATSAPP_LOGIN_MODE','socket');received.instances.length=0;
    received.make.mockReset().mockImplementation(()=>{
      const socket={ev:new EventEmitter(),user:{id:'919876543210@s.whatsapp.net'},end:vi.fn(),logout:vi.fn(async()=>{}),signalRepository:{lidMapping:{getPNForLID:vi.fn(async()=> '919876543212@s.whatsapp.net')}}};
      received.instances.push(socket);return socket;
    });
    await db.organization.upsert({where:{id:'legacy'},create:{id:'legacy',name:'Inbound transport'},update:{}});
    const sender=await db.sender.create({data:{organizationId:'legacy',name:'Incoming account',provider:'WEB'}});
    const provider=new SocketWhatsAppProvider(sender);await provider.connect();const socket=received.instances[0];
    socket.ev.emit('messages.upsert',{type:'append',messages:[socketMessage({key:{id:'history',remoteJid:'919876543211@s.whatsapp.net'}})]});
    socket.ev.emit('messages.upsert',{type:'notify',messages:[socketMessage(),socketMessage({key:{id:'two',remoteJid:'919876543212@s.whatsapp.net'}}),socketMessage({key:{id:'own',remoteJid:'919876543211@s.whatsapp.net',fromMe:true}})]});
    await vi.waitFor(()=>expect(received.capture).toHaveBeenCalledTimes(3),{timeout:3000});
    expect(received.capture.mock.calls.map(([event])=>event.messageId)).toEqual(['own','incoming-one','two']);
    expect(received.capture.mock.calls[0][0]).toMatchObject({source:'AUTO_GREETING',body:'',name:'Yash Patne'});
    expect(received.capture.mock.calls[1][0].receivedAt).toBe(received.capture.mock.calls[2][0].receivedAt);
    socket.ev.emit('messages.upsert',{type:'notify',messages:[socketMessage({key:{id:'customer-before-greeting',remoteJid:'919876543213@s.whatsapp.net'}}),automatedAd('919876543213@s.whatsapp.net')]});
    await vi.waitFor(()=>expect(received.capture).toHaveBeenCalledTimes(5));
    expect(received.capture.mock.calls[3][0]).toMatchObject({source:'AUTO_GREETING',from:'+919876543213',name:'Yash Patne',body:''});
    expect(received.capture.mock.calls[4][0]).toMatchObject({messageId:'customer-before-greeting',from:'+919876543213',name:'Yash Patne',ad:{id:'ad-home-1',title:'Meadows Apartments'}});
    socket.ev.emit('messages.upsert',{type:'append',messages:[automatedAd('919876543214@s.whatsapp.net')]});
    socket.ev.emit('messages.upsert',{type:'notify',messages:[socketMessage({key:{id:'no-history-reuse',remoteJid:'919876543214@s.whatsapp.net'}})]});
    await vi.waitFor(()=>expect(received.capture).toHaveBeenCalledTimes(6),{timeout:2000});
    expect(received.capture.mock.calls[5][0].ad).toBeUndefined();
    expect(received.recordAd).toHaveBeenCalledWith(expect.objectContaining({accountId:sender.id,phone:'+919876543214',sourceKind:'HISTORY',ad:expect.objectContaining({id:'ad-home-1'})}));
    socket.ev.emit('messaging-history.set',{contacts:[],lidPnMappings:[],messages:[automatedAd('919876543215@s.whatsapp.net',{thumbnail:png})]});
    await vi.waitFor(()=>expect(received.recordAd).toHaveBeenCalledWith(expect.objectContaining({accountId:sender.id,phone:'+919876543215',sourceKind:'HISTORY',ad:expect.objectContaining({thumbnail:`data:image/png;base64,${png.toString('base64')}`})})));
    expect(received.capture).toHaveBeenCalledTimes(6);
    expect((await normalizeSocketIncomingMessage(sender.id,socketMessage({key:{id:'later-normal-chat',remoteJid:'919876543215@s.whatsapp.net'}})))?.ad).toBeUndefined();
    const stale=socket.ev;
    await provider.disconnect();stale.emit('messages.upsert',{type:'notify',messages:[socketMessage({key:{id:'stale',remoteJid:'919876543211@s.whatsapp.net'}})]});
    await new Promise(resolve=>setTimeout(resolve,10));expect(received.capture).toHaveBeenCalledTimes(6);
    await db.sender.delete({where:{id:sender.id}});
  });
});
