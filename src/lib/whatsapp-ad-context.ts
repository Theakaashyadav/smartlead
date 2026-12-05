import {Prisma,type WhatsAppAdContext,type WhatsAppFollowupConversation} from '@/generated/mongo';
import {db,databaseTransaction} from './db';
import {AppError,decrypt,encrypt,hash} from './security';
import {phoneSchema} from './validation';
import {ensureWhatsAppFollowupStorage} from './whatsapp-followup-storage';
import type {FollowupConfig,WhatsAppAdContextDTO,WhatsAppAdMetadata} from './whatsapp-followup-shared';

const associationMs=15*60000,retentionMs=30*86400000;
const json=(value:unknown)=>JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const clean=(value:unknown,max:number)=>typeof value==='string'?value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'').trim().slice(0,max):'';
function safeUrl(value:unknown,image=false){
  if(typeof value!=='string'||value.length>2048)return undefined;
  try{const url=new URL(value);if(url.username||url.password||!['https:',...(image?[]:['http:'])].includes(url.protocol))return;
    if(image&&(url.port&&!['443',''].includes(url.port)||!/(?:^|\.)(?:fbcdn\.net|fbsbx\.com|cdninstagram\.com|whatsapp\.net)$/i.test(url.hostname)))return;
    return url.href;
  }catch{return;}
}
function safeThumbnail(value:unknown){
  if(typeof value!=='string'||value.length>180000)return undefined;
  const match=value.match(/^data:image\/(jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/);if(!match)return;
  const bytes=Buffer.from(match[2],'base64');
  if(bytes.length>131072||bytes.length<8||match[1]==='jpeg'&&!(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)||match[1]==='png'&&!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return;
  return `data:image/${match[1]};base64,${bytes.toString('base64')}`;
}
export function sanitizeWhatsAppAd(ad:WhatsAppAdMetadata):WhatsAppAdMetadata{
  const result:WhatsAppAdMetadata={};
  for(const [key,max] of [['id',200],['title',300],['body',2000],['sourceApp',100],['creativeText',8000]] as const){const value=clean(ad[key],max);if(value)result[key]=value;}
  for(const key of ['sourceUrl','previewUrl','imageUrl','thumbnailUrl'] as const){const value=safeUrl(ad[key],key==='imageUrl'||key==='thumbnailUrl');if(value)result[key]=value;}
  const thumbnail=safeThumbnail(ad.thumbnail);if(thumbnail)result.thumbnail=thumbnail;
  if(ad.mediaType==='IMAGE'||ad.mediaType==='VIDEO')result.mediaType=ad.mediaType;
  return result;
}
const meaningful=(text:string)=>!!text&&!/^(?:(?:instagram|facebook|meta)(?:\s+ad)?|ad|ads|advertisement|welcome\b|thank(?:s|\s+you)\b|hello\b|hi[!,. ]|please (?:fill|complete|share|contact)\b|we (?:will|shall)\b|your message\b|send (?:us )?a message\b|contact us\b|view details\b|learn more\b|get (?:in touch|started)\b|join now\b)/i.test(text.trim());
export function whatsappAdEvidence(ad:WhatsAppAdMetadata,config?:Pick<FollowupConfig,'adMappings'>){
  const safe=sanitizeWhatsAppAd(ad),values=[safe.id,safe.sourceUrl,safe.previewUrl,safe.title,safe.body,safe.creativeText].filter(Boolean).map(value=>value!.toLowerCase());
  const mapped=config?.adMappings.find(mapping=>values.some(value=>value.includes(mapping.match.toLowerCase())));
  const explicit=(value?:string)=>value?.match(/(?:^|\n)\s*(?:project|property|परियोजना|प्रोजेक्ट)\s*[:–-]\s*([^\n]{1,120})/i)?.[1]?.trim();
  let purpose:string|undefined,project:string|undefined,purposeSource:WhatsAppAdMetadata['purposeSource'];
  if(mapped){purpose=project=mapped.project;purposeSource='MAPPING';}
  else if(explicit(safe.body)){purpose=project=explicit(safe.body);purposeSource='DESCRIPTION';}
  else if(meaningful(safe.title||'')){purpose=safe.title;project=safe.title!.slice(0,120);purposeSource='TITLE';}
  else if(meaningful(safe.body||'')){purpose=safe.body!.slice(0,500);purposeSource='DESCRIPTION';}
  else if(safe.creativeText){const lines=safe.creativeText.split('\n').map(line=>line.trim()).filter(meaningful);purpose=lines.slice(0,3).join(' · ').slice(0,500)||undefined;project=explicit(safe.creativeText);if(purpose)purposeSource='IMAGE_TEXT';}
  return {ad:{...safe,...(purpose?{purpose,purposeSource}: {})},purpose:purpose||null,project};
}
const urlIdentity=(value?:string,image=false)=>{try{
  const url=new URL(value!);url.hash='';
  if(image)return `${url.origin}${url.pathname}`;
  for(const key of [...url.searchParams.keys()])if(/^(?:utm_.+|fbclid|gclid|dclid|msclkid|igshid|igsh|mibextid|mc_cid|mc_eid)$/i.test(key))url.searchParams.delete(key);
  url.searchParams.sort();return url.href;
}catch{return value;}};
export function sameWhatsAppAd(left:WhatsAppAdMetadata,right:WhatsAppAdMetadata){
  if(left.id&&right.id)return left.id===right.id;
  if(left.sourceUrl&&right.sourceUrl)return urlIdentity(left.sourceUrl)===urlIdentity(right.sourceUrl);
  const leftImages=[left.imageUrl,left.thumbnailUrl].filter(Boolean).map(value=>urlIdentity(value,true));
  const rightImages=[right.imageUrl,right.thumbnailUrl].filter(Boolean).map(value=>urlIdentity(value,true));
  const matchingImage=leftImages.some(value=>rightImages.includes(value));
  if(leftImages.length&&rightImages.length&&!matchingImage)return false;
  if(left.thumbnail&&right.thumbnail&&!matchingImage&&hash(left.thumbnail)!==hash(right.thumbnail))return false;
  const identified=(ad:WhatsAppAdMetadata)=>!!(ad.id||ad.sourceUrl||meaningful(ad.title||ad.body||''));
  if(hasImage(left)!==hasImage(right)&&((!hasImage(left)&&identified(left))||(!hasImage(right)&&identified(right))))return false;
  if(meaningful(left.title||'')&&meaningful(right.title||'')&&left.title!==right.title)return false;
  return true;
}
const fingerprint=(ad:WhatsAppAdMetadata)=>hash(JSON.stringify([ad.id,ad.sourceUrl,ad.imageUrl,ad.thumbnailUrl,ad.thumbnail]));
const hasImage=(ad:WhatsAppAdMetadata)=>!!(ad.thumbnail||ad.imageUrl||ad.thumbnailUrl);
const readAd=(row:WhatsAppAdContext)=>sanitizeWhatsAppAd(JSON.parse(decrypt(row.encryptedAd)) as WhatsAppAdMetadata);
async function retry<T>(fn:(tx:Prisma.TransactionClient)=>Promise<T>){
  for(let attempt=0;;attempt++)try{return await databaseTransaction(fn);}catch(error){if(attempt>=4||!['P2002','P2034','P2028','P1008'].includes((error as {code?:string}).code||''))throw error;await new Promise(resolve=>setTimeout(resolve,30*(attempt+1)));}
}
export async function recordWhatsAppAdContext(input:{accountId:string;phone:string;ad:WhatsAppAdMetadata;providerMessageId:string;sourceTimestamp:number;receivedAt:number;name?:string|null;sourceKind:'INCOMING'|'AUTO_GREETING'|'HISTORY'|'CARD'}){
  const parsed=phoneSchema.safeParse(input.phone),now=Date.now();
  if(!parsed.success||input.phone.includes('@')||!input.providerMessageId||!Number.isFinite(input.sourceTimestamp)||!Number.isFinite(input.receivedAt)||input.sourceTimestamp>now+300000||input.sourceTimestamp<now-retentionMs)return;
  const sender=await db.sender.findFirst({where:{id:input.accountId,provider:'WEB'}});if(!sender)return;
  await ensureWhatsAppFollowupStorage();
  const fresh=sanitizeWhatsAppAd(input.ad);if(!Object.keys(fresh).length)return;
  const id=hash(`whatsapp-ad-context:${sender.id}:${parsed.data}`);
  await retry(async tx=>{
    const existing=await tx.whatsAppAdContext.findUnique({where:{id}}),previous=existing?readAd(existing):{};
    const expired=!!existing&&existing.expiresAt.getTime()<=now;
    const older=!!existing&&!expired&&input.sourceTimestamp<existing.sourceTimestamp.getTime();
    const same=!existing||!expired&&sameWhatsAppAd(previous,fresh);
    if(older&&!same)return;
    // Late history/cards may add missing creative fields to the same ad, but
    // cannot replace its newer campaign identity or seed live eligibility.
    const merged=same?(older?{...fresh,...previous}:{...previous,...fresh}):fresh;
    if(existing&&fingerprint(merged)!==existing.adFingerprint&&!fresh.creativeText)delete merged.creativeText;
    const evidence=whatsappAdEvidence(merged),ad=evidence.ad,adFingerprint=fingerprint(ad);
    const changedImage=!existing||expired||adFingerprint!==existing.adFingerprint||existing.ocrStatus==='PROCESSING';
    const live=['INCOMING','AUTO_GREETING'].includes(input.sourceKind);
    const preserveSource=!!existing&&(older||same&&!live&&['INCOMING','AUTO_GREETING'].includes(existing.sourceKind));
    const sourceTimestamp=preserveSource?existing!.sourceTimestamp:new Date(input.sourceTimestamp);
    const data={organizationId:sender.organizationId,senderId:sender.id,phone:parsed.data,contactName:clean(input.name,150)||existing?.contactName||null,providerMessageId:preserveSource?existing!.providerMessageId:input.providerMessageId,sourceTimestamp,receivedAt:preserveSource?existing!.receivedAt:new Date(Math.min(input.receivedAt,now)),sourceKind:preserveSource?existing!.sourceKind:input.sourceKind,encryptedAd:encrypt(JSON.stringify(ad)),adFingerprint,expiresAt:new Date(sourceTimestamp.getTime()+retentionMs),...(changedImage?{ocrStatus:hasImage(ad)?'PENDING':'UNAVAILABLE',ocrError:null,processingAt:null,processedAt:hasImage(ad)?null:new Date()}: {})};
    if(existing)await tx.whatsAppAdContext.update({where:{id},data:{...data,version:{increment:1}}});
    else await tx.whatsAppAdContext.create({data:{id,...data}});
  });
  const saved=await db.whatsAppAdContext.findUnique({where:{id}});if(saved)await enrichWhatsAppAdConversations(saved);
}
export async function recentWhatsAppAdContext(accountId:string,phone:string,timestamp:number){
  const row=await db.whatsAppAdContext.findFirst({where:{senderId:accountId,phone,sourceKind:{in:['INCOMING','AUTO_GREETING']},expiresAt:{gt:new Date()},sourceTimestamp:{gte:new Date(timestamp-associationMs),lte:new Date(timestamp+1000)}}});
  return row?readAd(row):undefined;
}
function eligibleConversation(conversation:WhatsAppFollowupConversation,row:WhatsAppAdContext){
  return Math.abs(row.sourceTimestamp.getTime()-conversation.startedAt.getTime())<=associationMs;
}
export async function enrichWhatsAppAdConversations(row:WhatsAppAdContext){
  await retry(async tx=>{
    if(!(await tx.whatsAppAdContext.updateMany({where:{id:row.id,version:row.version,adFingerprint:row.adFingerprint,expiresAt:{gt:new Date()}},data:{updatedAt:new Date()}})).count)return;
    const conversation=await tx.whatsAppFollowupConversation.findFirst({where:{organizationId:row.organizationId,senderId:row.senderId,phone:row.phone},orderBy:{startedAt:'desc'}});
    if(!conversation||!eligibleConversation(conversation,row))return;
    const current=(conversation.ad||{}) as WhatsAppAdMetadata,ad=readAd(row);if(!sameWhatsAppAd(current,ad))return;
    if(!Object.keys(current).length&&!['INCOMING','AUTO_GREETING'].includes(row.sourceKind))return;
    const config=conversation.config as unknown as FollowupConfig,evidence=whatsappAdEvidence({...current,...ad},config);
    const project=evidence.project&&conversation.project===config.fallbackProject&&conversation.forwardStatus==='NOT_READY'&&!await tx.whatsAppFollowupMessage.findFirst({where:{conversationId:conversation.id,kind:{in:['LEAD','LEAD_PART']}}})?evidence.project:undefined;
    await tx.whatsAppFollowupConversation.update({where:{id:conversation.id},data:{ad:json(evidence.ad),...(project?{project}:{}),version:{increment:1}}});
  });
}
export async function maintainWhatsAppAdContexts(){
  await ensureWhatsAppFollowupStorage();const now=new Date();
  await db.whatsAppAdContext.deleteMany({where:{expiresAt:{lt:now}}});
  const row=await db.whatsAppAdContext.findFirst({where:{expiresAt:{gt:now},OR:[{ocrStatus:'PENDING'},{ocrStatus:'PROCESSING',processingAt:{lt:new Date(Date.now()-10*60000)}}]},orderBy:{receivedAt:'asc'}});if(!row)return;
  const claimed=await db.whatsAppAdContext.updateMany({where:{id:row.id,version:row.version,ocrStatus:row.ocrStatus},data:{ocrStatus:'PROCESSING',processingAt:now,ocrError:null,version:{increment:1}}});if(!claimed.count)return;
  const ad=readAd(row);
  let result:{text:string;confidence:number;status:'DONE'|'UNAVAILABLE'|'FAILED';reason?:string};
  try{const {recognizeWhatsAppCreative}=await import('./whatsapp-creative-ocr');result=await recognizeWhatsAppCreative(ad);}catch{result={text:'',confidence:0,status:'FAILED',reason:'Creative text recognition failed.'};}
  const evidence=whatsappAdEvidence({...ad,...(result.status==='DONE'&&result.text.trim()?{creativeText:result.text.trim().slice(0,8000)}:{})});
  const saved=await db.whatsAppAdContext.updateMany({where:{id:row.id,version:row.version+1,adFingerprint:row.adFingerprint,ocrStatus:'PROCESSING'},data:{encryptedAd:encrypt(JSON.stringify(evidence.ad)),ocrStatus:result.status,ocrError:result.reason?.slice(0,300)||null,processedAt:new Date(),processingAt:null,version:{increment:1}}});
  if(saved.count){const latest=await db.whatsAppAdContext.findUnique({where:{id:row.id}});if(latest)await enrichWhatsAppAdConversations(latest);}
}
function publicContext(row:WhatsAppAdContext,includeThumbnail=false,config?:Pick<FollowupConfig,'adMappings'>):WhatsAppAdContextDTO{
  const ad=whatsappAdEvidence(readAd(row),config).ad;if(!includeThumbnail)delete ad.thumbnail;
  return {id:row.id,accountId:row.senderId,phone:row.phone,name:row.contactName,ad,purpose:ad.purpose||null,status:row.ocrStatus as WhatsAppAdContextDTO['status'],sourceKind:row.sourceKind,sourceTimestamp:row.sourceTimestamp.toISOString(),receivedAt:row.receivedAt.toISOString(),processedAt:row.processedAt?.toISOString()||null,expiresAt:row.expiresAt.toISOString(),error:row.ocrError};
}
export async function whatsappAdContextAction(path:string[],request:Request,organizationId:string){
  if(path.length===1){
    const params=new URL(request.url).searchParams,page=Math.floor(Math.max(1,Math.min(1000,Number(params.get('page'))||1)));
    const where={organizationId,expiresAt:{gt:new Date()},...(params.get('accountId')?{senderId:params.get('accountId')!}:{})};
    const [rows,total]=await Promise.all([db.whatsAppAdContext.findMany({where,orderBy:{receivedAt:'desc'},skip:(page-1)*25,take:25}),db.whatsAppAdContext.count({where})]);
    const rules=await db.whatsAppFollowupRule.findMany({where:{organizationId,senderId:{in:rows.map(row=>row.senderId)}}});
    return {contexts:rows.map(row=>{
      const accountRules=rules.filter(rule=>rule.senderId===row.senderId);
      // Ad cards belong to an account, while mappings belong to a flow. Until
      // a greeting identifies its flow, multiple configurations are ambiguous.
      return publicContext(row,false,accountRules.length===1?accountRules[0].config as unknown as FollowupConfig:undefined);
    }),total,page,pageSize:25};
  }
  if(path.length===2){const row=await db.whatsAppAdContext.findFirst({where:{id:path[1],organizationId,expiresAt:{gt:new Date()}}});if(!row)throw new AppError(404,'Ad context not found.');const rules=await db.whatsAppFollowupRule.findMany({where:{organizationId,senderId:row.senderId},select:{config:true},take:2});return publicContext(row,true,rules.length===1?rules[0].config as unknown as FollowupConfig:undefined);}
  throw new AppError(404,'Ad context endpoint not found.');
}
