import {createHash} from 'node:crypto';
import {fork,type ChildProcess} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import type {WhatsAppAdMetadata} from './whatsapp-followup-shared';

export type CreativeOCRResult={text:string;confidence:number;status:'DONE'|'UNAVAILABLE'|'FAILED';reason?:string};
const MAX_IMAGE_BYTES=2*1024*1024;
const MAX_PIXELS=8*1024*1024;
const MAX_DIMENSION=4096;
const IDLE_MS=120000;
const cache=new Map<string,{result:CreativeOCRResult;expiresAt:number}>();
type PendingRecognition={resolve:(value:{text:string;confidence:number})=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>};
type Engine={child:ChildProcess;directory:string;ready:Promise<void>;rejectReady:(error:Error)=>void;stopped:boolean;pending:Map<string,PendingRecognition>;initializationTimer:ReturnType<typeof setTimeout>;exited:Promise<void>;cleanup?:Promise<void>};
let engine:Engine|undefined;
let starting:Promise<Engine>|undefined;
let idleTimer:ReturnType<typeof setTimeout>|undefined;
let completedJobs=0;
let queued=0;
let lane:Promise<void>=Promise.resolve();
let engineGeneration=0;
let queueGeneration=0;
let requestSequence=0;

export function isSafeCreativeImageUrl(value:unknown):value is string{
  if(typeof value!=='string'||value.length>4096)return false;
  try{
    const url=new URL(value),host=url.hostname.toLowerCase();
    return url.protocol==='https:'&&!url.username&&!url.password&&(!url.port||url.port==='443')&&
      (host==='fbcdn.net'||host.endsWith('.fbcdn.net')||host==='cdninstagram.com'||host.endsWith('.cdninstagram.com')||host==='lookaside.fbsbx.com'||host==='whatsapp.net'||host.endsWith('.whatsapp.net'));
  }catch{return false;}
}

export function creativeImageDimensions(bytes:Uint8Array):{width:number;height:number}|null{
  const image=Buffer.from(bytes);
  if(image.length<24||image.length>MAX_IMAGE_BYTES)return null;
  let width=0,height=0;
  if(image.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))&&image.toString('ascii',12,16)==='IHDR'){
    width=image.readUInt32BE(16);height=image.readUInt32BE(20);
  }else if(image[0]===255&&image[1]===216){
    let offset=2;
    while(offset+3<image.length){
      if(image[offset++]!==255)return null;
      while(offset<image.length&&image[offset]===255)offset++;
      const marker=image[offset++];
      if(marker===217||marker===218)break;
      if(marker===1||marker>=208&&marker<=215)continue;
      if(offset+2>image.length)return null;
      const length=image.readUInt16BE(offset);
      if(length<2||offset+length>image.length)return null;
      if([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker)){
        if(length<8)return null;height=image.readUInt16BE(offset+3);width=image.readUInt16BE(offset+5);break;
      }
      offset+=length;
    }
  }
  return width>0&&height>0&&width<=MAX_DIMENSION&&height<=MAX_DIMENSION&&width*height<=MAX_PIXELS?{width,height}:null;
}

function embeddedImage(value:unknown):Buffer|null{
  if(typeof value!=='string'||value.length>190000)return null;
  const match=/^data:image\/(?:jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if(!match)return null;
  const image=Buffer.from(match[1],'base64');
  return creativeImageDimensions(image)?image:null;
}

async function downloadCreativeImage(value:string):Promise<Buffer|null>{
  let current=value;
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),6500);
  try{
    for(let redirect=0;redirect<4;redirect++){
      if(!isSafeCreativeImageUrl(current))return null;
      const response=await fetch(current,{redirect:'manual',signal:controller.signal,headers:{Accept:'image/jpeg,image/png'}});
      if([301,302,303,307,308].includes(response.status)){
        const location=response.headers.get('location');await response.body?.cancel();
        if(!location)return null;current=new URL(location,current).toString();continue;
      }
      if(!response.ok||!/^image\/(?:jpeg|png)(?:;|$)/i.test(response.headers.get('content-type')||'')||Number(response.headers.get('content-length'))>MAX_IMAGE_BYTES){await response.body?.cancel();return null;}
      if(!response.body)return null;
      const reader=response.body.getReader(),chunks:Buffer[]=[];let length=0;
      try{
        while(true){const chunk=await reader.read();if(chunk.done)break;length+=chunk.value.length;if(length>MAX_IMAGE_BYTES){await reader.cancel();return null;}chunks.push(Buffer.from(chunk.value));}
      }finally{reader.releaseLock();}
      const image=Buffer.concat(chunks);return creativeImageDimensions(image)?image:null;
    }
    return null;
  }catch{return null;}finally{clearTimeout(timer);}
}

async function removeLanguageDirectory(directory:string){
  if(path.dirname(directory)===path.resolve(tmpdir())&&path.basename(directory).startsWith('smartlead-ocr-'))await rm(directory,{recursive:true,force:true}).catch(()=>{});
}

function stopEngine(current:Engine){
  if(current.stopped)return;
  current.stopped=true;clearTimeout(current.initializationTimer);
  const error=new Error('Creative recognition process stopped');
  current.rejectReady(error);
  for(const pending of current.pending.values()){clearTimeout(pending.timer);pending.reject(error);}
  current.pending.clear();
  if(engine===current)engine=undefined;
  // This handle exists before SDK initialization. Killing the process also
  // kills any Tesseract worker threads whose initializer never resolved.
  try{if(current.child.exitCode===null&&current.child.signalCode===null)current.child.kill('SIGKILL');}catch{/* The process may already have exited. */}
  current.cleanup=current.exited.then(()=>removeLanguageDirectory(current.directory)).catch(()=>{});
}

async function waitForCleanup(work:Promise<unknown>){
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{await Promise.race([work,new Promise<void>(resolve=>{timer=setTimeout(resolve,1500);})]);}finally{clearTimeout(timer);}
}

async function getEngine():Promise<Engine>{
  clearTimeout(idleTimer);
  if(engine&&!engine.stopped){const current=engine;await current.ready;return current;}
  if(starting)return starting;
  const generation=engineGeneration;
  const startup=(async()=>{
    const directory=await mkdtemp(path.join(tmpdir(),'smartlead-ocr-'));
    if(generation!==engineGeneration){await removeLanguageDirectory(directory);throw new Error('Creative recognition was stopped');}
    let child:ChildProcess;
    try{
      const env:NodeJS.ProcessEnv={NODE_ENV:process.env.NODE_ENV};
      for(const key of ['SystemRoot','SYSTEMROOT','WINDIR','TEMP','TMP','PATH','NODE_ENV'])if(process.env[key]!==undefined)env[key]=process.env[key];
      child=fork(path.join(process.cwd(),'scripts','whatsapp-creative-ocr.mjs'),[directory],{windowsHide:true,stdio:['ignore','ignore','ignore','ipc'],execArgv:[],env});
    }catch{await removeLanguageDirectory(directory);throw new Error('Creative recognition could not start');}
    let resolveReady!:()=>void,rejectReady!:(error:Error)=>void,resolveExit!:()=>void;
    const ready=new Promise<void>((resolve,reject)=>{resolveReady=resolve;rejectReady=reject;});
    const exited=new Promise<void>(resolve=>{resolveExit=resolve;});
    const current:Engine={child,directory,ready,rejectReady,stopped:false,pending:new Map(),exited,initializationTimer:setTimeout(()=>stopEngine(current),25000)};
    engine=current;
    const exitedNow=()=>{resolveExit();stopEngine(current);};
    child.once('exit',exitedNow);child.once('close',exitedNow);
    child.once('error',()=>{resolveExit();stopEngine(current);});
    child.once('disconnect',()=>stopEngine(current));
    child.on('message',value=>{
      if(current.stopped||!value||typeof value!=='object')return;
      const packet=value as {type?:unknown;requestId?:unknown;text?:unknown;confidence?:unknown};
      if(packet.type==='ready'){clearTimeout(current.initializationTimer);resolveReady();return;}
      if(packet.type==='failure'){stopEngine(current);return;}
      if(packet.type!=='result'||typeof packet.requestId!=='string')return;
      const pending=current.pending.get(packet.requestId);if(!pending)return;
      if(typeof packet.text!=='string'||packet.text.length>8000||typeof packet.confidence!=='number'||!Number.isFinite(packet.confidence)){stopEngine(current);return;}
      clearTimeout(pending.timer);current.pending.delete(packet.requestId);pending.resolve({text:packet.text,confidence:packet.confidence});
    });
    try{await ready;if(current.stopped||generation!==engineGeneration)throw new Error('Creative recognition was stopped');return current;}
    catch{stopEngine(current);if(current.cleanup)await waitForCleanup(current.cleanup);throw new Error('Creative recognition could not initialize');}
  })();
  starting=startup;
  try{return await startup;}finally{if(starting===startup)starting=undefined;}
}

async function recognizeInChild(current:Engine,image:Buffer){
  if(current.stopped||!current.child.connected)throw new Error('Creative recognition is unavailable');
  const requestId=`image-${++requestSequence}`;
  return new Promise<{text:string;confidence:number}>((resolve,reject)=>{
    const timer=setTimeout(()=>stopEngine(current),25000);
    current.pending.set(requestId,{resolve,reject,timer});
    try{current.child.send({type:'recognize',requestId,image:image.toString('base64')},error=>{if(error)stopEngine(current);});}
    catch{stopEngine(current);}
  });
}

async function closeEngine(cancelQueued:boolean){
  if(cancelQueued)queueGeneration++;
  engineGeneration++;clearTimeout(idleTimer);completedJobs=0;
  const previous=engine,pendingStartup=starting;
  starting=undefined;
  if(previous)stopEngine(previous);
  await waitForCleanup(Promise.allSettled([previous?.cleanup,pendingStartup]));
}

export function closeWhatsAppCreativeOCR(){return closeEngine(true);}

function scheduleIdleClose(){
  clearTimeout(idleTimer);idleTimer=setTimeout(()=>void closeWhatsAppCreativeOCR(),IDLE_MS);idleTimer.unref?.();
}

async function recognize(ad:WhatsAppAdMetadata):Promise<CreativeOCRResult>{
  let image:Buffer|null=null;
  // Full creative images are often more readable than the small chat preview.
  // Only explicit provider image URLs on Meta CDNs are fetched; referral pages
  // and links opened by a person in WhatsApp are never crawled.
  const candidates=[...new Set([ad.imageUrl,ad.thumbnailUrl].filter(isSafeCreativeImageUrl))].slice(0,2);
  for(const candidate of candidates){image=await downloadCreativeImage(candidate);if(image)break;}
  image??=embeddedImage(ad.thumbnail);
  if(!image)return {status:'UNAVAILABLE',text:'',confidence:0,reason:'WhatsApp did not provide a usable JPEG or PNG creative.'};
  const fingerprint=createHash('sha256').update(image).digest('hex'),saved=cache.get(fingerprint);
  if(saved&&saved.expiresAt>Date.now())return {...saved.result};
  try{
    if(completedJobs>=30)await closeEngine(false);
    const output=await recognizeInChild(await getEngine(),image);
    completedJobs++;
    const text=output.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'').trim().slice(0,8000);
    const confidence=Number.isFinite(output.confidence)?Math.max(0,Math.min(100,output.confidence)):0;
    const result:CreativeOCRResult=confidence>=55&&(text.match(/\p{L}/gu)||[]).length>=4?{status:'DONE',text,confidence}:{status:'UNAVAILABLE',text:'',confidence,reason:'The creative has no reliably readable text.'};
    cache.delete(fingerprint);cache.set(fingerprint,{result,expiresAt:Date.now()+30*60000});
    while(cache.size>64)cache.delete(cache.keys().next().value!);
    return result;
  }catch{
    await closeWhatsAppCreativeOCR();
    return {status:'FAILED',text:'',confidence:0,reason:'Creative text recognition could not finish. The captured image is still available.'};
  }finally{scheduleIdleClose();}
}

export async function recognizeWhatsAppCreative(ad:WhatsAppAdMetadata):Promise<CreativeOCRResult>{
  if(queued>=2)return {status:'FAILED',text:'',confidence:0,reason:'Creative text recognition is busy. Try this creative again later.'};
  queued++;
  const generation=queueGeneration;
  const operation=lane.then(()=>generation===queueGeneration?recognize(ad):{status:'FAILED' as const,text:'',confidence:0,reason:'Creative text recognition was stopped.'});
  lane=operation.then(()=>{},()=>{});
  try{return await operation;}finally{queued--;}
}
