import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { db } from '@/lib/db';
import { clearWhatsAppLoginData, whatsappLoginPaths } from '@/lib/whatsapp-login-data';
import { clearTestModels } from './database-fixture';

let directory:string;
beforeEach(async()=>{
  await clearTestModels(['AuthSession','User','Lead','Sheet','Sender','Setting']);
  for(const id of ['login-reset-one','login-reset-two'])await db.organization.upsert({where:{id},create:{id,name:id},update:{}});
  directory=await mkdtemp(path.resolve('data','whatsapp-login-reset-'));
  vi.stubEnv('WHATSAPP_PROFILE_DIR',path.join(directory,'profiles'));
  vi.stubEnv('WHATSAPP_SESSION_DIR',path.join(directory,'sessions'));
  vi.stubEnv('WHATSAPP_REMOTE_AUTH_DIR',path.join(directory,'archives'));
});
afterEach(async()=>{
  vi.unstubAllEnvs();
  const root=path.resolve('data'),target=path.resolve(directory),relative=path.relative(root,target);
  if(!relative.startsWith('whatsapp-login-reset-')||relative.includes(path.sep))throw new Error('Invalid test cleanup path');
  await rm(target,{recursive:true,force:true});
});
afterAll(()=>db.$disconnect());

async function savedLogin(id:string,organizationId:string){
  await db.sender.create({data:{id,organizationId,name:'Saved WhatsApp',provider:'WEB',status:'CONNECTED',phone:'+919876543210',qrCode:'old-qr',lastError:'old-error',lastConnectedAt:new Date(),encryptedCredentials:'old-web-secret'}});
  for(const key of [`whatsapp-socket-auth:${id}:creds`,`whatsapp-socket-auth:${id}:session:key`,`whatsapp-contacts:${id}`,`whatsapp-contacts-control:${id}`])await db.setting.create({data:{key,value:{private:'saved-login'}}});
  const paths=whatsappLoginPaths(id);
  for(const [kind,target] of Object.entries(paths)){
    if(['nativeProfile','remoteProfile','remoteTemporary'].includes(kind)){await mkdir(target,{recursive:true});await writeFile(path.join(target,'private-login'),'saved-login');}
    else{await mkdir(path.dirname(target),{recursive:true});await writeFile(target,'saved-login');}
  }
  return paths;
}

describe('explicit WhatsApp login data removal',()=>{
  it('clears only the selected account and preserves organisation, sheet, lead and app login data',async()=>{
    const own=await savedLogin('reset-one','login-reset-one'),other=await savedLogin('reset-two','login-reset-two');
    await db.setting.create({data:{key:'organisation-preferences',value:{retained:true}}});
    const user=await db.user.create({data:{organizationId:'login-reset-one',name:'Admin',passwordHash:'app-login-hash'}});
    await db.authSession.create({data:{id:'retained-login',userId:user.id,expiresAt:new Date(Date.now()+60000)}});
    const sheet=await db.sheet.create({data:{organizationId:'login-reset-one',name:'Retained sheet',project:'Project',spreadsheetId:'retained-sheet',columnMapping:{}}});
    const lead=await db.lead.create({data:{sheetId:sheet.id,stableSourceId:'retained-lead',sourceRow:2,sourceFingerprint:'retained-fingerprint',customerName:'Customer',mobile:'+919800000000',project:'Project',sourceData:{}}});
    await clearWhatsAppLoginData('reset-one');
    for(const target of Object.values(own))await expect(readFile(target)).rejects.toMatchObject({code:'ENOENT'});
    for(const [kind,target] of Object.entries(other))expect(await readFile(['nativeProfile','remoteProfile','remoteTemporary'].includes(kind)?path.join(target,'private-login'):target,'utf8')).toBe('saved-login');
    expect(await db.setting.count({where:{OR:[{key:{startsWith:'whatsapp-socket-auth:reset-one:'}},{key:'whatsapp-contacts:reset-one'}]}})).toBe(0);
    expect(await db.setting.count({where:{OR:[{key:{startsWith:'whatsapp-socket-auth:reset-two:'}},{key:'whatsapp-contacts:reset-two'}]}})).toBe(3);
    expect(await db.setting.findUnique({where:{key:'whatsapp-contacts-control:reset-one'}})).toBeNull();
    expect(await db.setting.findUnique({where:{key:'whatsapp-contacts-control:reset-two'}})).not.toBeNull();
    expect(await db.sender.findUniqueOrThrow({where:{id:'reset-one'}})).toMatchObject({organizationId:'login-reset-one',status:'CONNECTED',phone:null,lastConnectedAt:null,qrCode:null,lastError:null,encryptedCredentials:null});
    expect(await db.sender.findUniqueOrThrow({where:{id:'reset-two'}})).toMatchObject({phone:'+919876543210',encryptedCredentials:'old-web-secret'});
    expect(await db.authSession.findUnique({where:{id:'retained-login'}})).not.toBeNull();
    expect(await db.user.findUniqueOrThrow({where:{id:user.id}})).toMatchObject({passwordHash:'app-login-hash'});
    expect(await db.sheet.findUnique({where:{id:sheet.id}})).not.toBeNull();expect(await db.lead.findUnique({where:{id:lead.id}})).not.toBeNull();
    expect(await db.setting.findUnique({where:{key:'organisation-preferences'}})).not.toBeNull();
  });
  it('rejects account path traversal before deleting any login data',async()=>{
    const own=await savedLogin('reset-safe','login-reset-one');
    for(const id of ['..','../reset-safe','reset-safe/..',directory])await expect(clearWhatsAppLoginData(id)).rejects.toThrow('Invalid WhatsApp account');
    expect(await readFile(path.join(own.nativeProfile,'private-login'),'utf8')).toBe('saved-login');
    expect(await db.setting.count({where:{key:{startsWith:'whatsapp-socket-auth:reset-safe:'}}})).toBe(2);
  });
});
