'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, Circle, LoaderCircle, MessageCircle, Plus, RefreshCw, Send, TriangleAlert, X } from 'lucide-react';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import type { TestLeadFlow as TestFlow } from '@/lib/test-lead-flow';
import { isWhatsAppGroup, whatsappDestinationLabel, type WhatsAppContact } from '@/lib/simple-shared';
import { api, Button, Field, Modal, Select } from './ui';
import { whatsappAccountLabel, type WhatsAppAccount } from './use-whatsapp-connection';
import { WhatsAppDestinationPicker } from './whatsapp-destination-picker';
import { WhatsAppContactFilters, whatsAppContactOptions, type WhatsAppContactFilter } from './whatsapp-contact-options';

type Step='recipients'|'executive'|'owner'|'progress';
type Draft={requestId:string;step:Step;recipients:WhatsAppContact[];executiveNotificationPhone:string;notificationPhone:string;run:TestFlow|null;watchId:string|null;savedAt:number};
const errorMessage=(error:unknown)=>error instanceof Error?error.message:'Please try again.';
const terminal=(run:TestFlow|null)=>!!run&&['COMPLETED','FAILED','UNCERTAIN'].includes(run.status);
const storageKey=(organizationId:string,senderId?:string)=>`smartlead:test-flow:${organizationId}${senderId?`:${senderId}`:''}`;
const newDraft=():Draft=>({requestId:crypto.randomUUID(),step:'recipients',recipients:[],executiveNotificationPhone:'',notificationPhone:'',run:null,watchId:null,savedAt:Date.now()});
function restoreDraft(organizationId:string,senderId?:string,allowLegacyDraft=false):Draft{
  try{
    const key=storageKey(organizationId,senderId);
    const current=sessionStorage.getItem(key);
    const legacy=senderId&&allowLegacyDraft&&!current?sessionStorage.getItem(storageKey(organizationId)):null;
    const value=JSON.parse(current||legacy||'null') as Draft|null;
    if(value&&typeof value.requestId==='string'&&Array.isArray(value.recipients)&&Date.now()-value.savedAt<86400000){
      // Before multiple accounts, drafts belonged to the first WhatsApp account.
      // Keep their durable request/progress identity when adopting scoped keys.
      if(legacy)try{sessionStorage.setItem(key,legacy);sessionStorage.removeItem(storageKey(organizationId));}catch{}
      return value;
    }
  }catch{}
  return newDraft();
}
function normalizePhone(value:string){const phone=parsePhoneNumberFromString(value,'IN');if(!phone?.isValid())throw new Error('Enter a valid Indian or international phone number.');return phone.number;}
function normalizeDestination(value:string){
  const destination=value.trim();
  if(isWhatsAppGroup(destination))return destination;
  if(destination.includes('@'))throw new Error('Choose a WhatsApp group from the list or enter a valid phone number.');
  return normalizePhone(destination);
}
async function readTest(id:string):Promise<TestFlow|null>{
  const response=await fetch(`/api/simple/test-flow/${encodeURIComponent(id)}`,{cache:'no-store'});
  if(response.status===404)return null;
  const json=await response.json();
  if(!response.ok)throw new Error(json.error?.message||'Test status is temporarily unavailable.');
  return json.data;
}

type TestLeadFlowProps={organizationId:string;accounts?:WhatsAppAccount[];connected:boolean;workerRunning:boolean;workerMessage?:string|null;onClose:()=>void};

export function TestLeadFlow(props:TestLeadFlowProps){
  const {accounts}=props;
  const [senderId,setSenderId]=useState(accounts?.length===1?accounts[0].id:'');
  const [choosing,setChoosing]=useState(!!accounts&&accounts.length>1);
  const account=accounts?.find(account=>account.id===senderId);
  if(choosing)return <Modal title="Choose a WhatsApp account" description="The test lead and both notifications will use this account." onClose={props.onClose}>
    <form className="simple-form" onSubmit={event=>{event.preventDefault();if(account)setChoosing(false);}}>
      <Field label="WhatsApp account for test"><Select required value={senderId} onChange={event=>setSenderId(event.target.value)}><option value="">Choose a WhatsApp account</option>{accounts?.map(account=><option key={account.id} value={account.id}>{whatsappAccountLabel(account)}{account.status!=='CONNECTED'?' · Not connected':''}</option>)}</Select></Field>
      <Button type="submit" variant="primary" disabled={!account}>Continue<ArrowRight size={16}/></Button>
    </form>
  </Modal>;
  return <SelectedTestLeadFlow key={senderId||'default'} {...props} senderId={senderId||undefined} allowLegacyDraft={!!account&&account.id===accounts?.[0]?.id} accountLabel={account?whatsappAccountLabel(account):undefined} connected={accounts?account?.status==='CONNECTED':props.connected} onChooseAccount={accounts&&accounts.length>1?()=>setChoosing(true):undefined}/>;
}

function SelectedTestLeadFlow({organizationId,connected,workerRunning,workerMessage,onClose,senderId,accountLabel,onChooseAccount,allowLegacyDraft}:TestLeadFlowProps&{senderId?:string;accountLabel?:string;onChooseAccount?:()=>void;allowLegacyDraft?:boolean}){
  const [draft,setDraft]=useState<Draft>(()=>restoreDraft(organizationId,senderId,allowLegacyDraft));
  const contactsPath=`simple/contacts${senderId?`?accountId=${encodeURIComponent(senderId)}`:''}`;
  const [contacts,setContacts]=useState<WhatsAppContact[]>([]);const [search,setSearch]=useState('');
  const [contactFilter,setContactFilter]=useState<WhatsAppContactFilter>('all');
  const [contactsLoading,setContactsLoading]=useState(true);const [contactsError,setContactsError]=useState('');
  const [name,setName]=useState('');const [phone,setPhone]=useState('');const [busy,setBusy]=useState(false);const [error,setError]=useState('');
  const sending=useRef(false);
  const {step,recipients,executiveNotificationPhone,notificationPhone,run,watchId}=draft;
  const update=(values:Partial<Draft>)=>setDraft(current=>({...current,...values}));
  useEffect(()=>{try{sessionStorage.setItem(storageKey(organizationId,senderId),JSON.stringify({...draft,savedAt:Date.now()}));}catch{}},[draft,organizationId,senderId]);
  useEffect(()=>{
    if(!connected){setContactsLoading(false);return;}
    let active=true;
    const fetchContacts=()=>api<{contacts:WhatsAppContact[];error?:string|null}>(contactsPath).then(value=>{if(active){setContacts(value.contacts);setContactsLoading(false);setContactsError(value.error||'');}}).catch(error=>{if(active){setContactsLoading(false);setContactsError(errorMessage(error));}});
    void fetchContacts();
    api('simple/contacts/refresh','POST',senderId?{accountId:senderId}:undefined).catch(error=>{if(active)setContactsError(errorMessage(error));});
    const timer=setInterval(fetchContacts,4000);
    return()=>{active=false;clearInterval(timer);};
  },[connected,contactsPath,senderId]);
  async function refreshContacts(){
    setContactsError('');
    try{await api('simple/contacts/refresh','POST',senderId?{accountId:senderId}:undefined);const value=await api<{contacts:WhatsAppContact[];error?:string|null}>(contactsPath);setContacts(value.contacts);setContactsError(value.error||'');}catch(error){setContactsError(errorMessage(error));}
  }
  useEffect(()=>{
    if(!watchId||busy||terminal(run))return;
    let active=true,refreshing=false;
    const refresh=async()=>{
      if(refreshing)return;refreshing=true;
      try{
        const result=await readTest(watchId);
        if(active&&result){update({run:result,step:'progress'});setError('');}
        else if(active)setError('No test status is available yet. Keep this window open while we check.');
      }catch{if(active)setError('Test status is temporarily unavailable. Your test may still be sending; we will keep checking.');}
      finally{refreshing=false;}
    };
    void refresh();const timer=setInterval(refresh,1000);
    return()=>{active=false;clearInterval(timer);};
  },[watchId,busy,run?.status]);
  function addRecipient(){
    try{
      const normalized=normalizePhone(phone);
      if(recipients.some(person=>person.phone===normalized))throw new Error('This number is already selected.');
      if(recipients.length>=10)throw new Error('Choose up to 10 test recipients.');
      const next=[...recipients,{name:name.replace(/[\r\n]+/g,' ').trim()||contacts.find(person=>person.phone===normalized)?.name||normalized,phone:normalized}];
      update({recipients:next});setName('');setPhone('');setError('');return next;
    }catch(error){setError(errorMessage(error));return null;}
  }
  function toggle(person:WhatsAppContact){
    setError('');
    if(recipients.some(recipient=>recipient.phone===person.phone)){update({recipients:recipients.filter(recipient=>recipient.phone!==person.phone)});return;}
    if(recipients.length>=10){setError('Choose up to 10 test recipients.');return;}
    update({recipients:[...recipients,person]});
  }
  async function send(event:React.FormEvent){
    event.preventDefault();if(sending.current)return;setError('');
    if(step==='recipients'){
      const selected=phone.trim()?addRecipient():recipients;
      if(!selected?.length){if(selected)setError('Choose at least one test recipient.');return;}
      update({step:'executive'});return;
    }
    try{
      if(step==='executive'){update({executiveNotificationPhone:normalizeDestination(executiveNotificationPhone),step:'owner'});return;}
      const owner=normalizeDestination(notificationPhone),executive=normalizeDestination(executiveNotificationPhone);
      if(!connected)throw new Error('Connect WhatsApp before sending a test.');
      if(!workerRunning)throw new Error(workerMessage||'The WhatsApp connection service is offline. Try again when it restarts.');
      sending.current=true;setBusy(true);update({notificationPhone:owner,executiveNotificationPhone:executive,step:'progress',watchId:draft.requestId});
      try{
        const result=await api<TestFlow>('simple/test-flow','POST',{requestId:draft.requestId,...(senderId?{senderId}:{}),recipients:recipients.map(({name,phone})=>({name,phone})),executiveNotificationPhone:executive,notificationPhone:owner});
        update({run:result,watchId:result.id});
      }catch(error){
        try{
          const existing=await readTest(draft.requestId);
          if(existing)update({run:existing,watchId:existing.id});
          else{update({step:'owner',watchId:null});setError(errorMessage(error));}
        }catch{update({watchId:draft.requestId});setError('We could not confirm whether the test started. We will check its status without resending.');}
      }finally{sending.current=false;setBusy(false);}
    }catch(error){setError(errorMessage(error));}
  }
  const title=step==='progress'?'Test lead flow':step==='recipients'?'Who should receive the test lead?':step==='executive'?'Executive test notification':'Your test notification';
  const people=whatsAppContactOptions(contacts,search,contactFilter);
  const close=()=>{if(!busy)onClose();};
  const firstRecipient=recipients[0]?.name||'Recipient Name';
  return <Modal title={title} description={accountLabel?`Sending from ${accountLabel}`:'Try the WhatsApp flow without connecting a sheet.'} onClose={close}>
    {step==='progress'?<div className="simple-form simple-test-progress">
      {error&&<p role="alert" className="alert error">{error}</p>}
      <div aria-live="polite">
        {run?.status==='COMPLETED'?<p role="status" className="alert success"><Check size={18}/>Test completed. The sample lead and both notifications were accepted by WhatsApp.</p>:run?.status==='UNCERTAIN'?<p role="alert" className="alert error"><TriangleAlert size={18}/>A test message may have been sent. Check WhatsApp before starting another test.</p>:run?.status==='FAILED'?<p role="alert" className="alert error"><TriangleAlert size={18}/>The test stopped. {run.error||'Check the message status below.'}</p>:<p role="status" className="simple-share-note"><LoaderCircle size={17} className="spin"/>{busy?'Starting your test…':run?.status==='RUNNING'?'Sending the sample lead and notifications…':'Your test is queued. Waiting for WhatsApp…'}</p>}
        {run?.workerMessage&&<p role="status" className="alert info">{run.workerMessage}</p>}
        {run?.recipients.map((person,index)=><section className="simple-test-result" key={`${index}-${person.phone}`} aria-label={`Test result for ${person.name}`}>
          <h3>{person.name}<small>{isWhatsAppGroup(person.phone)?'WhatsApp group':person.phone}</small></h3>
          <TestStage label="Lead to recipient" phone={isWhatsAppGroup(person.phone)?person.name:person.phone} stage={person.lead}/>
          <TestStage label="Executive notification" phone={whatsappDestinationLabel(run.executiveNotificationPhone,contacts)} stage={person.executive}/>
          <TestStage label="Your notification" phone={whatsappDestinationLabel(run.notificationPhone,contacts)} stage={person.owner}/>
        </section>)}
      </div>
      <p className="simple-fine-print">Messages are marked [TEST]. This test checks WhatsApp sending; sheet updates and feedback need a connected sheet.</p>
      <div className="row simple-test-actions"><Button disabled={busy} onClick={close}>Close</Button>{terminal(run)&&<Button onClick={()=>{setDraft({...newDraft(),recipients,executiveNotificationPhone,notificationPhone});setError('');}}>Start another test</Button>}</div>
    </div>:!connected?<div className="simple-modal-empty"><MessageCircle size={36}/><h3>Connect WhatsApp first</h3><p>Link WhatsApp to send the test lead and notifications. You can test without a Google Sheet.</p><Link href="/whatsapp" className="btn primary" onClick={onClose}>Connect WhatsApp<ArrowRight size={16}/></Link></div>:<form className="simple-form" onSubmit={send}>
      <p className="simple-test-steps" aria-label="Test setup steps">1. Recipients <ArrowRight size={13}/> 2. Executive <ArrowRight size={13}/> 3. You</p>
      {error&&<p role="alert" className="alert error">{error}</p>}
      {contactsError&&<p role="status" className="alert info">{contactsError}</p>}
      {step==='recipients'?<>
        {onChooseAccount&&<Button type="button" onClick={onChooseAccount}>Change WhatsApp account</Button>}
        <p className="simple-share-note">Choose up to 10 contacts or groups. Each receives one sample lead, followed by a notification to the executive destination and then to yours.</p>
        <div className="simple-recipient-search"><input aria-label="Search test contacts and groups" placeholder="Search contacts and groups" value={search} onChange={event=>setSearch(event.target.value)}/><Button type="button" variant="ghost" aria-label="Refresh test contacts and groups" onClick={refreshContacts}><RefreshCw size={16}/></Button></div>
        <WhatsAppContactFilters contacts={contacts} value={contactFilter} onChange={setContactFilter} label="Test recipient contact types"/>
        <div className="simple-contact-list">{contactsLoading?<p>Loading WhatsApp contacts and groups…</p>:people.length?people.map(person=><label key={person.phone} className={`simple-contact simple-contact-choice ${recipients.some(recipient=>recipient.phone===person.phone)?'selected':''}`}><input type="checkbox" checked={recipients.some(recipient=>recipient.phone===person.phone)} disabled={recipients.length>=10&&!recipients.some(recipient=>recipient.phone===person.phone)} onChange={()=>toggle(person)}/><span className="simple-contact-details"><strong>{person.name}</strong><small>{isWhatsAppGroup(person.phone)?'WhatsApp group':person.phone}</small></span></label>):<p>{search?'No matching contacts or groups.':'Refresh to load your WhatsApp contacts and groups, or add a phone number below.'}</p>}</div>
        <div className="simple-add-number"><h3>Add a test recipient</h3><div><input aria-label="Test recipient name" maxLength={100} placeholder="Name (optional)" value={name} onChange={event=>setName(event.target.value)}/><input aria-label="Test recipient phone number" type="tel" maxLength={40} placeholder="+91 phone number" value={phone} onChange={event=>setPhone(event.target.value)}/><Button type="button" disabled={!phone.trim()||recipients.length>=10} onClick={addRecipient}><Plus size={16}/>Add recipient</Button></div></div>
        {recipients.length>0&&<div className="simple-test-selected" aria-label="Selected test recipients">{recipients.map(person=><div key={person.phone}><span><strong>{person.name}</strong><small>{isWhatsAppGroup(person.phone)?'WhatsApp group':person.phone}</small></span><Button type="button" variant="ghost" aria-label={`Remove ${person.name}`} onClick={()=>toggle(person)}><X size={16}/></Button></div>)}</div>}
        <Button type="submit" variant="primary" disabled={!recipients.length&&!phone.trim()}>Next: executive number<ArrowRight size={17}/></Button>
      </>:step==='executive'?<>
        <p className="simple-share-note">The executive destination receives a notification after each test lead. Choose a contact or group; you can use the same destination for every role.</p>
        <WhatsAppDestinationPicker key="executive" label="Executive WhatsApp contact or group" inputLabel="Executive WhatsApp number" contacts={contacts} loading={contactsLoading} value={executiveNotificationPhone} onChange={value=>update({executiveNotificationPhone:value})} required onRefresh={refreshContacts}/>
        <p className="simple-test-preview">[TEST] New lead (SmartLead Test Lead) shared to ({firstRecipient}).</p>
        <div className="row"><Button type="button" onClick={()=>{update({step:'recipients'});setError('');}}><ArrowLeft size={16}/>Back</Button><Button type="submit" variant="primary">Next: your number<ArrowRight size={17}/></Button></div>
      </>:<>
        <p className="simple-share-note">Your confirmation arrives after the executive notification. All messages are marked [TEST].</p>
        <WhatsAppDestinationPicker key="owner" label="Your WhatsApp contact or group" inputLabel="Your WhatsApp number" contacts={contacts} loading={contactsLoading} value={notificationPhone} onChange={value=>update({notificationPhone:value})} required onRefresh={refreshContacts}/>
        <div className="simple-test-preview"><strong>Sample lead</strong><p>SmartLead Test Lead · 0000000000<br/>Project: SmartLead Test · City: Test City</p></div>
        <p className="simple-test-preview">[TEST] New lead (SmartLead Test Lead, 0000000000) shared to ({firstRecipient}) and executive also updated.</p>
        <p className="simple-fine-print">{recipients.length} recipient{recipients.length===1?'':'s'} · {recipients.length*3} test messages. The test sends through your linked WhatsApp. No sheet is required.</p>
        {!workerRunning&&<p role="status" className="alert info">{workerMessage||'The WhatsApp connection service is offline. Try again when it restarts.'}</p>}
        <div className="row"><Button type="button" onClick={()=>{update({step:'executive'});setError('');}}><ArrowLeft size={16}/>Back</Button><Button type="submit" variant="primary" busy={busy} disabled={!workerRunning}><Send size={16}/>Send test lead</Button></div>
      </>}
    </form>}
  </Modal>;
}

function TestStage({label,phone,stage}:{label:string;phone:string;stage:TestFlow['recipients'][number]['lead']}){
  const accepted=stage.status==='SUBMITTED',running=stage.status==='PROCESSING',failed=['FAILED','UNCERTAIN'].includes(stage.status);
  return <div className={`simple-test-stage ${accepted?'accepted':failed?'failed':''}`}>
    {accepted?<Check size={16}/>:running?<LoaderCircle size={16} className="spin"/>:failed?<TriangleAlert size={16}/>:<Circle size={16}/>}
    <div><strong>{label}</strong><small>{phone}</small><span>{accepted?'Accepted by WhatsApp':running?'Sending…':stage.status==='UNCERTAIN'?'Acceptance uncertain':failed?'Failed':'Waiting'}</span>{stage.error&&<p>{stage.error}</p>}</div>
  </div>;
}
