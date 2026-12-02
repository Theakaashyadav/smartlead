'use client';
import Link from 'next/link';
import { ArrowRight, CheckCircle2, LogOut, Smartphone } from 'lucide-react';
import { Button } from './ui';
export function WhatsAppBackgroundLogin({account,busy,disconnecting=false,workerRunning=true,loginMode='background',onConnect,onDisconnect}:{account?:{status:string;phone:string|null;qrCode:string|null;lastError:string|null}|null;busy:boolean;disconnecting?:boolean;workerRunning?:boolean;loginMode?:'background'|'qr';onConnect:()=>Promise<void>;onDisconnect:()=>Promise<void>}){
  const connected=account?.status==='CONNECTED';const opening=workerRunning&&(busy||account?.status==='CONNECTING'||account?.status==='WAITING_LOGIN');
  const loggingOut=disconnecting||account?.status==='DISCONNECTING';
  const pairing=workerRunning&&loginMode==='qr'&&account?.status==='WAITING_LOGIN';
  const qrCode=workerRunning&&!loggingOut&&!pairing?account?.qrCode:null;
  const logout=<Button variant="ghost" busy={loggingOut} onClick={onDisconnect}><LogOut size={16}/>{loggingOut?'Logging out of WhatsApp…':'Log out of WhatsApp'}</Button>;
  return connected?<><div className="simple-success-icon"><CheckCircle2 size={36}/></div><h2>WhatsApp connected</h2><p>{account.phone}</p><p>Sending runs in the background. You can close this page and all visible browser windows.</p><Link className="btn primary" href="/sheets">Choose sheet recipients<ArrowRight size={16}/></Link>{logout}</>:<>
    <div className="simple-card-icon whatsapp"><Smartphone size={30}/></div><h2>Link WhatsApp Web</h2><p>Connect your account once. No separate browser window is needed.</p>
    {qrCode?<div className="simple-qr"><img src={qrCode} alt="Scan this QR code with WhatsApp to connect your account" width={264} height={264}/><p>On your phone, open WhatsApp → Linked devices → Link a device.</p></div>:<div className="simple-qr-placeholder"><Smartphone size={46}/><p role={loggingOut||pairing?'status':undefined}>{loggingOut?workerRunning?'Logging out of WhatsApp. You can connect again when this finishes.':'Logout is queued. Waiting for the WhatsApp connection service to restart.':!workerRunning?'WhatsApp connection service is offline.':pairing?'QR scanned. Finishing WhatsApp login…':busy?'Requesting a fresh WhatsApp QR code…':opening?'Connecting to WhatsApp…':'Click below to connect WhatsApp.'}</p></div>}
    {account?.lastError&&<div className="alert error" role="alert">{account.lastError}</div>}
    <Button variant="primary" busy={busy||opening} disabled={!!qrCode||loggingOut} onClick={onConnect}>{pairing?'Finishing login':qrCode?'Waiting for scan':account?.status==='ERROR'?'Try again':'Connect WhatsApp'}</Button>{logout}<p className="simple-fine-print">{pairing&&!loggingOut?'Keep WhatsApp open on your phone while login finishes.':!loggingOut&&(opening||qrCode)?'Taking too long? Log out of WhatsApp, then connect again.':'After linking, sending continues when you close the dashboard.'}</p>
  </>;
}
