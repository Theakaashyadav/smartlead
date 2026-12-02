import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
const storage=vi.hoisted(()=>({rows:new Map<string,any>(),findUnique:vi.fn(),findMany:vi.fn(),upsert:vi.fn(),remove:vi.fn(),bulk:vi.fn(),transaction:vi.fn(),database:vi.fn()}));
vi.mock('@/lib/db',()=>({usingSQLite:false,db:{setting:{findUnique:storage.findUnique,findMany:storage.findMany,upsert:storage.upsert,deleteMany:storage.remove}}}));
vi.mock('@/lib/mongo-storage',()=>({mongoDatabase:storage.database}));
import { socketAuthState } from '@/lib/whatsapp-socket-auth';

const ROUND_TRIP_MS=75;
const latency=(task:()=>unknown)=>new Promise<any>(resolve=>setTimeout(()=>resolve(task()),ROUND_TRIP_MS));
beforeEach(()=>{
  storage.rows.clear();for(const value of Object.values(storage))if(typeof value==='function')value.mockReset();
  storage.findUnique.mockImplementation(async(input)=>storage.rows.get(input.where.key)||null);
  storage.findMany.mockImplementation(input=>latency(()=>input.where.key.in.flatMap((key:string)=>storage.rows.has(key)?[{key,value:storage.rows.get(key).value}]:[])));
  storage.upsert.mockImplementation(input=>latency(()=>{const row={_id:input.where.key,key:input.where.key,value:input.update.value};storage.rows.set(row.key,row);return row;}));
  storage.remove.mockImplementation(input=>latency(()=>{let count=0;for(const key of storage.rows.keys())if(key===input.where.key||key.startsWith(input.where.key?.startsWith)){storage.rows.delete(key);count++;}return {count};}));
  storage.bulk.mockImplementation((operations)=>latency(()=>{
    for(const operation of operations){
      if(operation.updateOne){const {filter,update}=operation.updateOne;storage.rows.set(filter._id,{_id:filter._id,key:filter._id,value:update.$set.value});}
      else if(operation.deleteOne)storage.rows.delete(operation.deleteOne.filter._id);
    }
    return {acknowledged:true};
  }));
  storage.transaction.mockImplementation(async work=>{const result=await work();await latency(()=>undefined);return result;});
  storage.database.mockResolvedValue({collection:()=>({bulkWrite:storage.bulk}),client:{withSession:(work:any)=>work({withTransaction:storage.transaction})}});
});
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();});

describe('WhatsApp first-login key storage latency',()=>{
  it('measures the installed SDK first-login pre-key transaction at hosted storage latency',async()=>{
    const {addTransactionCapability,getNextPreKeysNode,INITIAL_PREKEY_COUNT}=await import('baileys');
    expect(INITIAL_PREKEY_COUNT).toBe(812);
    const auth=await socketAuthState('pre-key-latency');
    const keys=addTransactionCapability(auth.state.keys,pino({level:'silent'}),{maxCommitRetries:1,delayBetweenTriesMs:0});
    vi.useFakeTimers();const started=Date.now();
    const pending=keys.transaction(()=>getNextPreKeysNode({creds:auth.state.creds,keys},INITIAL_PREKEY_COUNT),'pre-key-upload');
    await vi.runAllTimersAsync();const result=await pending;
    const list=(result.node.content as Array<{tag:string;content?:unknown[]}>).find(node=>node.tag==='list');
    expect(list?.content).toHaveLength(INITIAL_PREKEY_COUNT);
    expect(storage.upsert).not.toHaveBeenCalled();expect(storage.bulk).toHaveBeenCalledOnce();
    expect(storage.bulk.mock.calls[0][0]).toHaveLength(INITIAL_PREKEY_COUNT);
    expect(storage.transaction).toHaveBeenCalledWith(expect.any(Function),expect.objectContaining({writeConcern:{w:'majority'}}));
    expect(Date.now()-started).toBe(ROUND_TRIP_MS*2);
    expect((await auth.state.keys.get('pre-key',['1','812']))['812']).toBeDefined();
    expect(storage.findMany).not.toHaveBeenCalled();
    expect(JSON.stringify([...storage.rows.values()])).not.toContain('public');
  });
  it('keeps a failed batch sticky so uncommitted keys and later credentials cannot be used',async()=>{
    const auth=await socketAuthState('failed-batch');
    storage.bulk.mockRejectedValueOnce(new Error('Storage unavailable'));
    const failed=auth.state.keys.set({session:{alice:Buffer.from('private-session')}});
    await expect(failed).rejects.toThrow('Storage unavailable');
    await expect(auth.state.keys.get('session',['alice'])).rejects.toThrow('Storage unavailable');
    await expect(auth.saveCreds()).rejects.toThrow('Storage unavailable');
    expect(storage.upsert).not.toHaveBeenCalled();expect(storage.rows.size).toBe(0);
    auth.dispose();
  });
  it('finishes the real 812-key commit promptly and restores every key after reopening the auth store',async()=>{
    const {addTransactionCapability,getNextPreKeysNode,INITIAL_PREKEY_COUNT}=await import('baileys');
    const auth=await socketAuthState('pre-key-cold-restore');
    auth.state.creds.me={id:'919876543210:1@s.whatsapp.net',name:'Synthetic linked account'};
    const keys=addTransactionCapability(auth.state.keys,pino({level:'silent'}),{maxCommitRetries:1,delayBetweenTriesMs:0});
    const started=performance.now();
    const result=await keys.transaction(()=>getNextPreKeysNode({creds:auth.state.creds,keys},INITIAL_PREKEY_COUNT),'pre-key-upload');
    expect(performance.now()-started).toBeLessThan(3000);
    expect(storage.bulk).toHaveBeenCalledOnce();expect(storage.upsert).not.toHaveBeenCalled();
    Object.assign(auth.state.creds,result.update);await auth.saveCreds();
    const ids=Array.from({length:INITIAL_PREKEY_COUNT},(_,index)=>String(index+1));
    const expected=await auth.state.keys.get('pre-key',ids);auth.dispose();
    const restored=await socketAuthState('pre-key-cold-restore');
    expect(restored.state.creds.noiseKey).toEqual(auth.state.creds.noiseKey);
    expect(restored.state.creds.me?.id).toBe(auth.state.creds.me.id);
    expect(restored.state.creds.nextPreKeyId).toBe(813);
    expect(await restored.state.keys.get('pre-key',ids)).toEqual(expected);
    expect(storage.findMany).toHaveBeenCalledOnce();
    restored.dispose();
  });
  it('does not overwrite a newly committed key with an older database read',async()=>{
    const initial=await socketAuthState('read-write-order');
    vi.useFakeTimers();
    const first=initial.state.keys.set({session:{alice:Buffer.from('old-session')}});await vi.runAllTimersAsync();await first;
    const auth=await socketAuthState('read-write-order');let release!:()=>void;
    storage.findMany.mockImplementationOnce(input=>{const rows=input.where.key.in.map((key:string)=>({key,value:storage.rows.get(key).value}));return new Promise(resolve=>{release=()=>resolve(rows);});});
    const read=auth.state.keys.get('session',['alice']);await Promise.resolve();await Promise.resolve();
    expect(storage.findMany).toHaveBeenCalledOnce();
    const update=auth.state.keys.set({session:{alice:Buffer.from('new-session')}});await vi.runAllTimersAsync();await update;
    release();expect((await read).alice).toEqual(Buffer.from('new-session'));
    expect((await auth.state.keys.get('session',['alice'])).alice).toEqual(Buffer.from('new-session'));
  });
});
