import { rm } from 'node:fs/promises';
import path from 'node:path';
import { db } from './db';
import { EncryptedAuthStore } from './whatsapp-archives';
import { flushSocketAuthWrites } from './whatsapp-socket-auth';

function childPath(directory:string,name:string){
  const root=path.resolve(directory),target=path.resolve(root,name),relative=path.relative(root,target);
  if(!relative||relative==='..'||relative.startsWith(`..${path.sep}`)||path.isAbsolute(relative))throw new Error('Invalid WhatsApp login storage path');
  return target;
}

export function whatsappLoginPaths(senderId:string){
  if(!/^[\w-]+$/.test(senderId))throw new Error('Invalid WhatsApp account');
  const session=`RemoteAuth-${senderId}`;
  const sessionDirectory=process.env.WHATSAPP_SESSION_DIR||'data/sessions';
  return {
    nativeProfile:childPath(process.env.WHATSAPP_PROFILE_DIR||'data/whatsapp-web',senderId),
    remoteProfile:childPath(sessionDirectory,session),
    remoteTemporary:childPath(sessionDirectory,`wwebjs_temp_session_${senderId}`),
    remoteZip:childPath(sessionDirectory,`${session}.zip`),
    encryptedArchive:childPath(process.env.WHATSAPP_REMOTE_AUTH_DIR||'data/auth-archives',`${session}.enc`),
  };
}

// Call only after the provider has stopped its browser/socket and fenced late
// auth/cache writes. Status changes after this completes, so failed cleanup is
// retried by the durable logout job instead of reusing a partly cleared login.
export async function clearWhatsAppLoginData(senderId:string){
  const paths=whatsappLoginPaths(senderId);
  await flushSocketAuthWrites(senderId);
  await db.setting.deleteMany({where:{OR:[{key:{startsWith:`whatsapp-socket-auth:${senderId}:`}},{key:`whatsapp-contacts:${senderId}`},{key:`whatsapp-contacts-control:${senderId}`}]}});
  await new EncryptedAuthStore().delete({session:`RemoteAuth-${senderId}`});
  // Every absolute target was verified to be strictly within its configured
  // storage directory before any recursive removal is attempted.
  await Promise.all(Object.values(paths).map(target=>rm(target,{recursive:true,force:true,maxRetries:3,retryDelay:100})));
  await db.sender.updateMany({where:{id:senderId},data:{phone:null,lastConnectedAt:null,qrCode:null,lastError:null}});
  await db.sender.updateMany({where:{id:senderId,provider:'WEB'},data:{encryptedCredentials:null}});
}
