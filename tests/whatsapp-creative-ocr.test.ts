import {readFileSync} from 'node:fs';
import {afterAll,afterEach,describe,expect,it,vi} from 'vitest';
import {closeWhatsAppCreativeOCR,creativeImageDimensions,isSafeCreativeImageUrl,recognizeWhatsAppCreative} from '@/lib/whatsapp-creative-ocr';
import {db} from '@/lib/db';
import {decrypt} from '@/lib/security';
import {maintainWhatsAppAdContexts,recordWhatsAppAdContext,whatsappAdContextAction} from '@/lib/whatsapp-ad-context';

const fixture=readFileSync('tests/fixtures/ad-creative-text.png');
const thumbnail=`data:image/png;base64,${fixture.toString('base64')}`;
afterEach(()=>vi.unstubAllGlobals());
afterAll(async()=>{await closeWhatsAppCreativeOCR();await db.$disconnect();});

describe('local WhatsApp creative text recognition',()=>{
  it('reads the actual attached creative without any external ad link or vision API',async()=>{
    const network=vi.fn(()=>{throw new Error('Unexpected network request');});vi.stubGlobal('fetch',network);
    const result=await recognizeWhatsAppCreative({thumbnail,mediaType:'IMAGE'});
    expect(result.status).toBe('DONE');expect(result.confidence).toBeGreaterThanOrEqual(55);
    expect(result.text).toMatch(/GREEN\s+VISTA/i);expect(result.text).toMatch(/2\s+BHK/i);
    expect(network).not.toHaveBeenCalled();
  },45000);

  it('uses embedded creative text when an arbitrary referral/image host is unavailable',async()=>{
    const network=vi.fn(()=>{throw new Error('Untrusted URL must not be fetched');});vi.stubGlobal('fetch',network);
    const result=await recognizeWhatsAppCreative({imageUrl:'https://example.com/creative.jpg',sourceUrl:'http://127.0.0.1/private',thumbnail});
    expect(result.status).toBe('DONE');expect(result.text).toMatch(/GREEN\s+VISTA/i);expect(network).not.toHaveBeenCalled();
  });

  it('captures and reads an image-only enquiry while replies are paused, without creating outgoing work',async()=>{
    const sender=await db.sender.create({data:{organizationId:'legacy',name:'Image enquiry account',provider:'WEB',status:'DISCONNECTED'}});
    await db.whatsAppFollowupRule.create({data:{organizationId:'legacy',senderId:sender.id,name:'Paused image enquiry',enabled:false,config:{testMode:false,adMappings:[]}}});
    const at=Date.now();
    await recordWhatsAppAdContext({accountId:sender.id,phone:'+919876543211',providerMessageId:'image-only-card',sourceTimestamp:at,receivedAt:at,sourceKind:'AUTO_GREETING',ad:{title:'Instagram ad',thumbnail,mediaType:'IMAGE'}});
    await maintainWhatsAppAdContexts();
    const context=await db.whatsAppAdContext.findFirstOrThrow({where:{senderId:sender.id}});
    expect(context.ocrStatus).toBe('DONE');expect(context.encryptedAd).not.toContain('GREEN VISTA');
    expect(JSON.parse(decrypt(context.encryptedAd)).creativeText).toMatch(/GREEN\s+VISTA/i);
    const detail=await whatsappAdContextAction(['ad-contexts',context.id],new Request('http://localhost/api/simple/whatsapp-followups/ad-contexts/'+context.id),'legacy') as {purpose:string;ad:{purposeSource:string}};
    expect(detail.purpose).toMatch(/GREEN\s+VISTA/i);expect(detail.ad.purposeSource).toBe('IMAGE_TEXT');
    expect(await db.whatsAppFollowupConversation.count({where:{senderId:sender.id}})).toBe(0);
    expect(await db.whatsAppFollowupMessage.count({where:{senderId:sender.id}})).toBe(0);
    expect(await db.whatsAppFollowupRule.findUniqueOrThrow({where:{senderId:sender.id}})).toMatchObject({enabled:false});
  });

  it('does not invent a purpose from missing images, SVG markup, or oversized raster dimensions',async()=>{
    const network=vi.fn();vi.stubGlobal('fetch',network);
    expect(await recognizeWhatsAppCreative({title:'Instagram ad'})).toMatchObject({status:'UNAVAILABLE',text:''});
    expect(await recognizeWhatsAppCreative({thumbnail:'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='})).toMatchObject({status:'UNAVAILABLE',text:''});
    const huge=Buffer.from(fixture);huge.writeUInt32BE(20000,16);huge.writeUInt32BE(20000,20);
    expect(creativeImageDimensions(huge)).toBeNull();
    expect(await recognizeWhatsAppCreative({thumbnail:`data:image/png;base64,${huge.toString('base64')}`})).toMatchObject({status:'UNAVAILABLE',text:''});
    expect(network).not.toHaveBeenCalled();
  });

  it('refuses redirects off the Meta CDN before fetching their target',async()=>{
    const network=vi.fn(async()=>new Response(null,{status:302,headers:{location:'http://169.254.169.254/private'}}));vi.stubGlobal('fetch',network);
    expect(await recognizeWhatsAppCreative({imageUrl:'https://scontent.test.fbcdn.net/creative.jpg'})).toMatchObject({status:'UNAVAILABLE',text:''});
    expect(network).toHaveBeenCalledTimes(1);
  });

  it('bounds image download sizes and rejects non-image responses',async()=>{
    const network=vi.fn(async()=>new Response('not an image',{status:200,headers:{'content-type':'text/html'}}));vi.stubGlobal('fetch',network);
    expect(await recognizeWhatsAppCreative({imageUrl:'https://lookaside.fbsbx.com/creative'})).toMatchObject({status:'UNAVAILABLE',text:''});
    network.mockResolvedValueOnce(new Response(null,{status:200,headers:{'content-type':'image/png','content-length':String(10*1024*1024)}}));
    expect(await recognizeWhatsAppCreative({imageUrl:'https://scontent.test.fbcdn.net/large.png'})).toMatchObject({status:'UNAVAILABLE',text:''});
  });

  it('validates creative URLs and image dimensions before any OCR work',()=>{
    expect(creativeImageDimensions(fixture)).toEqual({width:1000,height:300});
    for(const value of ['https://scontent.test.fbcdn.net/a.jpg','https://lookaside.fbsbx.com/a.jpg','https://scontent.cdninstagram.com/a.png'])expect(isSafeCreativeImageUrl(value)).toBe(true);
    for(const value of ['http://scontent.test.fbcdn.net/a.jpg','https://fbcdn.net.evil.example/a.jpg','https://user:secret@fbcdn.net/a.jpg','https://127.0.0.1/a.jpg','https://fbcdn.net:8443/a.jpg','data:image/png;base64,aaaa'])expect(isSafeCreativeImageUrl(value)).toBe(false);
  });
});
