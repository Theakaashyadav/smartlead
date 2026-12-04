'use client';

import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { MessageCircle, Plus } from 'lucide-react';
import { api, Button, Field, Modal } from './ui';
import { WhatsAppBackgroundLogin } from './whatsapp-background-login';
import { WhatsAppBrowserLogin } from './whatsapp-browser-login';
import { useWhatsAppConnection, whatsappAccountLabel, type WhatsAppConnection } from './use-whatsapp-connection';

type Props={initial:WhatsAppConnection;onChange:(value:WhatsAppConnection)=>void;onError:Dispatch<SetStateAction<string>>};

export function WhatsAppAccounts({initial,onChange,onError}:Props){
  const accounts=initial.accounts??(initial.account?[initial.account]:[]);
  const [selectedId,setSelectedId]=useState(initial.account?.id||accounts[0]?.id||'');
  const [adding,setAdding]=useState(false);
  const selected=accounts.find(account=>account.id===selectedId)||accounts[0]||null;
  return <>
    <div className="simple-accounts-heading">
      <p>Link multiple accounts, then choose which one sends leads for each sheet.</p>
      <Button onClick={()=>setAdding(true)}><Plus size={16}/>Add WhatsApp account</Button>
    </div>
    {accounts.length>0&&<div className="simple-account-list" aria-label="Your WhatsApp accounts">
      {accounts.map(account=><button key={account.id} type="button" className="simple-account-card" aria-pressed={selected?.id===account.id} onClick={()=>setSelectedId(account.id)}>
        <MessageCircle size={21}/>
        <span><strong>{account.name||'My WhatsApp'}</strong><small>{account.phone||'Not linked yet'}</small></span>
        <span className={`simple-account-status ${account.status==='CONNECTED'?'connected':''}`}>{account.status.replaceAll('_',' ').toLowerCase()}</span>
      </button>)}
    </div>}
    <AccountLogin key={selected?.id||'first-account'} initial={{...initial,account:selected}} accountId={initial.accounts?selected?.id:undefined} onChange={onChange} onError={onError}/>
    {adding&&<AddAccount onClose={()=>setAdding(false)} onCreated={value=>{setSelectedId(value.account?.id||'');setAdding(false);onChange(value);}}/>}
  </>;
}

function AccountLogin({initial,accountId,onChange,onError}:Props&{accountId?:string}){
  const whatsapp=useWhatsAppConnection(initial,onError,accountId);
  const state=whatsapp.connection||initial;
  useEffect(()=>{if(whatsapp.connection)onChange(whatsapp.connection);},[whatsapp.connection,onChange]);
  return <section className="simple-whatsapp-panel" aria-label={state.account?`Connection for ${whatsappAccountLabel(state.account)}`:'Connect your first WhatsApp account'}>
    {state.account&&<p className="simple-account-label">{whatsappAccountLabel(state.account)}</p>}
    {state.whatsappLoginMode==='background'||state.whatsappLoginMode==='qr'
      ?<WhatsAppBackgroundLogin account={state.account} busy={whatsapp.busy} disconnecting={whatsapp.disconnecting} workerRunning={state.workerRunning} loginMode={state.whatsappLoginMode} onConnect={whatsapp.connect} onDisconnect={whatsapp.disconnect}/>
      :<WhatsAppBrowserLogin account={state.account} busy={whatsapp.busy} disconnecting={whatsapp.disconnecting} workerRunning={state.workerRunning} onConnect={whatsapp.connect} onDisconnect={whatsapp.disconnect}/>}
  </section>;
}

function AddAccount({onClose,onCreated}:{onClose:()=>void;onCreated:(value:WhatsAppConnection)=>void}){
  const [name,setName]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  return <Modal title="Add WhatsApp account" description="Give this account a name so you can identify it when setting up a sheet." onClose={busy?()=>{}:onClose}>
    <form className="simple-form" onSubmit={async event=>{
      event.preventDefault();setBusy(true);setError('');
      try{onCreated(await api<WhatsAppConnection>('simple/whatsapp/accounts','POST',{name:name.trim()}));}
      catch(error){setError(error instanceof Error?error.message:'Could not add this account.');}
      finally{setBusy(false);}
    }}>
      <Field label="Account name"><input required autoFocus maxLength={100} placeholder="For example, Sales or Branch office" value={name} onChange={event=>setName(event.target.value)}/></Field>
      {error&&<p role="alert" className="alert error">{error}</p>}
      <Button type="submit" variant="primary" busy={busy} disabled={!name.trim()}><Plus size={16}/>Add account</Button>
    </form>
  </Modal>;
}
