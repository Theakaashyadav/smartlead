import {EventEmitter} from 'node:events';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';

const runtime=vi.hoisted(()=>({fork:vi.fn(),mkdir:vi.fn(),remove:vi.fn(),children:[] as any[]}));
vi.mock('node:child_process',async original=>({...await original<typeof import('node:child_process')>(),fork:runtime.fork}));
vi.mock('node:fs/promises',async original=>({...await original<typeof import('node:fs/promises')>(),mkdtemp:runtime.mkdir,rm:runtime.remove}));

import {closeWhatsAppCreativeOCR,recognizeWhatsAppCreative} from '@/lib/whatsapp-creative-ocr';

class FakeChild extends EventEmitter{
  connected=true;exitCode:number|null=null;signalCode:string|null=null;
  send=vi.fn((_packet:unknown,callback?:(error:Error|null)=>void)=>{callback?.(null);return true;});
  kill=vi.fn((signal:string)=>{this.connected=false;this.signalCode=signal;this.emit('exit',null,signal);this.emit('close',null,signal);return true;});
}
const fixture=readFileSync('tests/fixtures/ad-creative-text.png');
let sequence=0;
function creative(){const bytes=Buffer.from(fixture);bytes[bytes.length-1]^=++sequence;return {thumbnail:`data:image/png;base64,${bytes.toString('base64')}`};}
async function child(index=0){await vi.waitFor(()=>expect(runtime.children.length).toBeGreaterThan(index));return runtime.children[index] as FakeChild;}
async function ready(current:FakeChild,request=0){current.emit('message',{type:'ready'});await vi.waitFor(()=>expect(current.send.mock.calls.length).toBeGreaterThan(request));return current.send.mock.calls[request][0] as {requestId:string;image:string};}
function answer(current:FakeChild,requestId:string){current.emit('message',{type:'result',requestId,text:'GREEN VISTA 2 BHK HOMES',confidence:95});}

beforeEach(()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
  runtime.children.length=0;runtime.fork.mockReset();runtime.mkdir.mockReset();runtime.remove.mockReset().mockResolvedValue(undefined);
  runtime.mkdir.mockImplementation(async()=>path.join(tmpdir(),`smartlead-ocr-lifecycle-${++sequence}`));
  runtime.fork.mockImplementation(()=>{const process=new FakeChild();runtime.children.push(process);return process;});
});
afterEach(async()=>{await closeWhatsAppCreativeOCR();vi.useRealTimers();vi.unstubAllEnvs();vi.restoreAllMocks();});

describe('managed creative OCR process lifecycle',()=>{
  it('kills an initializer failure, cleans its parent-owned directory, excludes application secrets, and retries in a fresh process',async()=>{
    vi.stubEnv('SESSION_SECRET','private-session-secret');vi.stubEnv('MONGODB_URI','private-database-url');vi.stubEnv('NODE_OPTIONS','--trace-warnings');
    const first=recognizeWhatsAppCreative(creative()),failed=await child();
    failed.emit('message',{type:'failure',directory:'C:/not-the-owned-directory'});
    expect(await first).toMatchObject({status:'FAILED',text:''});expect(failed.kill).toHaveBeenCalledWith('SIGKILL');
    const [script,args,options]=runtime.fork.mock.calls[0];
    expect(script).toBe(path.join(process.cwd(),'scripts','whatsapp-creative-ocr.mjs'));
    expect(options).toMatchObject({windowsHide:true,execArgv:[],stdio:['ignore','ignore','ignore','ipc']});
    expect(options.env).not.toHaveProperty('SESSION_SECRET');expect(options.env).not.toHaveProperty('MONGODB_URI');expect(options.env).not.toHaveProperty('NODE_OPTIONS');
    expect(Object.keys(options.env).every(key=>['SystemRoot','SYSTEMROOT','WINDIR','TEMP','TMP','PATH','NODE_ENV'].includes(key))).toBe(true);
    expect(runtime.remove).toHaveBeenCalledWith(args[0],{recursive:true,force:true});
    expect(runtime.remove).not.toHaveBeenCalledWith('C:/not-the-owned-directory',expect.anything());
    const retry=recognizeWhatsAppCreative(creative()),fresh=await child(1),packet=await ready(fresh);answer(fresh,packet.requestId);
    expect(await retry).toMatchObject({status:'DONE',text:'GREEN VISTA 2 BHK HOMES'});expect(failed.kill).toHaveBeenCalledOnce();
  });

  it('hard-stops a never-ready initializer within its deadline and completes the caller promise',async()=>{
    const result=recognizeWhatsAppCreative(creative()),current=await child();
    await vi.advanceTimersByTimeAsync(25000);
    expect(await result).toMatchObject({status:'FAILED',text:''});expect(current.kill).toHaveBeenCalledOnce();expect(current.send).not.toHaveBeenCalled();
    expect(runtime.remove).toHaveBeenCalledWith(runtime.fork.mock.calls[0][1][0],{recursive:true,force:true});
  });

  it('kills a running recognition that misses its deadline instead of leaving its SDK threads alive',async()=>{
    const result=recognizeWhatsAppCreative(creative()),current=await child();await ready(current);
    await vi.advanceTimersByTimeAsync(25000);
    expect(await result).toMatchObject({status:'FAILED',text:''});expect(current.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('closes an unresolved initialization immediately and rejects its pending recognition',async()=>{
    const result=recognizeWhatsAppCreative(creative()),current=await child();
    await closeWhatsAppCreativeOCR();
    expect(await result).toMatchObject({status:'FAILED',text:''});expect(current.kill).toHaveBeenCalledOnce();expect(current.send).not.toHaveBeenCalled();
  });

  it('closes an active recognition, ignores its late result, and permits a clean retry',async()=>{
    const result=recognizeWhatsAppCreative(creative()),current=await child(),packet=await ready(current);
    await closeWhatsAppCreativeOCR();answer(current,packet.requestId);
    expect(await result).toMatchObject({status:'FAILED',text:''});expect(current.kill).toHaveBeenCalledOnce();
    const retry=recognizeWhatsAppCreative(creative()),fresh=await child(1),next=await ready(fresh);answer(fresh,next.requestId);
    expect(await retry).toMatchObject({status:'DONE'});
  });

  it('cancels accepted queued work during shutdown instead of spawning a replacement process',async()=>{
    const first=recognizeWhatsAppCreative(creative()),second=recognizeWhatsAppCreative(creative()),current=await child();await ready(current);
    await closeWhatsAppCreativeOCR();
    expect(await first).toMatchObject({status:'FAILED'});expect(await second).toMatchObject({status:'FAILED'});
    expect(runtime.fork).toHaveBeenCalledOnce();expect(current.kill).toHaveBeenCalledOnce();
  });

  it('settles pending work after an unexpected process exit and rejects oversized IPC output',async()=>{
    const result=recognizeWhatsAppCreative(creative()),current=await child();await ready(current);
    current.exitCode=1;current.connected=false;current.emit('exit',1,null);
    expect(await result).toMatchObject({status:'FAILED',text:''});
    const retry=recognizeWhatsAppCreative(creative()),fresh=await child(1),packet=await ready(fresh);
    fresh.emit('message',{type:'result',requestId:packet.requestId,text:'x'.repeat(8001),confidence:95});
    expect(await retry).toMatchObject({status:'FAILED',text:''});expect(fresh.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('serializes two accepted images in one reusable process and bounds the waiting queue',async()=>{
    const first=recognizeWhatsAppCreative(creative()),second=recognizeWhatsAppCreative(creative()),third=recognizeWhatsAppCreative(creative());
    expect(await third).toMatchObject({status:'FAILED',reason:expect.stringContaining('busy')});
    const current=await child(),packet=await ready(current);answer(current,packet.requestId);expect(await first).toMatchObject({status:'DONE'});
    await vi.waitFor(()=>expect(current.send).toHaveBeenCalledTimes(2));
    answer(current,(current.send.mock.calls[1][0] as {requestId:string}).requestId);expect(await second).toMatchObject({status:'DONE'});
    expect(runtime.fork).toHaveBeenCalledOnce();
  });
});
