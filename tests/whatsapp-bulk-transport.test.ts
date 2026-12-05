import {EventEmitter} from 'node:events';
import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest';

const bulk=vi.hoisted(()=>({assert:vi.fn(),reserve:vi.fn()}));
const transport=vi.hoisted(()=>({make:vi.fn(),instances:[] as any[]}));
vi.mock('@/lib/bulk-messaging',()=>({assertBulkSubmission:bulk.assert,reserveBulkProviderMessage:bulk.reserve}));
vi.mock('baileys',async original=>({...await original<typeof import('baileys')>(),default:transport.make,fetchLatestWaWebVersion:vi.fn(async()=>({version:[2,3000,1056942037],isLatest:true}))}));

import {db} from '@/lib/db';
import type {Sender} from '@/generated/mongo';
import {AppError} from '@/lib/security';
import {DemoWhatsAppProvider,MetaWhatsAppProvider,registerWebClient,WebWhatsAppProvider,type SendInput,type WhatsAppProvider} from '@/lib/whatsapp';
import {SocketWhatsAppProvider,closeSocketWhatsApp} from '@/lib/whatsapp-socket';
import {MessageMedia,type Client} from 'whatsapp-web.js';

const clientIds:string[]=[];
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
const attachments=[
  {filename:'offer.png',mimeType:'image/png',data:png,kind:'image'},
  {filename:'brochure.pdf',mimeType:'application/pdf',data:Buffer.from('%PDF-1.4\nA brochure'),kind:'document'},
  {filename:'tour.mp4',mimeType:'video/mp4',data:Buffer.from([0,0,0,12,102,116,121,112,105,115,111,109]),kind:'video'},
];
beforeEach(async()=>{
  bulk.assert.mockReset().mockResolvedValue(undefined);bulk.reserve.mockReset().mockResolvedValue(undefined);
  transport.instances.length=0;
  transport.make.mockReset().mockImplementation(options=>{
    const socket={options,ev:new EventEmitter(),user:{id:'919876543210:1@s.whatsapp.net'},end:vi.fn(),logout:vi.fn(async()=>{}),
      authState:{creds:options.auth.creds,keys:{set:vi.fn(async()=>{}),get:vi.fn(async()=>({}))}},resyncAppState:vi.fn(async()=>{}),
      signalRepository:{lidMapping:{getPNForLID:vi.fn(async()=>null)}},groupFetchAllParticipating:vi.fn(async()=>({})),
      onWhatsApp:vi.fn(async(number:string)=>[{exists:true,jid:`${number}@s.whatsapp.net`}]),
      sendMessage:vi.fn(async(_to:string,_content:unknown,opts:{messageId:string})=>({key:{id:opts.messageId}})),
    };transport.instances.push(socket);return socket;
  });
  await db.organization.upsert({where:{id:'legacy'},create:{id:'legacy',name:'Bulk provider tests'},update:{}});
});
afterEach(async()=>{for(const id of clientIds.splice(0))registerWebClient(id,null);await closeSocketWhatsApp();vi.restoreAllMocks();vi.unstubAllEnvs();});
afterAll(()=>db.$disconnect());

async function fixture(mode:'browser'|'socket'):Promise<{sender:Sender;input:SendInput;provider:WhatsAppProvider;client:any;socket:any}>{
  vi.stubEnv('WHATSAPP_LOGIN_MODE',mode==='socket'?'socket':'headless');
  const sender=await db.sender.create({data:{organizationId:'legacy',name:'Bulk account',phone:'+919876543210',provider:'WEB',status:mode==='browser'?'CONNECTED':'DISCONNECTED'}});
  const input:SendInput={to:'+919876543211',body:'Your requested offer and details.',parameters:[],purpose:'WHATSAPP_BULK',messageId:crypto.randomUUID(),bulkClaimToken:crypto.randomUUID()};
  bulk.assert.mockImplementation(async(id,accountId,claim)=>{
    if(id!==input.messageId||accountId!==sender.id||claim!==input.bulkClaimToken)throw new AppError(409,'Bulk claim revoked.','WORK_CANCELLED');
  });
  bulk.reserve.mockImplementation(async(id,accountId,claim)=>{
    if(id!==input.messageId||accountId!==sender.id||claim!==input.bulkClaimToken)throw new AppError(409,'Bulk claim revoked.','WORK_CANCELLED');
  });
  if(mode==='browser'){
    const client=Object.assign(new EventEmitter(),{info:{wid:{_serialized:'919876543210@c.us'}},getState:async()=> 'CONNECTED',getContactLidAndPhone:async()=>[],pupPage:{evaluate:async()=>{}},getNumberId:vi.fn(async(number:string)=>({_serialized:`${number}@c.us`})),sendMessage:vi.fn(async()=>({id:{_serialized:'true_919876543211@c.us_bulk-receipt'}}))});
    registerWebClient(sender.id,client as unknown as Client);clientIds.push(sender.id);
    return {sender,input,provider:new WebWhatsAppProvider(sender),client,socket:null};
  }
  const provider=new SocketWhatsAppProvider(sender);await provider.connect();
  const socket=transport.instances.at(-1);socket.ev.emit('connection.update',{connection:'open'});
  await vi.waitFor(async()=>expect(await provider.getConnectionStatus()).toBe('CONNECTED'));
  return {sender,input,provider,client:null,socket};
}

for(const mode of ['browser','socket'] as const)describe(`${mode} bulk message submission`,()=>{
  it('uses the bulk final claim guard without reading or changing sheet messages',async()=>{
    const f=await fixture(mode),legacyRead=vi.spyOn(db.message,'findFirst'),legacyWrite=vi.spyOn(db.message,'updateMany');
    const send=f.client?.sendMessage||f.socket.sendMessage;
    send.mockImplementation(async(_to:string,_content:unknown,options:any)=>{
      expect(bulk.assert).toHaveBeenCalledWith(f.input.messageId,f.sender.id,f.input.bulkClaimToken);
      return mode==='browser'?{id:{_serialized:'true_919876543211@c.us_bulk-receipt'}}:{key:{id:options.messageId}};
    });
    const result=await f.provider.sendMessage(f.input);
    expect(result.status).toBe('SUBMITTED');expect(send).toHaveBeenCalledOnce();
    if(mode==='socket')expect(bulk.reserve).toHaveBeenCalledWith(f.input.messageId,f.sender.id,f.input.bulkClaimToken,result.id);
    else expect(bulk.reserve).not.toHaveBeenCalled();
    expect(legacyRead).not.toHaveBeenCalled();expect(legacyWrite).not.toHaveBeenCalled();
  });

  for(const attachment of attachments)it(`sends ${attachment.kind} and its caption as one guarded message`,async()=>{
    const f=await fixture(mode);const send=f.client?.sendMessage||f.socket.sendMessage;
    const result=await f.provider.sendMessage({...f.input,attachment});
    expect(result.status).toBe('SUBMITTED');expect(send).toHaveBeenCalledOnce();
    const [recipient,content,options]=send.mock.calls[0];
    expect(recipient).toBe(mode==='browser'?'919876543211@c.us':'919876543211@s.whatsapp.net');
    if(mode==='browser'){
      expect(content).toBeInstanceOf(MessageMedia);
      expect(content).toMatchObject({mimetype:attachment.mimeType,filename:attachment.filename,data:attachment.data.toString('base64'),filesize:attachment.data.length});
      expect(options).toMatchObject({caption:f.input.body,sendMediaAsDocument:attachment.kind==='document',sendSeen:false});
    }else{
      expect(content).toMatchObject({[attachment.kind]:attachment.data,mimetype:attachment.mimeType,caption:f.input.body});
      if(attachment.kind==='document')expect(content.fileName).toBe(attachment.filename);
    }
    expect(bulk.assert).toHaveBeenCalledWith(f.input.messageId,f.sender.id,f.input.bulkClaimToken);
  });

  it('rejects revoked claims, missing IDs, invalid files and oversized captions without an SDK send',async()=>{
    const f=await fixture(mode),send=f.client?.sendMessage||f.socket.sendMessage;
    await expect(f.provider.sendMessage({...f.input,bulkClaimToken:'revoked'})).rejects.toMatchObject({code:'WORK_CANCELLED'});
    await expect(f.provider.sendMessage({...f.input,messageId:undefined})).rejects.toMatchObject({code:'WORK_CANCELLED'});
    await expect(f.provider.sendMessage({...f.input,to:'120363123456789012@g.us'})).rejects.toMatchObject({status:400});
    await expect(f.provider.sendMessage({...f.input,poll:{options:['Yes','No']}})).rejects.toMatchObject({status:400});
    await expect(f.provider.sendMessage({...f.input,attachment:{filename:'photo.png',mimeType:'image/png',data:Buffer.from('not an image')}})).rejects.toMatchObject({status:400});
    await expect(f.provider.sendMessage({...f.input,body:'x'.repeat(1025),attachment:attachments[0]})).rejects.toMatchObject({status:400});
    await expect(f.provider.sendMessage({...f.input,body:'x'.repeat(4001)})).rejects.toMatchObject({status:400});
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps pause/retirement errors definite and treats a failed SDK handoff as uncertain',async()=>{
    const f=await fixture(mode),send=f.client?.sendMessage||f.socket.sendMessage;
    bulk.assert.mockRejectedValueOnce(new AppError(409,'Campaign paused.','PAUSED'));
    await expect(f.provider.sendMessage({...f.input,attachment:attachments[1]})).rejects.toMatchObject({code:'PAUSED'});expect(send).not.toHaveBeenCalled();
    bulk.assert.mockImplementationOnce(async()=>{if(mode==='browser')registerWebClient(f.sender.id,null);else await closeSocketWhatsApp();});
    await expect(f.provider.sendMessage(f.input)).rejects.toMatchObject({code:'DISCONNECTED'});expect(send).not.toHaveBeenCalled();
    const next=await fixture(mode),nextSend=next.client?.sendMessage||next.socket.sendMessage;
    nextSend.mockRejectedValueOnce(new Error('Lost after handoff'));
    await expect(next.provider.sendMessage({...next.input,attachment:attachments[0]})).rejects.toMatchObject({message:expect.stringContaining('uncertain')});
    expect(nextSend).toHaveBeenCalledOnce();
  });
});

describe('bulk provider restrictions',()=>{
  it('keeps demo submissions behind the claim guard without using the linked SDK',async()=>{
    const f=await fixture('browser'),demo=new DemoWhatsAppProvider(f.sender);
    await expect(demo.sendMessage({...f.input,attachment:attachments[0]})).resolves.toMatchObject({id:expect.stringMatching(/^demo-/),status:'SUBMITTED'});
    await expect(demo.sendMessage({...f.input,bulkClaimToken:'revoked'})).rejects.toMatchObject({code:'WORK_CANCELLED'});
    expect(f.client.sendMessage).not.toHaveBeenCalled();
  });
  it('rejects Meta bulk work before trying to access credentials or the network',async()=>{
    const f=await fixture('browser'),provider=new MetaWhatsAppProvider(f.sender),fetch=vi.spyOn(globalThis,'fetch');
    await expect(provider.sendMessage(f.input)).rejects.toMatchObject({status:400,message:'Bulk messages require a linked WhatsApp account.'});
    expect(fetch).not.toHaveBeenCalled();expect(f.client.sendMessage).not.toHaveBeenCalled();
  });
});

describe('socket media protocol retries',()=>{
  it('retains uploaded-media metadata only for its original recipient and never falls back to the caption',async()=>{
    const f=await fixture('socket');
    const metadata={imageMessage:{url:'https://mmg.whatsapp.net/uploaded-image',mimetype:'image/png',caption:f.input.body}};
    f.socket.sendMessage.mockImplementation(async(_to:string,_content:unknown,options:{messageId:string})=>({key:{id:options.messageId},message:metadata}));
    const sent=await f.provider.sendMessage({...f.input,attachment:attachments[0]}),id=sent.id.split(':').at(-1)!;
    expect(await f.socket.options.getMessage({id,remoteJid:'919876543211@s.whatsapp.net'})).toEqual(metadata);
    expect(await f.socket.options.getMessage({id,remoteJid:'919876543299@s.whatsapp.net'})).toBeUndefined();
    const next=await fixture('socket');
    const withoutMetadata=await next.provider.sendMessage({...next.input,attachment:attachments[1]});
    expect(await next.socket.options.getMessage({id:withoutMetadata.id.split(':').at(-1),remoteJid:'919876543211@s.whatsapp.net'})).toBeUndefined();
  });
});
