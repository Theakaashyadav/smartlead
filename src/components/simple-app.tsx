'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, FileSpreadsheet, FlaskConical, LogOut, MessageCircle, Pause, Play, Plus, RefreshCw, Search, Trash2, Users, X } from 'lucide-react';
import { api, Button, Field, Modal, Select } from './ui';
import { isWhatsAppGroup, type WhatsAppContact } from '@/lib/simple-shared';
import { WhatsAppAccounts } from './whatsapp-accounts';
import { WhatsAppFollowups } from './whatsapp-followups';
import { BulkMessaging } from './bulk-messaging';
import { PhoneLoginSettings } from './phone-login-settings';
import { ConnectSheet } from './connect-sheet';
import { ConnectionArt } from './connection-art';
import { TestLeadFlow } from './test-lead-flow';
import { FeedbackLinkToggle } from './feedback-link-toggle';
import { WhatsAppDestinationPicker } from './whatsapp-destination-picker';
import { WhatsAppContactFilters, whatsAppContactOptions, type WhatsAppContactFilter } from './whatsapp-contact-options';
import { whatsappAccountLabel, type WhatsAppAccount, type WhatsAppConnection } from './use-whatsapp-connection';

type SheetSummary={id:string;name:string;project?:string;sendFeedbackLink?:boolean;worksheetName:string;senderId?:string|null;sender?:WhatsAppAccount|null;googleAuthorized?:boolean;appsScriptConnected?:boolean;lastSyncAt:string|null;lastSyncError:string|null;pollInterval?:number;leadCount:number;enabled:boolean;recipientChangePending?:boolean;recipientChangeEnabled?:boolean;recipientChangeError?:string|null;executiveNotificationPhone?:string|null;notificationPhone?:string|null;recipients:Array<WhatsAppContact&{leadCount?:number}>;delivery?:{submitted:number;queued:number;failed:number;error:string|null};sentNotificationError?:string|null;writeback?:{pending:number;failed:number;error:string|null}};
type Account=WhatsAppAccount;
type State={user:{name:string;email:string|null;phone?:string|null;pinEnabled?:boolean;twoFactor?:boolean};organization:{id:string;name:string};account:Account|null;accounts?:Account[];sheets:SheetSummary[];workerRunning:boolean;workerMessage?:string|null;whatsappLoginMode?:'background'|'browser'|'qr';feedbackError?:string|null;publicSheetWritebackAvailable?:boolean};
const message=(e:unknown)=>e instanceof Error?e.message:'Please try again.';
const requestedSendingEnabled=(sheet:SheetSummary)=>sheet.recipientChangePending?sheet.recipientChangeEnabled??sheet.enabled:sheet.enabled;

export function SimpleApp(){
  const pathname=usePathname();const router=useRouter();
  const [workspace,setState]=useState<State|null>(null);const [error,setError]=useState('');const [busy,setBusy]=useState(false);
  const state=workspace;
  const updateWhatsApp=useCallback((value:WhatsAppConnection)=>setState(current=>current?{...current,...value,accounts:value.accounts??current.accounts}:current),[]);
  const [connectOpen,setConnectOpen]=useState(false);const [recipientSheet,setRecipientSheet]=useState<string|null>(null);
  const [scriptSheet,setScriptSheet]=useState<SheetSummary|null>(null);const [connectionNotice,setConnectionNotice]=useState('');
  const [loginSettings,setLoginSettings]=useState(false);
  const [testFlowOpen,setTestFlowOpen]=useState(false);
  const [deletingSheet,setDeletingSheet]=useState<SheetSummary|null>(null);
  const [projectSheet,setProjectSheet]=useState<SheetSummary|null>(null);
  const closeProject=useCallback(()=>setProjectSheet(null),[]);
  const closeDelete=useCallback(()=>setDeletingSheet(null),[]);
  const closeConnect=useCallback(()=>{setConnectOpen(false);setScriptSheet(null);},[]);const closeRecipients=useCallback(()=>setRecipientSheet(null),[]);
  const reload=useCallback(async()=>{const result=await api<State>('simple/state');setState(result);return result;},[]);
  useEffect(()=>{let active=true;let timer:ReturnType<typeof setTimeout>|undefined;const request=new AbortController();const refresh=async()=>{try{const result=await api<State>('simple/state','GET',undefined,request.signal);if(active)setState(result);}catch(e){if(active)setError(message(e));}if(active&&pathname!=='/whatsapp')timer=setTimeout(refresh,5000);};void refresh();return()=>{active=false;request.abort();clearTimeout(timer);};},[pathname]);
  async function action(path:string,method='POST',body?:unknown){setBusy(true);setError('');try{const result=await api<{writeback?:{error?:string|null}}>(`simple/${path}`,method,body);await reload();if(result.writeback?.error)setError(result.writeback.error);}catch(e){setError(message(e));}finally{setBusy(false);}}
  function connectScript(sheet:SheetSummary){setScriptSheet(sheet);setConnectOpen(true);}
  function updateFeedbackLink(id:string,sendFeedbackLink:boolean){setState(current=>current?{...current,sheets:current.sheets.map(sheet=>sheet.id===id?{...sheet,sendFeedbackLink}:sheet)}:current);}
  const account=state?.account;
  const accounts=state?.accounts??(account?[account]:[]);
  const connectedCount=accounts.filter(account=>account.status==='CONNECTED').length;
  const connected=connectedCount>0;
  const currentSheet=state?.sheets.find(s=>s.id===recipientSheet);
  const section=pathname==='/sheets'?'sheets':pathname==='/whatsapp'?'whatsapp':pathname==='/whatsapp-followups'?'whatsapp-followups':pathname==='/bulk-messaging'?'bulk-messaging':'dashboard';
  return <div className="simple-app">
    <header className="simple-header"><Link className="simple-brand" href="/dashboard"><span><ArrowRight size={21}/></span>SmartLead</Link><nav aria-label="Main navigation"><Link href="/dashboard" aria-current={section==='dashboard'?'page':undefined}>Dashboard</Link><Link href="/sheets" aria-current={section==='sheets'?'page':undefined}>Sheets</Link><Link href="/whatsapp" aria-current={section==='whatsapp'?'page':undefined}>WhatsApp</Link><Link href="/whatsapp-followups" aria-current={section==='whatsapp-followups'?'page':undefined}>Follow-ups</Link><Link href="/bulk-messaging" aria-current={section==='bulk-messaging'?'page':undefined}>Bulk messaging</Link></nav><Button variant="ghost" aria-label="Sign out" onClick={async()=>{await api('auth/logout','POST');window.location.assign('/login');}}><LogOut size={17}/><span>Sign out</span></Button></header>
    <main className="simple-main">
      {state&&<div className="simple-organization" aria-label="Current organisation"><strong>{state.organization.name}</strong><span>{state.user.name} · {state.user.phone?.replace(/^\+91(?=\d{10}$)/,'')||state.user.email}</span><Button onClick={()=>setTestFlowOpen(true)}><FlaskConical size={15}/>Test lead flow</Button><Button variant="ghost" onClick={()=>setLoginSettings(true)}>Login & PIN</Button></div>}
      {state&&loginSettings&&<PhoneLoginSettings user={state.user} onClose={()=>setLoginSettings(false)} onSaved={reload}/>}
      {error&&<div role="alert" className="alert error">{error}<button onClick={()=>setError('')} aria-label="Dismiss error"><X size={16}/></button></div>}
      {connectionNotice&&<p role="status" className="alert info">{connectionNotice}</p>}
      {!state?<p className="simple-loading">Loading your workspace…</p>:<>
        {section==='dashboard'&&<><div className="simple-intro"><span className="simple-kicker">SHEETS → WHATSAPP</span><h1>Your leads. Sent automatically.</h1><p>Connect your sheets, link WhatsApp, and choose who receives each lead.</p><ConnectionArt/></div><div className="simple-cards">
          <Link href="/sheets" className="simple-connect-card"><div className="simple-card-icon sheets"><FileSpreadsheet size={30}/></div><h2>Connect Sheets</h2><p>Add one or more Google Sheets.<br/>Choose recipients for each sheet.</p><div className="simple-card-bottom"><span>{state.sheets.length?`${state.sheets.length} sheet${state.sheets.length===1?'':'s'} connected`:'No sheets connected'}</span><ArrowRight size={22}/></div></Link>
          <Link href="/whatsapp" className="simple-connect-card"><div className="simple-card-icon whatsapp"><MessageCircle size={30}/></div><h2>Connect WhatsApp</h2><p>Link one or more WhatsApp accounts.<br/>Choose the sending account for each sheet.</p><div className="simple-card-bottom"><span className={connected?'simple-connected':''}>{connected?`${connectedCount} account${connectedCount===1?'':'s'} connected`:'Link your WhatsApp accounts'}</span><ArrowRight size={22}/></div></Link>
          <Link href="/bulk-messaging" className="simple-connect-card"><div className="simple-card-icon whatsapp"><Users size={30}/></div><h2>Bulk messaging</h2><p>Paste numbers or upload a CSV.<br/>Send a message with an optional file.</p><div className="simple-card-bottom"><span>Random 1-2 minute gaps</span><ArrowRight size={22}/></div></Link>
        </div><div className="simple-how"><span>1. Connect</span><ArrowRight size={15}/><span>2. Choose contacts or groups</span><ArrowRight size={15}/><span>3. Leads go out, one by one</span></div>{state.sheets.length>0&&<section className="simple-dashboard-sheets" aria-label="Connected sheets"><div className="simple-page-heading"><h2>Your connected sheets</h2><Link className="inline-link" href="/sheets">Manage sheets<ArrowRight size={15}/></Link></div><SheetCards sheets={state.sheets} connected={connected} busy={busy} onRecipients={setRecipientSheet} onScript={connectScript} onToggle={sheet=>action(`sheets/${sheet.id}/pause`,'PUT',{enabled:!requestedSendingEnabled(sheet)})} onDelete={setDeletingSheet} onWriteback={sheet=>action(`sheets/${sheet.id}/writeback`)} onProject={setProjectSheet} onFeedbackSaved={updateFeedbackLink}/></section>}</>}
        {section==='sheets'&&<><div className="simple-page-heading"><div><Link className="simple-back" href="/dashboard"><ArrowLeft size={15}/>Dashboard</Link><h1>Your Google Sheets</h1><p>Each contact or group receives their lead count, then the order repeats.</p></div><Button variant="primary" onClick={()=>setConnectOpen(true)}><Plus size={17}/>{state.sheets.length?'Connect another sheet':'Connect sheet'}</Button></div>
          {!connected&&<Link className="simple-connect-notice" href="/whatsapp"><MessageCircle size={19}/><span>Connect WhatsApp to see your contacts and groups and start sending.</span><ArrowRight size={18}/></Link>}
          {state.feedbackError&&state.sheets.some(sheet=>sheet.sendFeedbackLink!==false)&&<p role="alert" className="alert info">{state.feedbackError} Leads with feedback links remain queued.</p>}
          {state.publicSheetWritebackAvailable===false&&state.sheets.length>0&&<p className="alert info">Feedback is saved in SmartLead. Automatic feedback updates to public Google Sheets are unavailable with this connection.</p>}
          {!state.sheets.length?<div className="simple-empty"><FileSpreadsheet size={42}/><h2>Connect your first sheet</h2><p>Paste a Google Sheets link. You can add more sheets whenever you need.</p><Button variant="primary" onClick={()=>setConnectOpen(true)}><Plus size={16}/>Connect sheet</Button></div>:<SheetCards sheets={state.sheets} connected={connected} busy={busy} onRecipients={setRecipientSheet} onScript={connectScript} onToggle={sheet=>action(`sheets/${sheet.id}/pause`,'PUT',{enabled:!requestedSendingEnabled(sheet)})} onDelete={setDeletingSheet} onWriteback={sheet=>action(`sheets/${sheet.id}/writeback`)} onProject={setProjectSheet} onFeedbackSaved={updateFeedbackLink}/>}
        </>}
        {section==='whatsapp-followups'&&<WhatsAppFollowups accounts={accounts} workerRunning={state.workerRunning} workerMessage={state.workerMessage}/>}
        {section==='bulk-messaging'&&<BulkMessaging accounts={accounts} workerRunning={state.workerRunning} workerMessage={state.workerMessage}/>}
        {section==='whatsapp'&&<><div className="simple-page-heading"><div><Link className="simple-back" href="/dashboard"><ArrowLeft size={15}/>Dashboard</Link><h1>Your WhatsApp</h1></div></div><WhatsAppAccounts initial={state} onChange={updateWhatsApp} onError={setError}/></>}
        {!state.workerRunning&&(section==='whatsapp'||state.sheets.some(s=>s.enabled)||account&&account.status!=='DISCONNECTED')&&<p role="status" className="simple-worker-note">{state.workerMessage||'WhatsApp connection service is offline. Please try again after it restarts.'}</p>}
      </>}
    </main>
    {connectOpen&&<ConnectSheet initialSheet={scriptSheet} onClose={closeConnect} onConnected={async(id,reauthorized)=>{closeConnect();await reload();if(!reauthorized)setRecipientSheet(id);else setConnectionNotice('Apps Script connected. Saved lead fields are queued for synchronization.');router.push('/sheets');}}/>}
    {deletingSheet&&<DeleteSheet sheet={deletingSheet} onClose={closeDelete} onDeleted={()=>{setState(current=>current?{...current,sheets:current.sheets.filter(sheet=>sheet.id!==deletingSheet.id)}:current);if(recipientSheet===deletingSheet.id)setRecipientSheet(null);setDeletingSheet(null);void reload().catch(e=>setError(message(e)));}}/>}
    {currentSheet&&<RecipientPicker key={currentSheet.id} sheet={currentSheet} accounts={accounts} scopedAccounts={!!state?.accounts} onClose={closeRecipients} onSaved={async()=>{setRecipientSheet(null);await reload();}}/>}
    {projectSheet&&<ProjectName sheet={projectSheet} onClose={closeProject} onSaved={async()=>{setProjectSheet(null);await reload();}}/>}
    {state&&testFlowOpen&&<TestLeadFlow organizationId={state.organization.id} accounts={state.accounts} connected={connected} workerRunning={state.workerRunning} workerMessage={state.workerMessage} onClose={()=>setTestFlowOpen(false)}/>}
  </div>;
}

function SheetCards({sheets,connected:defaultConnected,busy,onRecipients,onToggle,onDelete,onScript,onWriteback,onProject,onFeedbackSaved}:{sheets:SheetSummary[];connected:boolean;busy:boolean;onRecipients:(id:string)=>void;onToggle:(sheet:SheetSummary)=>void;onDelete:(sheet:SheetSummary)=>void;onScript:(sheet:SheetSummary)=>void;onWriteback:(sheet:SheetSummary)=>void;onProject:(sheet:SheetSummary)=>void;onFeedbackSaved:(id:string,sendFeedbackLink:boolean)=>void}){
  return <div className="simple-sheet-list">{sheets.map(savedSheet=>{
    const sheet={...savedSheet,enabled:requestedSendingEnabled(savedSheet)};
    const connected=sheet.sender?.status==='CONNECTED'||sheet.senderId===undefined&&defaultConnected;
    const enabled=requestedSendingEnabled(sheet);
    return <article className="simple-sheet" key={sheet.id}>
    <div className="simple-sheet-top"><div className="simple-card-icon sheets"><FileSpreadsheet size={24}/></div><div className="simple-sheet-title"><h2>{sheet.name}</h2><p>{sheet.worksheetName}</p></div><span className={`simple-status ${enabled&&connected&&!sheet.recipientChangePending?'on':''}`}>{enabled?(sheet.recipientChangePending?'Recipients saved':sheet.delivery?.failed?'Some sends need checking':connected?'Sending automatically':'Waiting for WhatsApp'):sheet.recipients.length?'Paused':'Choose recipients'}</span></div>
    <div className="simple-sheet-people"><Users size={17}/><span>{sheet.recipients.length?sheet.recipients.map(p=>`${p.name} (${p.leadCount||1} ${(p.leadCount||1)===1?'lead':'leads'})`).join(' → '):'No recipients selected'}</span>{sheet.recipients.length>1&&<span className="muted">→ repeat</span>}</div>
    <div className="row between" style={{flexWrap:'wrap'}}><span style={{overflowWrap:'anywhere',minWidth:0}}>Project: <strong>{sheet.project||sheet.name}</strong></span><Button disabled={busy} onClick={()=>onProject(sheet)}>Edit project</Button></div>
    <div className="simple-sheet-account"><MessageCircle size={17}/><span><small>Sending account</small><strong>{sheet.sender?whatsappAccountLabel(sheet.sender):sheet.senderId===undefined&&connected?'Connected WhatsApp account':'Choose a WhatsApp account'}</strong>{sheet.sender&&sheet.sender.status!=='CONNECTED'&&<small>Disconnected · leads wait for this account to reconnect.</small>}</span><Button disabled={busy} onClick={()=>onRecipients(sheet.id)}>{sheet.senderId?'Change account':'Choose account'}</Button></div>
    <SheetFeedbackLink sheet={sheet} onSaved={onFeedbackSaved}/>
    {sheet.recipientChangePending&&<p role="status" className="simple-share-note">{enabled?'Recipients saved. Checking the sheet for leads with an empty Sent Status. Any current delivery finishes first.':'Recipients saved. Sending is paused.'}</p>}
    {sheet.recipientChangeError&&<p role="alert" className="alert error">Recipients are saved. {sheet.recipientChangeError}</p>}
    {sheet.executiveNotificationPhone&&<p className="muted">Executive lead notifications go to {isWhatsAppGroup(sheet.executiveNotificationPhone)?'a WhatsApp group':sheet.executiveNotificationPhone}.</p>}
    {sheet.notificationPhone&&<p className="muted">Your sent notifications go to {isWhatsAppGroup(sheet.notificationPhone)?'a WhatsApp group':sheet.notificationPhone}{sheet.executiveNotificationPhone?' after the executive is notified':''}.</p>}
    {sheet.lastSyncError&&<p className="alert error">{sheet.lastSyncError}</p>}
    {sheet.delivery&&<p className="muted">{sheet.delivery.submitted} submitted to WhatsApp · {sheet.delivery.queued} queued{sheet.delivery.failed?` · ${sheet.delivery.failed} need checking`:""}</p>}
    {sheet.delivery?.error&&<p role="alert" className="alert error">{sheet.delivery.error}</p>}
    {sheet.sentNotificationError&&<p role="alert" className="alert error">Sent notification: {sheet.sentNotificationError}</p>}
    {sheet.writeback&&(sheet.writeback.pending+sheet.writeback.failed)>0&&<p role="status" className="muted">{sheet.writeback.pending>0?`${sheet.writeback.pending} lead${sheet.writeback.pending===1?'':'s'} updating Google Sheet.`:''} {sheet.writeback.failed>0?`${sheet.writeback.failed} sheet update${sheet.writeback.failed===1?'':'s'} failed.`:''}</p>}
    {sheet.writeback?.error&&<p role="alert" className="alert error">{sheet.writeback.error}</p>}
    {sheet.writeback&&(sheet.writeback.pending+sheet.writeback.failed)>0&&<Button busy={busy} onClick={()=>onWriteback(sheet)}><RefreshCw size={15}/>Update sheet now</Button>}
    <div className="row"><Button disabled={busy} onClick={()=>onScript(sheet)}>{sheet.appsScriptConnected?'Reconnect Apps Script':'Connect Apps Script'}</Button><span className="muted">{sheet.appsScriptConnected?'Apps Script connected':'Connect Apps Script to save lead updates to this sheet.'}</span></div>
    <div className="simple-sheet-bottom"><span className="muted">{sheet.leadCount} lead{sheet.leadCount===1?'':'s'} imported{sheet.enabled?` · Checks for new leads every ${sheet.pollInterval||5} seconds`:''}</span><div className="row"><Button onClick={()=>onRecipients(sheet.id)}><Users size={15}/>{sheet.recipients.length?'Edit recipients':'Choose recipients'}</Button>{sheet.recipients.length>0&&<Button busy={busy} onClick={()=>onToggle(sheet)}>{sheet.enabled?<Pause size={15}/>:<Play size={15}/>} {sheet.enabled?'Pause':'Resume'}</Button>}<Button variant="danger" disabled={busy} aria-label={`Delete ${sheet.name}`} onClick={()=>onDelete(sheet)}><Trash2 size={15}/>Delete sheet</Button></div></div>
  </article>;})}</div>;
}

function SheetFeedbackLink({sheet,onSaved}:{sheet:SheetSummary;onSaved:(id:string,sendFeedbackLink:boolean)=>void}){
  const [busy,setBusy]=useState(false);const [error,setError]=useState('');
  async function update(sendFeedbackLink:boolean){
    if(busy)return;setBusy(true);setError('');
    try{const result=await api<{sendFeedbackLink:boolean}>(`simple/sheets/${sheet.id}/feedback-link`,'PUT',{sendFeedbackLink});onSaved(sheet.id,result.sendFeedbackLink);}
    catch(error){setError(message(error));}finally{setBusy(false);}
  }
  return <div className="simple-sheet-feedback"><FeedbackLinkToggle enabled={sheet.sendFeedbackLink!==false} onChange={update} disabled={busy} label={`Send feedback link for ${sheet.name}`} description="Change anytime. Applies to new and queued messages."/>{error&&<p role="alert" className="alert error">{error}</p>}</div>;
}

function ProjectName({sheet,onClose,onSaved}:{sheet:SheetSummary;onClose:()=>void;onSaved:()=>Promise<void>}){
  const [project,setProject]=useState(sheet.project||sheet.name);const [sendFeedbackLink,setSendFeedbackLink]=useState(sheet.sendFeedbackLink!==false);const [busy,setBusy]=useState(false);const [error,setError]=useState('');
  return <Modal title="Project name" description={sheet.name} onClose={busy?()=>{}:onClose}><form className="simple-form" onSubmit={async event=>{event.preventDefault();setBusy(true);setError('');try{await api(`simple/sheets/${sheet.id}/project`,'PUT',{project:project.trim(),sendFeedbackLink});await onSaved();}catch(error){setError(message(error));}finally{setBusy(false);}}}>
    <Field label="Project name"><input required maxLength={120} value={project} onChange={event=>setProject(event.target.value)} autoFocus/></Field>
    <FeedbackLinkToggle enabled={sendFeedbackLink} onChange={setSendFeedbackLink} disabled={busy}/>
    <p className="simple-share-note">New and queued WhatsApp messages use this project name. Your sheet values stay as entered.</p>
    {error&&<p role="alert" className="alert error">{error}</p>}
    <Button type="submit" variant="primary" busy={busy}>Save project name</Button>
  </form></Modal>;
}

function DeleteSheet({sheet,onClose,onDeleted}:{sheet:SheetSummary;onClose:()=>void;onDeleted:()=>void}){
  const [busy,setBusy]=useState(false);const [error,setError]=useState('');
  const close=useCallback(()=>{if(!busy)onClose();},[busy,onClose]);
  async function remove(){
    setBusy(true);setError('');
    try{await api(`simple/sheets/${sheet.id}`,'DELETE');onDeleted();}
    catch(e){setError(message(e));setBusy(false);}
  }
  return <Modal title="Delete sheet?" description={`${sheet.name} · ${sheet.worksheetName}`} onClose={close}>
    <div className="simple-delete-sheet">
      <p>This immediately removes this connection, its imported leads, messages, and feedback from SmartLead. Queued work is cancelled without pausing the sheet first.</p>
      <p>Your original Google Sheet stays unchanged.</p>
      {error&&<p role="alert" className="alert error">{error}</p>}
      <div className="row"><Button disabled={busy} onClick={close}>Cancel</Button><Button variant="danger" busy={busy} onClick={remove}><Trash2 size={16}/>Delete sheet</Button></div>
    </div>
  </Modal>;
}

function RecipientPicker({sheet,accounts,scopedAccounts,onClose,onSaved}:{sheet:SheetSummary;accounts:Account[];scopedAccounts:boolean;onClose:()=>void;onSaved:()=>Promise<void>}){
  const [senderId,setSenderId]=useState(sheet.senderId||(accounts.length===1?accounts[0].id:''));
  const connected=accounts.find(account=>account.id===senderId)?.status==='CONNECTED';
  const contactsPath=`simple/contacts${scopedAccounts&&senderId?`?accountId=${encodeURIComponent(senderId)}`:''}`;
  const accountInput=scopedAccounts&&senderId?{accountId:senderId}:undefined;
  const currentSender=useRef(senderId);currentSender.current=senderId;
  const [contacts,setContacts]=useState<WhatsAppContact[]>([]);
  const [selected,setSelected]=useState<Array<WhatsAppContact&{leadCount:number|''}>>(()=>sheet.recipients.map(p=>({...p,leadCount:p.leadCount||1})));
  const [executiveNotificationPhone,setExecutiveNotificationPhone]=useState(sheet.executiveNotificationPhone||'');
  const [notificationPhone,setNotificationPhone]=useState(sheet.notificationPhone||'');
  const [step,setStep]=useState<'recipients'|'executive'|'notifications'>('recipients');
  const [search,setSearch]=useState('');const [phone,setPhone]=useState('');const [name,setName]=useState('');const [busy,setBusy]=useState(false);const [loading,setLoading]=useState(true);const [error,setError]=useState('');const [contactsError,setContactsError]=useState('');
  const [contactFilter,setContactFilter]=useState<WhatsAppContactFilter>('all');
  useEffect(()=>{
    setContacts([]);setContactsError('');setLoading(connected);
    if(!connected)return;
    let active=true;
    const fetchContacts=()=>api<{contacts:WhatsAppContact[];error?:string}>(contactsPath).then(data=>{
      if(!active)return;
      setContacts(data.contacts);setLoading(false);
      setSelected(current=>current.map(person=>{const contact=data.contacts.find(c=>c.phone===person.phone);return contact&&contact.name!==contact.phone?{...person,name:contact.name}:person;}));
      setContactsError(data.error||'');
    }).catch(e=>{if(active){setContactsError(message(e));setLoading(false);}});
    fetchContacts();api('simple/contacts/refresh','POST',scopedAccounts?{accountId:senderId}:undefined).catch(e=>{if(active)setContactsError(message(e));});
    const timer=setInterval(fetchContacts,4000);return()=>{active=false;clearInterval(timer);};
  },[connected,contactsPath,scopedAccounts,senderId]);
  function changeAccount(id:string){
    setSenderId(id);setSelected([]);setContacts([]);setExecutiveNotificationPhone('');setNotificationPhone('');setSearch('');setPhone('');setName('');setContactFilter('all');setError('');setContactsError('');setStep('recipients');
  }
  function toggle(person:WhatsAppContact){setSelected(s=>s.some(p=>p.phone===person.phone)?s.filter(p=>p.phone!==person.phone):[...s,{...person,leadCount:1}]);}
  async function refreshContacts(){setContactsError('');const requestedSender=senderId;try{await api('simple/contacts/refresh','POST',accountInput);const data=await api<{contacts:WhatsAppContact[];error?:string|null}>(contactsPath);if(currentSender.current!==requestedSender)return;setContacts(data.contacts);setContactsError(data.error||'');}catch(e){if(currentSender.current===requestedSender)setContactsError(message(e));}}
  function addNumber(){const value=phone.trim();if(!/^\+?[\d\s()-]{7,25}$/.test(value)){setError('Enter a valid phone number, including country code.');return;}const digits=value.replace(/\D/g,'');const number=value.startsWith('+')?`+${digits}`:digits.length===10?`+91${digits}`:`+${digits}`;if(selected.some(p=>p.phone===number)){setError('This number is already selected.');return;}const person={name:name.trim()||contacts.find(c=>c.phone===number)?.name||number,phone:number,leadCount:1};setSelected(s=>[...s,person]);setPhone('');setName('');setError('');}
  async function save(e:React.FormEvent){e.preventDefault();setError('');if(!senderId||!connected){setError('Choose a connected WhatsApp account first.');return;}if(step==='recipients'){setStep('executive');return;}if(step==='executive'){setStep('notifications');return;}setBusy(true);try{await api(`simple/sheets/${sheet.id}/recipients`,'PUT',{senderId,recipients:selected.map(({name,phone,leadCount})=>({name,phone,leadCount:Number(leadCount)})),executiveNotificationPhone:executiveNotificationPhone.trim()||null,notificationPhone:notificationPhone.trim()||null});await onSaved();}catch(e){setError(message(e));}finally{setBusy(false);}}
  const available=[...contacts,...selected.filter(s=>!contacts.some(c=>c.phone===s.phone))];
  const people=whatsAppContactOptions(available,search,contactFilter);
  return <Modal title={step==='recipients'?'Who should receive these leads?':step==='executive'?'Send lead notifications to an executive?':'Where should your sent notifications go?'} description={`${sheet.name} · ${sheet.worksheetName}`} onClose={busy?()=>{}:onClose}>
    <div className="simple-form simple-sender-choice"><Field label="WhatsApp account for this sheet"><Select value={senderId} disabled={busy||step!=='recipients'} onChange={event=>changeAccount(event.target.value)}><option value="">Choose a WhatsApp account</option>{accounts.map(account=><option key={account.id} value={account.id}>{whatsappAccountLabel(account)}{account.status!=='CONNECTED'?' · Not connected':''}</option>)}</Select></Field><p className="simple-fine-print">Leads and notifications are sent through this account. Changing accounts clears the current recipient choices.</p></div>
    {!connected?<div className="simple-modal-empty"><MessageCircle size={36}/><h3>{senderId||!accounts.length?'Connect WhatsApp first':'Choose a sending account'}</h3><p>{!senderId&&accounts.length?'Select an account above to load its contacts and groups.':'Link this WhatsApp account to choose its contacts and groups.'}</p><Link href="/whatsapp" className="btn primary" onClick={onClose}>Connect WhatsApp<ArrowRight size={16}/></Link></div>:<form className="simple-form" onSubmit={save}>
      {error&&<div role="alert" className="alert error">{error}</div>}
      {contactsError&&<div role="alert" className="alert error">{contactsError}</div>}
      {step==='recipients'?<>
      <div className="simple-recipient-search"><Search size={17}/><input aria-label="Search WhatsApp contacts and groups" placeholder="Search contacts and groups" value={search} onChange={e=>setSearch(e.target.value)}/><Button type="button" variant="ghost" aria-label="Refresh contacts and groups" onClick={refreshContacts}><RefreshCw size={16}/></Button></div>
      <WhatsAppContactFilters contacts={available} value={contactFilter} onChange={setContactFilter} label="Lead recipient contact types"/>
      <p className="simple-share-note">Choose contacts or WhatsApp groups in the order they should receive leads. Contact names and group names come from your linked WhatsApp.</p>
      <div className="simple-contact-list">{loading?<p>Loading WhatsApp contacts and groups…</p>:people.length?people.map(person=>{
        const order=selected.findIndex(p=>p.phone===person.phone);
        return <div key={person.phone} className={`simple-contact ${order>=0?'selected':''}`}>
          <label className="simple-contact-choice"><input type="checkbox" checked={order>=0} onChange={()=>toggle(person)}/><span className="simple-contact-avatar">{isWhatsAppGroup(person.phone)?<Users size={18}/>:(person.name[0]||'#').toUpperCase()}</span><span className="simple-contact-details"><strong>{person.name}</strong><small>{isWhatsAppGroup(person.phone)?'WhatsApp group':person.phone}</small></span>{order>=0&&<span className="simple-contact-order">{order+1}</span>}</label>
          {order>=0&&<label className="simple-recipient-count"><span>Leads / turn</span><input type="number" required min={1} max={1000} step={1} aria-label={`Leads per turn for ${person.name}`} value={selected[order].leadCount} onChange={event=>{const value=event.target.value===''?'':Number(event.target.value);setSelected(current=>current.map(p=>p.phone===person.phone?{...p,leadCount:value}:p));}}/></label>}
        </div>;
      }):<p>{search?'No matching contacts or groups. Add a contact number below.':contactFilter==='contacts'?'No contacts found. Refresh or add a phone number below.':contactFilter==='groups'?'No groups found. Refresh contacts and groups.':'Your contacts and groups will appear here. You can also add a contact number below.'}</p>}</div>
      <div className="simple-add-number"><h3>Number not listed? Add it here.</h3><div><input aria-label="Recipient name" placeholder="Name (optional)" value={name} maxLength={100} onChange={e=>setName(e.target.value)}/><input aria-label="Recipient phone number" placeholder="+91 phone number" type="tel" value={phone} onChange={e=>setPhone(e.target.value)}/><Button type="button" onClick={addNumber} disabled={!phone.trim()}><Plus size={16}/>Add</Button></div><small>A new conversation starts automatically when their first lead is sent.</small></div>
      {selected.length>0&&<div className="simple-selected-order"><strong>{selected.length} selected</strong><p>{selected.map(p=>`${p.name} (${p.leadCount||'…'} ${p.leadCount===1?'lead':'leads'})`).join(' → ')} → repeat</p></div>}
      <Button type="submit" variant="primary" disabled={!selected.length}>Next: executive notifications<ArrowRight size={17}/></Button><p className="simple-fine-print">Your selection saves immediately. The current lead finishes with its original recipient, then the sheet is rechecked and sending starts from its first unsent row. To resend a lead, clear its Sent Status before saving. Each contact or group gets their lead count, then the cycle repeats.</p>
      </>:step==='executive'?<>
        <p className="simple-share-note">Choose a WhatsApp contact or group for executive notifications. Notifications go out after the lead is sent and its Google Sheet is updated.</p>
        <WhatsAppDestinationPicker key="executive" label="Executive notification recipient" inputLabel="Executive notification WhatsApp number" contacts={contacts} value={executiveNotificationPhone} onChange={setExecutiveNotificationPhone} loading={loading} excluded={selected.map(person=>person.phone)} onRefresh={refreshContacts}/>
        <p className="simple-fine-print">Message: New lead (Lead Name) shared to ({selected[0]?.name||'Recipient Name'}).<br/>Leave the selection blank to skip executive notifications.</p>
        <div className="row"><Button type="button" onClick={()=>{setError('');setStep('recipients');}}><ArrowLeft size={16}/>Back</Button><Button type="submit" variant="primary">Next: your notifications<ArrowRight size={17}/></Button></div>
      </>:<>
        <p className="simple-share-note">Choose a WhatsApp contact or group for your confirmations. {executiveNotificationPhone.trim()?'Confirmation arrives after the lead is sent, its Google Sheet is updated, and the executive is notified.':'Confirmation arrives after a lead is sent to any selected recipient and its Google Sheet is updated.'}</p>
        <WhatsAppDestinationPicker key="owner" label="Your notification recipient" inputLabel="Your notification WhatsApp number" contacts={contacts} value={notificationPhone} onChange={setNotificationPhone} disabled={busy} loading={loading} excluded={selected.map(person=>person.phone)} onRefresh={refreshContacts}/>
        <p className="simple-fine-print">Message: New lead (Lead Name, Phone Number) shared to ({selected[0]?.name||'Recipient Name'}){executiveNotificationPhone.trim()?' and executive also updated':''}.<br/>Leave the selection blank to turn off your notifications.</p>
        <p className="simple-fine-print">Save immediately, even while a lead is sending or updating. After that lead finishes, the saved selection starts from the first unsent row, including rows whose Sent Status you cleared.</p>
        <div className="row"><Button type="button" disabled={busy} onClick={()=>{setError('');setStep('executive');}}><ArrowLeft size={16}/>Back</Button><Button type="submit" variant="primary" busy={busy}><Check size={17}/>Save & start sending</Button></div>
      </>}
    </form>}
  </Modal>;
}
