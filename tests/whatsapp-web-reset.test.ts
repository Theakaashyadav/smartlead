import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearTestModels } from './database-fixture';
const mocks=vi.hoisted(()=>({instances:[] as any[]}));
vi.mock('whatsapp-web.js',async()=>{
  const {EventEmitter}=await import('node:events');
  class RemoteAuth {
    constructor(readonly options:any){}
    async beforeBrowserInitialized(){}
    async afterAuthReady(){}
    async destroy(){}
    async storeRemoteSession(){}
    async logout(){await this.disconnect();}
    async disconnect(){const options={session:`RemoteAuth-${this.options.clientId}`};if(await this.options.store.sessionExists(options))await this.options.store.delete(options);}
  }
  class Client extends EventEmitter {
    info={wid:{user:'919876543210'}};
    pupPage={evaluate:vi.fn(async()=>[])};
    constructor(readonly options:any){super();mocks.instances.push(this);}
    initialize=vi.fn(async()=>{});
    destroy=vi.fn(async()=>{});
    logout=vi.fn(async()=>{});
    async getState(){return 'CONNECTED';}
    getContacts=vi.fn(async()=>[] as any[]);
  }
  return {Client,RemoteAuth,default:{Client,RemoteAuth}};
});
import { db } from '@/lib/db';
import { WebWhatsAppProvider } from '@/lib/whatsapp';
import { EncryptedAuthStore } from '@/lib/whatsapp-archives';

const providers:WebWhatsAppProvider[]=[];
beforeEach(async()=>{
  vi.stubEnv('WHATSAPP_LOGIN_MODE','qr');mocks.instances.length=0;
  await clearTestModels(['FeedbackToken','Feedback','Followup','Message','Assignment','Lead','RuleRecipient','DistributionRule','SheetAccess','SyncLog','Sheet','Employee','Sender','Job','Setting']);
  await db.organization.upsert({where:{id:'legacy'},create:{id:'legacy',name:'Web reset tests'},update:{}});
});
afterEach(async()=>{for(const provider of providers.splice(0))await provider.disconnect();vi.restoreAllMocks();vi.unstubAllEnvs();});
afterAll(()=>db.$disconnect());
async function fixture(){
  const sender=await db.sender.create({data:{organizationId:'legacy',name:'Browser WhatsApp',provider:'WEB',phone:'+919876543210',lastConnectedAt:new Date()}});
  const provider=new WebWhatsAppProvider(sender);providers.push(provider);await provider.connect();
  return {sender,provider,client:mocks.instances.at(-1)};
}
describe('browser WhatsApp login reset',()=>{
  it('clears login data without waiting for the remote unlink and ignores the retired client',async()=>{
    const save=vi.spyOn(EncryptedAuthStore.prototype,'save').mockResolvedValue(undefined);
    const f=await fixture();let finish!:()=>void;
    f.client.pupPage.evaluate.mockImplementation(()=>new Promise<void>(resolve=>{finish=resolve;}));
    await db.setting.create({data:{key:`whatsapp-contacts:${f.sender.id}`,value:{contacts:[{phone:'+919876543211',name:'Old contact'}]}}});
    await db.setting.create({data:{key:`whatsapp-socket-auth:${f.sender.id}:creds`,value:{encrypted:'retired-auth'}}});
    try{
      await f.provider.disconnect();
      expect(f.client.logout).not.toHaveBeenCalled();
      expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'DISCONNECTED',phone:null,lastConnectedAt:null,qrCode:null,lastError:null});
      expect(await db.setting.count({where:{OR:[{key:`whatsapp-contacts:${f.sender.id}`},{key:{startsWith:`whatsapp-socket-auth:${f.sender.id}:`}}]}})).toBe(0);
      await f.client.options.authStrategy.options.store.save({session:`RemoteAuth-${f.sender.id}`});expect(save).not.toHaveBeenCalled();
      f.client.emit('qr','old-qr');f.client.emit('ready');
      await f.provider.connect();const fresh=mocks.instances.at(-1);expect(fresh).not.toBe(f.client);
      fresh.emit('qr','fresh-qr');
      await vi.waitFor(async()=>expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'WAITING_QR',phone:null,qrCode:expect.stringMatching(/^data:image\/png;base64,/)}));
    }finally{finish();}
  });
  it('does not recreate cached contacts after a retired network refresh completes',async()=>{
    const f=await fixture();let finish!:(contacts:any[])=>void;
    f.client.getContacts.mockImplementation(()=>new Promise<any[]>(resolve=>{finish=resolve;}));
    const refreshing=f.provider.refreshContacts();await vi.waitFor(()=>expect(f.client.getContacts).toHaveBeenCalled());
    try{await f.provider.disconnect();}
    finally{finish([{id:{_serialized:'919876543211@c.us'},number:'919876543211',name:'Retired contact'}]);await refreshing;}
    expect(await db.setting.findUnique({where:{key:`whatsapp-contacts:${f.sender.id}`}})).toBeNull();
  });
  it('ignores a retired SDK frame logout instead of deleting the next login',async()=>{
    const remove=vi.spyOn(EncryptedAuthStore.prototype,'delete').mockResolvedValue(undefined);
    const f=await fixture();await f.provider.disconnect();remove.mockClear();
    await f.provider.connect();
    await f.client.options.authStrategy.logout();await f.client.options.authStrategy.disconnect();
    expect(remove).not.toHaveBeenCalled();
    expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'CONNECTING'});
  });
  it('does not initialize a logged-out account from a stale worker command',async()=>{
    const f=await fixture();await f.provider.disconnect();
    await f.provider.connect({requireActive:true});
    expect(mocks.instances.at(-1).initialize).not.toHaveBeenCalled();
    expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'DISCONNECTED',phone:null,qrCode:null});
  });
  it('drains an SDK logout already in flight before allowing a new login',async()=>{
    let release!:(exists:boolean)=>void,checking=false;
    vi.spyOn(EncryptedAuthStore.prototype,'sessionExists').mockImplementation(()=>{checking=true;return new Promise<boolean>(resolve=>{release=resolve;});});
    const f=await fixture(),oldLogout=f.client.options.authStrategy.logout();
    await vi.waitFor(()=>expect(checking).toBe(true));
    let reset=false;const cleanup=f.provider.disconnect().then(()=>{reset=true;});
    try{await Promise.resolve();expect(reset).toBe(false);}finally{release(true);await oldLogout;await cleanup;}
    await f.provider.connect();expect(mocks.instances.at(-1)).not.toBe(f.client);
    expect(await db.sender.findUniqueOrThrow({where:{id:f.sender.id}})).toMatchObject({status:'CONNECTING'});
  });
});
