'use client';

import Link from 'next/link';
import {useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {ArrowLeft,ArrowRight,Download,Eye,FileText,MessageCircle,Paperclip,Pause,Play,Plus,RefreshCw,Send,Square,Trash2,Upload,X} from 'lucide-react';
import {BULK_CAPTION_LIMIT,BULK_MAX_FILE_BYTES,BULK_MAX_RECIPIENTS,BULK_TEXT_LIMIT,parseBulkRecipients,type BulkCampaign,type BulkCampaignDetail,type BulkCampaignStatus,type BulkMessageStatus,type BulkState} from '@/lib/bulk-messaging-shared';
import {api,Button,Field,Modal,SearchInput,Select,dateTime} from './ui';
import {whatsappAccountLabel,type WhatsAppAccount} from './use-whatsapp-connection';
import './bulk-messaging.css';

type Props={accounts:WhatsAppAccount[];workerRunning:boolean;workerMessage?:string|null};
const errorMessage=(error:unknown)=>error instanceof Error?error.message:'Please try again.';
const campaignLabels:Record<BulkCampaignStatus,string>={DRAFT:'Draft',RUNNING:'Sending',PAUSED:'Paused',NEEDS_REVIEW:'Needs review',COMPLETED:'Finished',CANCELLED:'Cancelled'};
const recipientLabels:Record<BulkMessageStatus,string>={PENDING:'Pending',PROCESSING:'Sending',SUBMITTED:'Sent to WhatsApp',FAILED:'Failed',UNCERTAIN:'Needs review',SKIPPED:'Skipped',CANCELLED:'Cancelled'};
const bytes=(size:number)=>size<1024*1024?`${Math.ceil(size/1024)} KB`:`${(size/1024/1024).toFixed(1)} MB`;
const processed=(campaign:BulkCampaign)=>campaign.recipientCount-campaign.counts.PENDING-campaign.counts.PROCESSING;
const statusClass=(status:string)=>status.toLowerCase().replaceAll('_','-');
const allowedExtensions=new Set(['jpg','jpeg','png','webp','mp4','pdf','txt','csv','docx','xlsx','pptx']);

function useVisiblePolling(read:()=>Promise<void>){
  useEffect(()=>{
    let active=true,timer:ReturnType<typeof setTimeout>|undefined;
    const tick=async()=>{if(document.visibilityState==='visible')await read();if(active)timer=setTimeout(tick,5000);};
    const visible=()=>{if(document.visibilityState==='visible')void read();};
    void tick();document.addEventListener('visibilitychange',visible);
    return()=>{active=false;clearTimeout(timer);document.removeEventListener('visibilitychange',visible);};
  },[read]);
}

function NextSend({campaign}:{campaign:BulkCampaign}){
  const [now,setNow]=useState(Date.now());
  useEffect(()=>{if(campaign.status!=='RUNNING')return;const timer=setInterval(()=>{if(document.visibilityState==='visible')setNow(Date.now());},1000);return()=>clearInterval(timer);},[campaign.status]);
  if(campaign.status!=='RUNNING')return null;
  const seconds=campaign.nextSendAt?Math.max(0,Math.ceil((new Date(campaign.nextSendAt).getTime()-now)/1000)):0;
  return <p className="bm-next" aria-live="off">{campaign.counts.PROCESSING?'Sending the current recipient…':seconds?`Next recipient in ${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`:'Waiting for the next sending turn'}</p>;
}

function CampaignProgress({campaign}:{campaign:BulkCampaign}){
  return <div className="bm-progress" aria-label="Campaign progress"><div><strong>{processed(campaign)} / {campaign.recipientCount}</strong><span>recipients processed</span></div><progress value={processed(campaign)} max={Math.max(1,campaign.recipientCount)}/><div className="bm-counts"><span><strong>{campaign.counts.SUBMITTED}</strong> sent</span><span><strong>{campaign.counts.PENDING+campaign.counts.PROCESSING}</strong> pending</span><span><strong>{campaign.counts.FAILED}</strong> failed</span><span><strong>{campaign.counts.UNCERTAIN}</strong> need review</span><span><strong>{campaign.counts.SKIPPED}</strong> skipped</span>{campaign.counts.CANCELLED>0&&<span><strong>{campaign.counts.CANCELLED}</strong> cancelled</span>}</div></div>;
}

export function BulkMessaging({accounts,workerRunning,workerMessage}:Props){
  const [state,setState]=useState<BulkState|null>(null),[loadError,setLoadError]=useState('');
  const [creating,setCreating]=useState(false),[selected,setSelected]=useState<string|null>(null),[deleteRequested,setDeleteRequested]=useState(false),[notice,setNotice]=useState('');
  const request=useRef<AbortController|null>(null),generation=useRef(0);
  const reload=useCallback(async()=>{
    const version=++generation.current;request.current?.abort();const controller=new AbortController();request.current=controller;
    try{const value=await api<BulkState>('simple/bulk-messaging','GET',undefined,controller.signal);if(!controller.signal.aborted&&version===generation.current){setState(value);setLoadError('');}}
    catch(error){if(!controller.signal.aborted&&version===generation.current)setLoadError(errorMessage(error));}
  },[]);
  useVisiblePolling(reload);
  useEffect(()=>()=>{generation.current++;request.current?.abort();},[]);
  const changed=(campaign:BulkCampaignDetail)=>{
    generation.current++;request.current?.abort();setState(current=>({campaigns:current?current.campaigns.some(item=>item.id===campaign.id)?current.campaigns.map(item=>item.id===campaign.id?campaign:item):[campaign,...current.campaigns]:[campaign]}));void reload();
  };
  return <section className="bulk-messaging">
    <div className="bm-heading"><div><Link className="simple-back" href="/dashboard"><ArrowLeft size={15}/>Dashboard</Link><h1>Bulk messaging</h1><p>Choose a WhatsApp account, add your recipients, and review the message before sending.</p></div><Button variant="primary" disabled={!accounts.length} onClick={()=>{setNotice('');setCreating(true);}}><Plus size={17}/>New campaign</Button></div>
    <div className="bm-pacing"><Send size={18}/><div><strong>A fresh random 1–2 minute wait between recipients</strong><p>The first message can send immediately. Progress and the next sending time are saved, so you can close this page and return later.</p></div></div>
    {!workerRunning&&<p role="status" className="alert info">{workerMessage||'The WhatsApp sending service is offline. You can prepare a draft; sending resumes when the service is ready.'}</p>}
    {notice&&<p role="status" className="alert info">{notice}</p>}{loadError&&<p role="alert" className="alert error">{loadError}</p>}
    {!accounts.length&&<Link className="bm-connect" href="/whatsapp"><MessageCircle size={19}/><span>Connect a WhatsApp account to create your first campaign.</span><ArrowRight size={16}/></Link>}
    {!state?<p className="simple-loading">Loading campaigns…</p>:!state.campaigns.length?<div className="bm-empty"><Send size={34}/><h2>Create your first campaign</h2><p>Paste numbers or upload a CSV, write your message, and optionally attach a file. Review everything before you start.</p>{!!accounts.length&&<Button variant="primary" onClick={()=>setCreating(true)}><Plus size={16}/>Create campaign</Button>}</div>:<div className="bm-campaigns">{state.campaigns.map(campaign=>{
      const account=accounts.find(account=>account.id===campaign.accountId);
      return <article className="bm-card" key={campaign.id}><div className="bm-card-heading"><div><h2>{campaign.name}</h2><p><MessageCircle size={13}/>{account?whatsappAccountLabel(account):'WhatsApp account unavailable'}</p></div><span className={`bm-status ${statusClass(campaign.status)}`}>{campaignLabels[campaign.status]}</span></div><CampaignProgress campaign={campaign}/><NextSend campaign={campaign}/>{campaign.error&&<p className="bm-error">{campaign.error}</p>}<div className="bm-card-footer"><small>{dateTime(campaign.createdAt)}{campaign.attachment?` · ${campaign.attachment.filename}`:''}</small><div className="bm-card-actions"><Button onClick={()=>{setDeleteRequested(false);setSelected(campaign.id);}}><Eye size={15}/>View campaign</Button><Button variant="danger" aria-label={`Delete campaign: ${campaign.name}`} onClick={()=>{setDeleteRequested(true);setSelected(campaign.id);}}><Trash2 size={15}/>Delete campaign</Button></div></div></article>;
    })}</div>}
    {creating&&<CampaignComposer accounts={accounts} workerRunning={workerRunning} onClose={()=>setCreating(false)} onCreated={campaign=>{changed(campaign);setCreating(false);setDeleteRequested(false);setSelected(campaign.id);setNotice(campaign.status==='RUNNING'?'Campaign started. The next sending time is saved automatically.':'Draft saved. Review it and start when you are ready.');}}/>}
    {selected&&<CampaignDetail id={selected} accounts={accounts} workerRunning={workerRunning} initialDeleteRequested={deleteRequested} onClose={()=>setSelected(null)} onChanged={changed} onDeleted={()=>{generation.current++;request.current?.abort();setState(current=>current?{campaigns:current.campaigns.filter(campaign=>campaign.id!==selected)}:current);setSelected(null);setNotice('Campaign and saved results deleted.');void reload();}}/>}
  </section>;
}

function CampaignComposer({accounts,workerRunning,onClose,onCreated}:{accounts:WhatsAppAccount[];workerRunning:boolean;onClose:()=>void;onCreated:(campaign:BulkCampaignDetail)=>void}){
  const [step,setStep]=useState(0),[accountId,setAccountId]=useState(accounts.length===1?accounts[0].id:'');
  const [name,setName]=useState(''),[source,setSource]=useState<'paste'|'csv'>('paste'),[pasted,setPasted]=useState(''),[csv,setCsv]=useState(''),[csvName,setCsvName]=useState('');
  const [body,setBody]=useState(''),[attachment,setAttachment]=useState<File|null>(null),[consent,setConsent]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const requestId=useRef(crypto.randomUUID()),created=useRef<BulkCampaignDetail|null>(null),submitting=useRef(false),readVersion=useRef(0);
  const account=accounts.find(account=>account.id===accountId),connected=account?.status==='CONNECTED';
  const preview=useMemo(()=>parseBulkRecipients(source==='paste'?pasted:csv,account?.phone||undefined),[source,pasted,csv,account?.phone]);
  const textLimit=attachment?BULK_CAPTION_LIMIT:BULK_TEXT_LIMIT;
  const steps=['Account','Recipients','Message','Review'];
  const canStart=connected&&workerRunning&&consent;
  function change(values:()=>void){if(created.current)return;values();setError('');}
  async function readCsv(file:File|undefined){
    const version=++readVersion.current;setError('');setCsv('');setCsvName('');if(!file)return;
    if(file.size>1024*1024){setError('Use a CSV smaller than 1 MB. Each campaign supports up to 1,000 unique numbers.');return;}
    try{const text=await file.text();if(version===readVersion.current){setCsv(text);setCsvName(file.name);}}
    catch{if(version===readVersion.current)setError('The CSV could not be read. Try exporting it as UTF-8 CSV.');}
  }
  function chooseAttachment(file:File|undefined,input:HTMLInputElement){
    setError('');setAttachment(null);input.value='';if(!file)return;
    const extension=file.name.split('.').pop()?.toLowerCase()||'';
    if(!file.size){setError('Choose a file that is not empty.');return;}
    if(file.size>BULK_MAX_FILE_BYTES){setError('Attachments can be up to 5 MB.');return;}
    if(!allowedExtensions.has(extension)){setError('Choose a JPG, PNG, WebP, MP4, PDF, text, CSV, Word, Excel, or PowerPoint file.');return;}
    setAttachment(file);
  }
  function validate(){
    if(step===0){if(!accountId||!account)throw new Error('Choose the WhatsApp account that will send this campaign.');if(!name.trim())throw new Error('Name your campaign.');}
    if(step===1){if(!preview.recipients.length)throw new Error('Add at least one valid recipient.');if(preview.recipients.length>BULK_MAX_RECIPIENTS)throw new Error('Use up to 1,000 unique recipients per campaign.');}
    if(step===2){if(!body.trim())throw new Error('Write the message you want to send.');if(body.trim().length>textLimit)throw new Error(`Use up to ${textLimit.toLocaleString()} characters${attachment?' with an attachment':''}.`);}
  }
  async function save(start:boolean){
    if(submitting.current)return;setError('');
    if(start&&!canStart){setError(!consent?'Confirm that your contacts agreed to receive these messages.':'Connect the selected account and wait for the sending service before starting.');return;}
    submitting.current=true;setBusy(true);
    try{
      let campaign=created.current;
      if(!campaign){
        const form=new FormData();form.append('config',JSON.stringify({requestId:requestId.current,name:name.trim(),accountId,recipients:preview.recipients,body:body.trim(),consent}));if(attachment)form.append('attachment',attachment);
        const response=await fetch('/api/simple/bulk-messaging',{method:'POST',body:form,cache:'no-store'});const result=await response.json();if(!response.ok)throw new Error(result.error?.message||'Campaign could not be saved.');
        campaign=result.data as BulkCampaignDetail;created.current=campaign;
      }
      if(start)campaign=await api<BulkCampaignDetail>(`simple/bulk-messaging/${encodeURIComponent(campaign.id)}/status`,'PUT',{status:'RUNNING',consent:true});
      onCreated(campaign);
    }catch(error){setError(errorMessage(error));}finally{submitting.current=false;setBusy(false);}
  }
  const attachmentLabel=attachment?`${attachment.name} · ${bytes(attachment.size)}`:null;
  return <Modal title="New bulk campaign" description="Review recipients and message before starting. Sending uses the selected WhatsApp account." onClose={busy?()=>{}:onClose}>
    <div className="bulk-messaging bm-composer"><div className="bm-steps" aria-label="Campaign setup steps">{steps.map((title,index)=><span key={title} aria-current={step===index?'step':undefined}><b>{index+1}</b>{title}{index<steps.length-1&&<ArrowRight size={12}/>}</span>)}</div>
      <form className="bm-form simple-form" noValidate onSubmit={event=>{event.preventDefault();setError('');try{validate();if(step<3)setStep(step+1);else void save(true);}catch(error){setError(errorMessage(error));}}}>
        {error&&<p role="alert" className="alert error">{error}</p>}
        {step===0?<>
          <Field label="WhatsApp account for bulk messaging" hint="Every recipient in this campaign receives the message from this account."><Select autoFocus aria-label="WhatsApp account for bulk messaging" required value={accountId} onChange={event=>change(()=>setAccountId(event.target.value))}><option value="">Choose a WhatsApp account</option>{accounts.map(account=><option key={account.id} value={account.id}>{whatsappAccountLabel(account)}{account.status!=='CONNECTED'?' - Not connected':''}</option>)}</Select></Field>
          <Field label="Campaign name"><input required maxLength={100} placeholder="For example, Weekend resort offer" value={name} onChange={event=>change(()=>setName(event.target.value))}/></Field>
          {account&&!connected&&<p role="status" className="alert info">You can save a draft now. <Link className="inline-link" href="/whatsapp">Connect this WhatsApp account</Link> before starting.</p>}
        </>:step===1?<>
          <h3>Add recipient numbers</h3><div className="bm-source" role="group" aria-label="Recipient input method"><Button type="button" aria-pressed={source==='paste'} onClick={()=>change(()=>setSource('paste'))}>Paste numbers</Button><Button type="button" aria-pressed={source==='csv'} onClick={()=>change(()=>setSource('csv'))}><Upload size={15}/>Upload CSV</Button></div>
          {source==='paste'?<Field label="Recipient WhatsApp numbers" hint="Use one number per line or separate numbers with commas. Include country codes for numbers outside India."><textarea aria-label="Recipient WhatsApp numbers" rows={7} maxLength={1024*1024} placeholder={'+91 98765 43211\n+91 98765 43212'} value={pasted} onChange={event=>change(()=>setPasted(event.target.value))}/></Field>:<><Field label="Recipient CSV file" hint="Use a phone, mobile, or WhatsApp column. A name column is optional. CSV limit: 1 MB."><input type="file" aria-label="Recipient CSV file" accept=".csv,text/csv" onChange={event=>void readCsv(event.target.files?.[0])}/></Field>{csvName&&<p className="bm-note"><FileText size={14}/>{csvName}</p>}<Button type="button" variant="ghost" onClick={()=>downloadCsv('bulk-recipients-example.csv',[['name','phone'],['Example guest','+919876543211'],['Another guest','+919876543212']])}><Download size={14}/>Download CSV example</Button></>}
          <RecipientPreview preview={preview}/>
        </>:step===2?<>
          <Field label="Message to send" hint="The same message is sent to each valid recipient."><textarea required rows={7} maxLength={textLimit} placeholder="Write your message…" value={body} onChange={event=>change(()=>setBody(event.target.value))}/></Field><p className={`bm-counter ${body.length>textLimit?'bm-error':''}`}>{body.length.toLocaleString()} / {textLimit.toLocaleString()} characters</p>
          <Field label="Attachment (optional)" hint="Up to 5 MB: JPG, PNG, WebP, MP4, PDF, text, CSV, Word, Excel, or PowerPoint. Messages with a file allow up to 1,024 characters."><input aria-label="Attachment (optional)" type="file" accept=".jpg,.jpeg,.png,.webp,.mp4,.pdf,.txt,.csv,.docx,.xlsx,.pptx" onChange={event=>chooseAttachment(event.target.files?.[0],event.target)}/></Field>
          {attachmentLabel&&<div className="bm-attachment"><Paperclip size={17}/><span>{attachmentLabel}</span><Button type="button" variant="ghost" aria-label="Remove attachment" onClick={()=>change(()=>setAttachment(null))}><X size={15}/></Button></div>}
        </>:<>
          <div className="bm-review"><h3>Review your campaign</h3><dl><div><dt>Campaign</dt><dd>{name}</dd></div><div><dt>Sending account</dt><dd>{account?whatsappAccountLabel(account):'Not selected'}</dd></div><div><dt>Recipients</dt><dd>{preview.recipients.length.toLocaleString()} unique numbers</dd></div><div><dt>Delay</dt><dd>Fresh random 1–2 minutes between recipients</dd></div><div><dt>Spacing estimate</dt><dd>{preview.recipients.length>1?`${preview.recipients.length-1}–${(preview.recipients.length-1)*2} minutes, plus sending time`:'First recipient can send immediately'}</dd></div></dl></div>
          <div className="bm-message-preview" role="group" aria-label="Message preview"><strong>Message preview</strong>{attachmentLabel&&<p className="bm-attachment"><Paperclip size={16}/>{attachmentLabel}</p>}<p>{body.trim()}</p></div>
          {(preview.invalid.length>0||preview.duplicates>0||preview.ownNumbers>0)&&<RecipientPreview preview={preview}/>}
          <label className="bm-consent"><input type="checkbox" checked={consent} onChange={event=>setConsent(event.target.checked)}/><span>These contacts agreed to receive these messages.</span></label>
          <p className="bm-note">Sending continues when this page is closed. A recipient who replies STOP is excluded from later bulk messages on this account.</p>
          {(!connected||!workerRunning)&&<p role="status" className="alert info">Connect the selected WhatsApp account and wait for the sending service before starting. You can save this campaign as a draft.</p>}
          {created.current&&<p role="status" className="alert info">Your draft is saved. Retry Start sending, or choose Save draft to return to it.</p>}
        </>}
        <div className="bm-form-actions"><Button type="button" disabled={busy||!!created.current} onClick={()=>{setError('');if(step===0)onClose();else setStep(step-1);}}><ArrowLeft size={15}/>{step===0?'Cancel':'Back'}</Button><div>{step===3&&<Button type="button" busy={busy} onClick={()=>void save(false)}>Save draft</Button>}<Button type="submit" variant="primary" busy={busy} disabled={step===3&&!canStart}>{step===3?<><Send size={15}/>Start sending</>:<>Next: {steps[step+1].toLowerCase()}<ArrowRight size={15}/></>}</Button></div></div>
      </form>
    </div>
  </Modal>;
}

function RecipientPreview({preview}:{preview:ReturnType<typeof parseBulkRecipients>}){
  return <div className="bm-recipient-preview" aria-label="Recipient validation"><div className="bm-validation-counts"><span><strong>{preview.recipients.length}</strong> valid</span><span><strong>{preview.duplicates}</strong> duplicates removed</span><span><strong>{preview.invalid.length}</strong> invalid</span>{preview.ownNumbers>0&&<span><strong>{preview.ownNumbers}</strong> own numbers excluded</span>}</div>{preview.recipients.length>BULK_MAX_RECIPIENTS&&<p role="alert" className="bm-error">Use up to 1,000 unique numbers per campaign.</p>}{preview.recipients.length>0&&<details><summary>Preview recipients ({preview.recipients.length})</summary><ul>{preview.recipients.slice(0,10).map(recipient=><li key={recipient.phone}>{recipient.name&&<strong>{recipient.name}</strong>}<span>{recipient.phone}</span></li>)}</ul>{preview.recipients.length>10&&<p>Showing the first 10 recipients.</p>}</details>}{preview.invalid.length>0&&<details><summary>Review invalid rows ({preview.invalid.length})</summary><ul>{preview.invalid.slice(0,20).map((item,index)=><li key={index}><strong>{item.row?`Row ${item.row}: `:''}{item.value||'CSV format'}</strong><span>{item.reason}</span></li>)}</ul>{preview.invalid.length>20&&<p>Showing the first 20 invalid rows.</p>}</details>}<small>Only valid, unique numbers are included. Duplicates, invalid rows, and your sending number are excluded.</small></div>;
}

function downloadCsv(filename:string,rows:string[][]){
  const cell=(value:string)=>`"${(/^\s*[=+\-@]|^[\t\r]/.test(value)?"'":'')+value.replaceAll('"','""')}"`;
  const url=URL.createObjectURL(new Blob(['\uFEFF',rows.map(row=>row.map(cell).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'}));
  const link=document.createElement('a');link.href=url;link.download=filename;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}

function CampaignDetail({id,accounts,workerRunning,initialDeleteRequested=false,onClose,onChanged,onDeleted}:{id:string;accounts:WhatsAppAccount[];workerRunning:boolean;initialDeleteRequested?:boolean;onClose:()=>void;onChanged:(campaign:BulkCampaignDetail)=>void;onDeleted:()=>void}){
  const [campaign,setCampaign]=useState<BulkCampaignDetail|null>(null),[error,setError]=useState(''),[readError,setReadError]=useState(''),[busy,setBusy]=useState(false),[consent,setConsent]=useState(false);
  const [search,setSearch]=useState(''),[filter,setFilter]=useState(''),[page,setPage]=useState(1);
  const [confirmation,setConfirmation]=useState<'cancel'|'delete'|'retry'|null>(initialDeleteRequested?'delete':null),[resolution,setResolution]=useState<{id:string;resolution:'SENT'|'NOT_SENT'}|null>(null);
  const generation=useRef(0),request=useRef<AbortController|null>(null),mutating=useRef(false),resultsHeading=useRef<HTMLDivElement|null>(null);
  const reload=useCallback(async()=>{
    if(mutating.current)return;const version=++generation.current;request.current?.abort();const controller=new AbortController();request.current=controller;
    try{const value=await api<BulkCampaignDetail>(`simple/bulk-messaging/${encodeURIComponent(id)}`,'GET',undefined,controller.signal);if(!controller.signal.aborted&&version===generation.current){setCampaign(value);setReadError('');}}
    catch(error){if(!controller.signal.aborted&&version===generation.current)setReadError(errorMessage(error));}
  },[id]);
  useVisiblePolling(reload);
  useEffect(()=>()=>{generation.current++;request.current?.abort();},[]);
  async function command(path:string,method:string,body?:unknown){
    if(mutating.current)return;mutating.current=true;setBusy(true);setError('');generation.current++;request.current?.abort();
    try{const value=await api<BulkCampaignDetail>(`simple/bulk-messaging/${path}`,method,body);if(method==='DELETE'){onDeleted();return;}setCampaign(value);onChanged(value);setConfirmation(null);setResolution(null);}
    catch(error){setError(errorMessage(error));}finally{mutating.current=false;setBusy(false);}
  }
  async function deleteCampaign(){
    if(mutating.current||!campaign)return;
    if(campaign.counts.UNCERTAIN||campaign.status!=='RUNNING'&&campaign.counts.PROCESSING)return;
    mutating.current=true;setBusy(true);setError('');generation.current++;request.current?.abort();
    try{
      let current=campaign;
      if(current.status==='RUNNING'){
        current=await api<BulkCampaignDetail>(`simple/bulk-messaging/${encodeURIComponent(id)}/status`,'PUT',{status:'PAUSED'});
        setCampaign(current);onChanged(current);
      }
      if(current.counts.PROCESSING||current.counts.UNCERTAIN)return;
      await api(`simple/bulk-messaging/${encodeURIComponent(id)}`,'DELETE');onDeleted();
    }catch(error){setError(errorMessage(error));}finally{mutating.current=false;setBusy(false);}
  }
  const account=accounts.find(account=>account.id===campaign?.accountId),connected=account?.status==='CONNECTED';
  const recipients=(campaign?.recipients||[]).filter(recipient=>(!filter||recipient.status===filter)&&`${recipient.name||''} ${recipient.phone}`.toLowerCase().includes(search.toLowerCase().trim()));
  const pages=Math.max(1,Math.ceil(recipients.length/50)),visible=recipients.slice((Math.min(page,pages)-1)*50,Math.min(page,pages)*50);
  const path=encodeURIComponent(id);
  return <Modal wide title={campaign?.name||'Bulk campaign'} description={account?whatsappAccountLabel(account):undefined} onClose={busy?()=>{}:onClose}><div className="bulk-messaging bm-detail">
    {(error||readError)&&<p role="alert" className="alert error">{error||readError}</p>}
    {!campaign?<p className="simple-loading">Loading campaign…</p>:<>
      <div className="bm-detail-heading"><span className={`bm-status ${statusClass(campaign.status)}`}>{campaignLabels[campaign.status]}</span><small>Created {dateTime(campaign.createdAt)}</small></div><CampaignProgress campaign={campaign}/><NextSend campaign={campaign}/>
      {campaign.error&&<p role="status" className="alert info">{campaign.error}</p>}
      <div className="bm-message-preview" role="group" aria-label="Campaign message"><strong>Campaign message</strong>{campaign.attachment&&<p className="bm-attachment"><Paperclip size={16}/>{campaign.attachment.filename} · {bytes(campaign.attachment.size)}</p>}<p>{campaign.body}</p></div>
      {campaign.status==='DRAFT'&&<label className="bm-consent"><input type="checkbox" checked={consent} onChange={event=>setConsent(event.target.checked)}/><span>These contacts agreed to receive these messages.</span></label>}
      {campaign.status==='RUNNING'&&!connected&&<p role="status" className="alert info">This campaign is waiting for its WhatsApp account to reconnect. Pending messages stay queued.</p>}
      {['DRAFT','PAUSED'].includes(campaign.status)&&(!connected||!workerRunning)&&<p role="status" className="alert info">Connect this WhatsApp account and wait for the sending service before {campaign.status==='DRAFT'?'starting':'resuming'}.</p>}
      <div className="bm-detail-actions">
        {['DRAFT','PAUSED'].includes(campaign.status)&&<Button variant="primary" busy={busy} disabled={!connected||!workerRunning||campaign.status==='DRAFT'&&!consent} onClick={()=>void command(`${path}/status`,'PUT',{status:'RUNNING',consent:true})}><Play size={15}/>{campaign.status==='DRAFT'?'Start sending':'Resume sending'}</Button>}
        {campaign.status==='RUNNING'&&<Button busy={busy} onClick={()=>void command(`${path}/status`,'PUT',{status:'PAUSED'})}><Pause size={15}/>Pause sending</Button>}
        {!['COMPLETED','CANCELLED'].includes(campaign.status)&&<Button disabled={busy} onClick={()=>{setResolution(null);setConfirmation('cancel');}}><Square size={14}/>Cancel remaining</Button>}
        {campaign.counts.FAILED>0&&!['RUNNING','CANCELLED'].includes(campaign.status)&&!campaign.counts.UNCERTAIN&&<Button disabled={busy} onClick={()=>{setResolution(null);setConfirmation('retry');}}><RefreshCw size={15}/>Retry failed recipients</Button>}
        <Button variant="ghost" disabled={busy} onClick={()=>downloadCsv(`${campaign.name.replace(/[^a-z0-9_-]+/gi,'-').slice(0,70)||'campaign'}-results.csv`,[['Name','WhatsApp number','Status','Sent at','Error'],...campaign.recipients.map(recipient=>[recipient.name||'',recipient.phone,recipientLabels[recipient.status],recipient.submittedAt||'',recipient.error||''])])}><Download size={15}/>Export results</Button>
        <Button variant="danger" disabled={busy} onClick={()=>{setResolution(null);setConfirmation('delete');}}><Trash2 size={15}/>Delete campaign</Button>
      </div>
      {confirmation&&<div className="bm-confirmation" role="group" aria-label={`Confirm ${confirmation==='cancel'?'cancellation':confirmation==='delete'?'campaign deletion':'retry'}`}><h3>{confirmation==='cancel'?'Cancel remaining recipients?':confirmation==='delete'?'Delete this campaign?':'Retry failed recipients?'}</h3><p>{confirmation==='cancel'?'Remaining recipients will be cancelled. A message already being sent may finish.':confirmation==='delete'?campaign.counts.UNCERTAIN?'Review the uncertain message outcomes below before deleting. This preserves the sending history needed to prevent duplicate messages.':campaign.status==='RUNNING'?'Sending will be paused first. When no message is being sent, this removes the campaign, uploaded file, and saved results. Messages already sent remain in WhatsApp.':campaign.counts.PROCESSING?'Sending is paused. Wait for the current message to finish before deleting. Its result will appear here automatically.':'This removes the campaign, uploaded file, and saved results. Messages already sent remain in WhatsApp.':'Only failed recipients will be queued again. Messages marked sent or uncertain will not be retried.'}</p><div><Button disabled={busy} onClick={()=>setConfirmation(null)}>Keep campaign</Button>{confirmation==='delete'&&campaign.counts.UNCERTAIN?<Button onClick={()=>{setConfirmation(null);setFilter('UNCERTAIN');setPage(1);resultsHeading.current?.scrollIntoView({behavior:'smooth',block:'start'});}}>Review uncertain messages</Button>:<Button variant={confirmation==='retry'?'primary':'danger'} busy={busy} disabled={confirmation==='delete'&&campaign.status!=='RUNNING'&&campaign.counts.PROCESSING>0} onClick={()=>confirmation==='delete'?void deleteCampaign():void command(confirmation==='retry'?`${path}/retry-failed`:`${path}/status`,confirmation==='retry'?'POST':'PUT',confirmation==='cancel'?{status:'CANCELLED'}:undefined)}>{confirmation==='cancel'?'Confirm cancel remaining':confirmation==='delete'?campaign.status==='RUNNING'?'Pause and delete campaign':'Delete campaign permanently':'Confirm retry failed'}</Button>}</div></div>}
      {campaign.status==='NEEDS_REVIEW'&&<p role="status" className="alert info">Check the selected WhatsApp account for the uncertain message below. Confirm its outcome before continuing; it will not be resent automatically.</p>}
      <div className="bm-results-heading" ref={resultsHeading}><h3>Recipients and results</h3><small>“Sent” means accepted by WhatsApp, not a delivery or read confirmation.</small></div>
      <div className="bm-results-toolbar"><SearchInput value={search} onChange={value=>{setSearch(value);setPage(1);}} placeholder="Search recipients by name or number"/><Select aria-label="Filter campaign recipients by status" value={filter} onChange={event=>{setFilter(event.target.value);setPage(1);}}><option value="">All statuses</option>{Object.entries(recipientLabels).map(([status,label])=><option value={status} key={status}>{label}</option>)}</Select></div>
      {!recipients.length?<p className="bm-note">No recipients match this filter.</p>:<div className="bm-result-list">{visible.map(recipient=><article className="bm-result" key={recipient.id}><div><strong>{recipient.name||recipient.phone}</strong>{recipient.name&&<small>{recipient.phone}</small>}</div><div><span className={`bm-status ${statusClass(recipient.status)}`}>{recipientLabels[recipient.status]}</span>{recipient.submittedAt&&<small>{dateTime(recipient.submittedAt)}</small>}</div>{recipient.error&&<p className="bm-error">{recipient.error}</p>}{recipient.status==='UNCERTAIN'&&<div className="bm-result-actions"><Button disabled={busy} onClick={()=>{setConfirmation(null);setResolution({id:recipient.id,resolution:'SENT'});}}>Confirm already sent</Button><Button disabled={busy} onClick={()=>{setConfirmation(null);setResolution({id:recipient.id,resolution:'NOT_SENT'});}}>{campaign.status==='CANCELLED'?'Confirm not sent':'Confirm not sent and retry'}</Button></div>}{resolution?.id===recipient.id&&<div className="bm-confirmation" role="group" aria-label="Confirm uncertain message outcome"><h3>Check WhatsApp before confirming</h3><p>{resolution.resolution==='SENT'?'Confirm that this exact message is already in the recipient’s WhatsApp chat. It will be marked sent without sending again.':campaign.status==='CANCELLED'?'Confirm that this exact message was not sent. The campaign stays cancelled and this recipient will not be sent the message.':'Confirm that this exact message was not sent. This recipient will be queued again with the saved sending delay.'}</p><div><Button disabled={busy} onClick={()=>setResolution(null)}>Cancel review</Button><Button variant="primary" busy={busy} onClick={()=>void command(`messages/${encodeURIComponent(recipient.id)}/resolve`,'PUT',{resolution:resolution.resolution})}>{resolution.resolution==='SENT'?'Mark as already sent':campaign.status==='CANCELLED'?'Mark as not sent':'Confirm not sent and queue again'}</Button></div></div>}</article>)}</div>}
      {pages>1&&<div className="bm-pagination"><span>Page {Math.min(page,pages)} of {pages} · {recipients.length} recipients</span><div><Button disabled={page<=1} onClick={()=>setPage(value=>value-1)}>Previous</Button><Button disabled={page>=pages} onClick={()=>setPage(value=>value+1)}>Next</Button></div></div>}
    </>}
  </div></Modal>;
}
