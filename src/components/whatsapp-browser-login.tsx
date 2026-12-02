'use client';
import Link from 'next/link';
import { ArrowRight, CheckCircle2, ExternalLink, LogOut, Smartphone } from 'lucide-react';
import { Button } from './ui';
export function WhatsAppBrowserLogin({account,busy,disconnecting=false,workerRunning=true,onConnect,onDisconnect}:{account?:{status:string;phone:string|null;lastError:string|null}|null;busy:boolean;disconnecting?:boolean;workerRunning?:boolean;onConnect:()=>Promise<void>;onDisconnect:()=>Promise<void>}){
  const connected=account?.status==='CONNECTED';const opening=workerRunning&&(busy||account?.status==='CONNECTING');
  const loggingOut=disconnecting||account?.status==='DISCONNECTING';
  return <>
    {connected?<><div className="simple-success-icon"><CheckCircle2 size={36}/></div><h2>WhatsApp connected</h2><p>{account.phone}</p><p>WhatsApp Web is running in the background. You can now choose recipients for your sheets.</p><Link className="btn primary" href="/sheets">Choose sheet recipients<ArrowRight size={16}/></Link><Button busy={busy} disabled={loggingOut} onClick={onConnect}>Open WhatsApp Web<ExternalLink size={16}/></Button></>:<>
      <div className="simple-card-icon whatsapp"><Smartphone size={30}/></div><h2>Link WhatsApp Web</h2><p>Sign in on the original WhatsApp website in a browser window on this computer.</p>
      <div className="simple-original-login"><strong>web.whatsapp.com</strong><p role={loggingOut?'status':undefined}>{loggingOut?workerRunning?'Logging out of WhatsApp. You can connect again when this finishes.':'Logout is queued. Waiting for the WhatsApp connection service to restart.':opening?'Opening WhatsApp Web…':account?.status==='WAITING_LOGIN'?'WhatsApp Web is open. Scan the QR code shown in that window.':'Click below to open WhatsApp Web, then scan its QR code with your phone.'}</p><small>You can also choose “Log in with phone number” on WhatsApp Web.</small></div>
      {account?.lastError&&<div className="alert error" role="alert">{account.lastError}</div>}
      <Button variant="primary" busy={busy||opening} disabled={loggingOut} onClick={onConnect}>Open WhatsApp Web<ExternalLink size={16}/></Button><p className="simple-fine-print">{!loggingOut&&(opening||account?.status==='WAITING_LOGIN')?'Taking too long? Log out of WhatsApp, then connect again.':'After login, the window minimizes and keeps sending in the background. Keep it open.'}</p>
    </>}
    <Button variant="ghost" busy={loggingOut} onClick={onDisconnect}><LogOut size={16}/>{loggingOut?'Logging out of WhatsApp…':'Log out of WhatsApp'}</Button>
  </>;
}
