import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { clearSocketAuth, socketAuthState } from '@/lib/whatsapp-socket-auth';

beforeEach(()=>db.setting.deleteMany({where:{key:{startsWith:'whatsapp-socket-auth:'}}}));
afterAll(()=>db.$disconnect());
afterEach(()=>vi.restoreAllMocks());

describe('encrypted browserless WhatsApp authentication',()=>{
  it('restores credentials and binary Signal keys from the database without plaintext secrets',async()=>{
    const auth=await socketAuthState('one');
    auth.state.creds.advSecretKey='private-auth-secret';
    await auth.saveCreds();
    await auth.state.keys.set({session:{alice:Buffer.from('private-signal-session')}});
    const stored=JSON.stringify(await db.setting.findMany());
    expect(stored).not.toContain('private-auth-secret');expect(stored).not.toContain('private-signal-session');
    const restored=await socketAuthState('one');
    expect(restored.state.creds.advSecretKey).toBe('private-auth-secret');
    expect(restored.state.creds.noiseKey.private).toEqual(auth.state.creds.noiseKey.private);
    expect((await restored.state.keys.get('session',['alice'])).alice).toEqual(Buffer.from('private-signal-session'));
  });
  it('isolates organisations and removes only the selected account on logout',async()=>{
    const one=await socketAuthState('one');const two=await socketAuthState('two');
    await one.state.keys.set({session:{same:Buffer.from('one')}});
    await two.state.keys.set({session:{same:Buffer.from('two')}});
    await one.state.keys.set({session:{same:null}});
    expect(await one.state.keys.get('session',['same'])).toEqual({});
    await clearSocketAuth('one');
    expect((await two.state.keys.get('session',['same'])).same).toEqual(Buffer.from('two'));
  });
  it('refuses to replace unreadable authentication with a new identity',async()=>{
    await db.setting.create({data:{key:'whatsapp-socket-auth:one:creds',value:{encrypted:'corrupted'}}});
    await expect(socketAuthState('one')).rejects.toThrow('could not be decrypted');
    expect((await db.setting.findUniqueOrThrow({where:{key:'whatsapp-socket-auth:one:creds'}})).value).toEqual({encrypted:'corrupted'});
  });
  it('ignores queued and late writes from a socket cancelled by logout',async()=>{
    const auth=await socketAuthState('one');await auth.saveCreds();
    const queued=auth.state.keys.set({session:{old:Buffer.from('old-session')}});
    auth.dispose();await queued;await auth.flush();await clearSocketAuth('one');
    await auth.saveCreds();await auth.state.keys.set({session:{late:Buffer.from('late-session')}});
    expect(await db.setting.count({where:{key:{startsWith:'whatsapp-socket-auth:one:'}}})).toBe(0);
  });
  it('clears an already running write from a disposed auth store before logout resolves',async()=>{
    const auth=await socketAuthState('one');await auth.saveCreds();
    const upsert=db.setting.upsert.bind(db.setting);let release!:()=>void;
    const blocked=new Promise<void>(resolve=>{release=resolve;});let writing=false;
    vi.spyOn(db.setting,'upsert').mockImplementation((input:any)=>{
      if(input.where.key.startsWith('whatsapp-socket-auth:one:')){writing=true;return blocked.then(()=>upsert(input)) as ReturnType<typeof db.setting.upsert>;}
      return upsert(input);
    });
    auth.state.creds.advSecretKey='changed-auth-secret';
    const pending=auth.saveCreds();
    await vi.waitFor(()=>expect(writing).toBe(true));auth.dispose();
    const clear=clearSocketAuth('one');release();await Promise.all([pending,clear]);
    expect(await db.setting.count({where:{key:{startsWith:'whatsapp-socket-auth:one:'}}})).toBe(0);
  });
  it('returns committed key snapshots without rereading storage or exposing mutable cached buffers',async()=>{
    const auth=await socketAuthState('one');const value=Buffer.from('saved-session');
    await auth.state.keys.set({session:{cached:value}});value.fill(0);
    const reads=vi.spyOn(db.setting,'findMany');
    const first=await auth.state.keys.get('session',['cached']);
    expect(first.cached).toEqual(Buffer.from('saved-session'));first.cached.fill(0);
    expect((await auth.state.keys.get('session',['cached'])).cached).toEqual(Buffer.from('saved-session'));
    expect(reads).not.toHaveBeenCalled();
    const restored=await socketAuthState('one');
    expect((await restored.state.keys.get('session',['cached'])).cached).toEqual(Buffer.from('saved-session'));
  });
});
