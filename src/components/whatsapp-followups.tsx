'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Check, CircleAlert, Eye, ListChecks, MessageCircle, Pause, Play, Plus, RefreshCw, Send, Trash2, Users } from 'lucide-react';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { FOLLOWUP_DEFAULT_COMPLETION, FOLLOWUP_DEFAULT_GREETING, FOLLOWUP_OPT_OUT_WORDS, type FollowupConfig, type FollowupConversation, type FollowupConversationDetail, type FollowupQuestion, type FollowupRule, type FollowupState, type WhatsAppAdContextDTO, type WhatsAppAdMetadata } from '@/lib/whatsapp-followup-shared';
import { isWhatsAppGroup, type WhatsAppContact } from '@/lib/simple-shared';
import { api, Button, Field, Modal, SearchInput, Select, dateTime } from './ui';
import { whatsappAccountLabel, type WhatsAppAccount } from './use-whatsapp-connection';
import { WhatsAppContactFilters, whatsAppContactOptions, type WhatsAppContactFilter } from './whatsapp-contact-options';
import { WhatsAppDestinationPicker } from './whatsapp-destination-picker';
import './whatsapp-followups.css';

type Props={accounts:WhatsAppAccount[];workerRunning:boolean;workerMessage?:string|null};
type DeleteTarget={kind:'rule';rule:FollowupRule}|{kind:'lead';lead:FollowupConversation;fromDetail?:boolean};
const message=(error:unknown)=>error instanceof Error?error.message:'Please try again.';
const questionStates:Record<FollowupConversation['status'],string>={ASKING:'Sending question',WAITING_ANSWER:'Waiting for answer',COMPLETED:'Questions complete',PAUSED:'Paused',OPTED_OUT:'Opted out',NEEDS_REVIEW:'Needs review'};
const sharingStates:Record<FollowupConversation['forwardStatus'],string>={NOT_READY:'Not shared yet',QUEUED:'Sharing queued',SUBMITTED:'Shared with recipient',FAILED:'Sharing failed',UNCERTAIN:'Sharing needs review'};
const stateClass=(value:string)=>value.toLowerCase().replaceAll('_','-');
const answeredCount=(conversation:FollowupConversation)=>conversation.answers.length;
const defaultConfig=(accountId=''):FollowupConfig=>({
  accountId,sharingAccountId:accountId,name:'',fallbackProject:'',triggerMessage:'',
  greeting:FOLLOWUP_DEFAULT_GREETING,
  completionMessage:FOLLOWUP_DEFAULT_COMPLETION,
  questions:[{id:crypto.randomUUID(),text:''}],sendTiming:'AFTER_ANSWERS',recipients:[],
  executiveNotificationPhone:null,notificationPhone:null,adMappings:[],reminderAfterMinutes:30,maxReminders:0,testMode:false,
});

function normalizeDestination(value:string){
  const trimmed=value.trim();
  if(!trimmed)return null;
  if(isWhatsAppGroup(trimmed))return trimmed;
  const number=parsePhoneNumberFromString(trimmed,'IN');
  if(!number?.isValid())throw new Error('Enter a valid WhatsApp number with its country code, or choose a group from the list.');
  return number.number;
}

export function WhatsAppFollowups({accounts,workerRunning,workerMessage}:Props){
  const [data,setData]=useState<FollowupState|null>(null);
  const [tab,setTab]=useState<'flows'|'leads'|'ads'>('flows');
  const [page,setPage]=useState(1);
  const [ruleFilter,setRuleFilter]=useState('');
  const [statusFilter,setStatusFilter]=useState('');
  const [search,setSearch]=useState('');
  const [error,setError]=useState('');
  const [loadError,setLoadError]=useState('');
  const [notice,setNotice]=useState('');
  const [loading,setLoading]=useState(false);
  const [changing,setChanging]=useState<string|null>(null);
  const [testChanging,setTestChanging]=useState<string|null>(null);
  const [editor,setEditor]=useState<FollowupRule|'new'|null>(null);
  const [selectedConversation,setSelectedConversation]=useState<string|null>(null);
  const [deleteTarget,setDeleteTarget]=useState<DeleteTarget|null>(null);
  const [deleteBusy,setDeleteBusy]=useState(false);
  const [deleteError,setDeleteError]=useState('');
  const deleting=useRef(false);
  const deletePanel=useRef<HTMLDivElement|null>(null);
  const generation=useRef(0);
  const request=useRef<AbortController|null>(null);
  const query=new URLSearchParams({page:String(page)});
  if(ruleFilter)query.set('ruleId',ruleFilter);
  if(statusFilter)query.set('status',statusFilter);
  const endpoint=`simple/whatsapp-followups?${query}`;
  const reload=useCallback(async(nextEndpoint?:string)=>{
    if(deleting.current)return;
    const version=++generation.current;
    request.current?.abort();
    const controller=new AbortController();request.current=controller;
    try{
      const result=await api<FollowupState>(nextEndpoint||endpoint,'GET',undefined,controller.signal);
      if(!controller.signal.aborted&&version===generation.current){setData(result);setLoadError('');}
    }catch(error){if(!controller.signal.aborted&&version===generation.current)setLoadError(message(error));}
    finally{if(version===generation.current)setLoading(false);}
  },[endpoint]);
  useEffect(()=>{
    let active=true;let timer:ReturnType<typeof setTimeout>;
    const tick=async()=>{await reload();if(active)timer=setTimeout(tick,5000);};
    setLoading(true);void tick();
    return()=>{active=false;clearTimeout(timer);generation.current++;request.current?.abort();};
  },[reload]);
  useEffect(()=>{
    if(!deleteTarget)return;
    const frame=requestAnimationFrame(()=>deletePanel.current?.querySelector<HTMLButtonElement>('[data-delete-cancel]')?.focus());
    return()=>cancelAnimationFrame(frame);
  },[deleteTarget]);

  async function toggleRule(rule:FollowupRule){
    if(changing||testChanging||deleting.current)return;
    setChanging(rule.id);setError('');setNotice('');
    try{
      await api(`simple/whatsapp-followups/${encodeURIComponent(rule.id)}/enabled`,'PUT',{enabled:!rule.enabled});
      await reload();
      setNotice(rule.enabled?'Follow-up paused. Existing conversations are held until you activate this flow again.':rule.testMode?'Follow-up activated in Test mode. Any new incoming direct message can start real greetings, questions, and lead sharing. Old chat history is not scanned.':'Follow-up activated. New leads start this flow when their ad’s automatic message matches.');
    }catch(error){setError(message(error));}finally{setChanging(null);}
  }

  async function toggleTestMode(rule:FollowupRule){
    if(changing||testChanging||deleting.current)return;
    const testMode=!rule.testMode;
    setTestChanging(rule.id);setError('');setNotice('');
    try{
      await api(`simple/whatsapp-followups/${encodeURIComponent(rule.id)}/test-mode`,'PUT',{testMode});
      setData(current=>current?{...current,rules:current.rules.map(item=>item.id===rule.id?{...item,testMode}:item)}:current);
      await reload();
      setNotice(testMode?`Test mode is on. New incoming direct messages can start real greetings, questions, and lead sharing.${rule.enabled?'':' This flow is still paused; activate it before testing.'}`:'Test mode is off. New leads require a matching ad automatic message. Its activation setting is unchanged.');
    }catch(error){setError(message(error));}finally{setTestChanging(null);}
  }

  function confirmDelete(target:DeleteTarget){
    if(changing||testChanging||deleting.current)return;
    setDeleteError('');setDeleteTarget(target);
    if(target.kind==='lead'&&target.fromDetail)setSelectedConversation(null);
  }
  function closeDelete(){
    if(deleting.current)return;
    if(deleteTarget?.kind==='lead'&&deleteTarget.fromDetail)setSelectedConversation(deleteTarget.lead.id);
    setDeleteTarget(null);setDeleteError('');
  }
  async function remove(){
    if(!deleteTarget||deleting.current)return;
    const target=deleteTarget;
    deleting.current=true;setDeleteBusy(true);setDeleteError('');setNotice('');
    generation.current++;request.current?.abort();
    try{
      const path=target.kind==='rule'?encodeURIComponent(target.rule.id):`conversations/${encodeURIComponent(target.lead.id)}`;
      await api(`simple/whatsapp-followups/${path}`,'DELETE');
      generation.current++;request.current?.abort();
      setData(current=>current?{...current,rules:target.kind==='rule'?current.rules.filter(rule=>rule.id!==target.rule.id):current.rules,conversations:current.conversations.filter(lead=>target.kind==='rule'?lead.ruleId!==target.rule.id:lead.id!==target.lead.id)}:current);
      const nextFilter=target.kind==='rule'&&ruleFilter===target.rule.id?'':ruleFilter;
      setRuleFilter(nextFilter);setPage(1);setSearch('');setDeleteTarget(null);setSelectedConversation(null);
      if(target.kind==='rule'&&typeof editor==='object'&&editor?.id===target.rule.id)setEditor(null);
      const params=new URLSearchParams({page:'1'});if(nextFilter)params.set('ruleId',nextFilter);if(statusFilter)params.set('status',statusFilter);
      deleting.current=false;
      await reload(`simple/whatsapp-followups?${params}`);
      setNotice(target.kind==='rule'?'Follow-up and its incoming leads deleted. Pending messages stopped.':'Lead deleted. Pending follow-up messages stopped.');
    }catch(error){setDeleteError(message(error));}
    finally{deleting.current=false;setDeleteBusy(false);}
  }

  const conversations=(data?.conversations||[]).filter(conversation=>`${conversation.name} ${conversation.phone} ${conversation.project}`.toLowerCase().includes(search.trim().toLowerCase()));
  return <section className="whatsapp-followups">
    <div className="wf-heading">
      <div><Link className="simple-back" href="/dashboard"><ArrowLeft size={15}/>Dashboard</Link><h1>WhatsApp lead follow-ups</h1><p>Share incoming leads immediately, or collect their answers before sharing with your team.</p></div>
      <Button variant="primary" disabled={!data||!accounts.length||deleteBusy} onClick={()=>{setNotice('');setEditor('new');}}><Plus size={17}/>Create follow-up</Button>
    </div>
    <div className="wf-explainer" aria-label="How WhatsApp follow-ups work"><span><MessageCircle size={16}/>Match ad automatic message</span><ArrowRight size={14}/><span><ListChecks size={16}/>Share immediately or collect answers</span><ArrowRight size={14}/><span><Send size={15}/>Share with your team</span></div>
    <p className="wf-note">Use multiple ad follow-ups on the same WhatsApp number. With Test mode off, a new lead starts only the active flow matching the ad’s automatic message; unmatched leads receive no follow-up. With Test mode on, any new incoming direct message can start a real follow-up. Old chat history and groups are not contacted.</p>
    {!workerRunning&&<p role="status" className="alert info">{workerMessage||'The WhatsApp connection service is offline. Automation resumes when the service is ready.'}</p>}
    {error&&<p role="alert" className="alert error">{error}</p>}
    {loadError&&<p role="alert" className="alert error">{loadError}</p>}
    {notice&&<p role="status" className="alert success">{notice}</p>}
    {!accounts.length?<div className="wf-empty"><MessageCircle size={36}/><h2>Connect a WhatsApp account first</h2><p>Link the account that receives your Meta or Instagram ad enquiries, then create its greeting and question sequence.</p><Link className="btn primary" href="/whatsapp">Connect WhatsApp<ArrowRight size={16}/></Link></div>:!data?<p className="simple-loading">Loading follow-ups…</p>:<>
      <div className="wf-tabs"><div><Button aria-pressed={tab==='flows'} onClick={()=>setTab('flows')}>Follow-up flows<span>{data.rules.length}</span></Button><Button aria-pressed={tab==='leads'} onClick={()=>setTab('leads')}>Incoming leads<span>{data.summary.total}</span></Button><Button aria-pressed={tab==='ads'} onClick={()=>setTab('ads')}>Ad enquiries</Button></div>{tab!=='ads'&&<Button variant="ghost" busy={loading} aria-label="Refresh follow-ups" onClick={()=>{setLoading(true);void reload();}}><RefreshCw size={15}/>Refresh</Button>}</div>
      {tab==='flows'?data.rules.length?<>
        <div className="wf-rules">{data.rules.map(rule=>{
          const account=accounts.find(account=>account.id===rule.accountId);
          const sharingAccount=accounts.find(account=>account.id===(rule.sharingAccountId||rule.accountId));
          const ready=account?.status==='CONNECTED'&&sharingAccount?.status==='CONNECTED';
          return <article key={rule.id} className="wf-card">
            <div className="wf-card-top"><div className="wf-card-icon"><ListChecks size={23}/></div><div className="wf-card-title"><h2>{rule.name}</h2><p><MessageCircle size={13}/>Receives and follows up: {account?whatsappAccountLabel(account):'Account unavailable'}</p><p><Send size={13}/>Shares and notifies: {sharingAccount?whatsappAccountLabel(sharingAccount):'Account unavailable'}</p></div><span className={`wf-state ${rule.enabled&&ready?'active':''}`}>{rule.enabled?ready?'Active':'Waiting for account':'Paused'}</span></div>
            <div className="wf-card-facts"><div><small>Questions</small><strong>{rule.sendTiming==='IMMEDIATE'?'Not needed':`${rule.questions.length} · one at a time`}</strong></div><div><small>Share the lead</small><strong>{rule.sendTiming==='IMMEDIATE'?'Immediately':'After all answers'}</strong></div><div><small>Project fallback</small><strong>{rule.fallbackProject}</strong></div><div><small>New leads</small><strong>{rule.conversationCount}</strong></div></div>
            <div className="wf-trigger"><strong>Ad automatic message to match</strong><p>{rule.triggerMessage||'Add the ad’s automatic message before activating this flow.'}</p></div>
            <p className="wf-card-copy">{rule.recipients.map(recipient=>`${recipient.name} (${recipient.leadCount} ${recipient.leadCount===1?'lead':'leads'})`).join(' → ')}{rule.recipients.length>1?' → repeat':''}</p>
            <div className={`wf-test-mode ${rule.testMode?'enabled':''}`}>
              <div className="wf-test-mode-heading"><strong>Test mode <span>{rule.testMode?'ON':'OFF'}</span></strong><button type="button" className="wf-test-switch" role="switch" aria-label="Test mode" aria-checked={!!rule.testMode} aria-describedby={`followup-test-mode-${rule.id}`} aria-busy={testChanging===rule.id} disabled={!!changing||!!testChanging||deleteBusy} onClick={()=>void toggleTestMode(rule)}><span/></button></div>
              <p id={`followup-test-mode-${rule.id}`}>{rule.testMode?rule.sendTiming==='IMMEDIATE'?'On shares new incoming direct messages with your team immediately. No questions are asked.':'On starts real greetings, questions, and lead sharing for any new incoming direct message.':'Off starts only new leads with a matching ad automatic message.'}</p>
              <small>{rule.enabled?'Flow activation stays separate from this switch.':'This flow is paused. Activate it before testing; this switch does not activate it.'}</small>
            </div>
            {!ready&&<p className="wf-card-copy">Connect both selected accounts to activate follow-ups and lead sharing.</p>}
            <div className="wf-card-actions"><Button disabled={!!changing||!!testChanging||deleteBusy} onClick={()=>{setNotice('');setEditor(rule);}}>Edit follow-up</Button><Button variant={rule.enabled?'secondary':'primary'} busy={changing===rule.id} disabled={!!changing||!!testChanging||deleteBusy||!rule.enabled&&(!ready||!workerRunning)} onClick={()=>void toggleRule(rule)}>{rule.enabled?<Pause size={15}/>:<Play size={15}/>} {rule.enabled?'Pause follow-up':'Activate follow-up'}</Button><Button variant="ghost" onClick={()=>{setRuleFilter(rule.id);setPage(1);setTab('leads');}}>View leads<ArrowRight size={14}/></Button><Button variant="danger" disabled={!!changing||!!testChanging||deleteBusy} aria-label={`Delete follow-up ${rule.name}`} onClick={()=>confirmDelete({kind:'rule',rule})}><Trash2 size={15}/>Delete follow-up</Button></div>
          </article>;
        })}</div>
        <p className="wf-note">Create another flow on the same account for each ad’s unique automatic message.</p>
      </>:<div className="wf-empty"><ListChecks size={36}/><h2>Create your first follow-up</h2><p>Choose an account and share leads immediately, or add questions to collect answers first. Select the lead recipients, then activate your saved flow.</p><Button variant="primary" onClick={()=>setEditor('new')}><Plus size={16}/>Create follow-up</Button></div>:tab==='ads'?<AdEnquiries accounts={accounts}/>:<>
        <div className="wf-summary" aria-label="Lead follow-up overview"><span><strong>{data.summary.total}</strong> leads</span><span><strong>{data.summary.waiting}</strong> waiting for answers</span><span><strong>{data.summary.completed}</strong> complete</span><span><strong>{data.summary.needsReview}</strong> need review</span></div>
        <div className="wf-toolbar"><SearchInput value={search} onChange={setSearch} placeholder="Search this page by name, phone or project"/><Select aria-label="Filter leads by follow-up flow" value={ruleFilter} onChange={event=>{setRuleFilter(event.target.value);setPage(1);setSearch('');}}><option value="">All follow-up flows</option>{data.rules.map(rule=><option key={rule.id} value={rule.id}>{rule.name}</option>)}</Select><Select aria-label="Filter leads by question status" value={statusFilter} onChange={event=>{setStatusFilter(event.target.value);setPage(1);setSearch('');}}><option value="">All question statuses</option>{Object.entries(questionStates).map(([status,title])=><option key={status} value={status}>{title}</option>)}</Select></div>
        {!conversations.length?<div className="wf-empty"><MessageCircle size={34}/><h2>{search||ruleFilter||statusFilter?'No matching leads':'Waiting for new enquiries'}</h2><p>{search||ruleFilter||statusFilter?'Try another search or filter.':'Activate a flow, then receive an ad enquiry or send a new direct message to its account while Test mode is on.'}</p></div>:<div className="wf-lead-list">{conversations.map(conversation=><article className="wf-lead" key={conversation.id}>
          <div><strong>{conversation.name}</strong><small>{conversation.phone}</small></div><div><strong>{conversation.project}</strong><small>{conversation.ruleName} · {dateTime(conversation.startedAt)}</small></div><div><span className={`wf-state ${stateClass(conversation.status)}`}>{conversation.status==='COMPLETED'&&!conversation.questions.length?'No questions needed':questionStates[conversation.status]}</span><small>{conversation.questions.length?`${answeredCount(conversation)} / ${conversation.questions.length} answers · `:''}{sharingStates[conversation.forwardStatus]}</small></div><div className="wf-lead-actions"><Button disabled={deleteBusy} onClick={()=>setSelectedConversation(conversation.id)}><Eye size={14}/>View lead</Button><Button variant="danger" disabled={!!changing||!!testChanging||deleteBusy} aria-label={`Delete lead ${conversation.name} (${conversation.phone})`} onClick={()=>confirmDelete({kind:'lead',lead:conversation})}><Trash2 size={14}/>Delete lead</Button></div>
        </article>)}</div>}
        {(data.total>data.pageSize||page>1)&&<div className="wf-pagination"><span>Page {data.page} of {Math.max(1,Math.ceil(data.total/data.pageSize))} · {data.total} leads</span><div className="row"><Button disabled={page<=1||loading} onClick={()=>{setPage(value=>value-1);setSearch('');}}>Previous</Button><Button disabled={page*data.pageSize>=data.total||loading} onClick={()=>{setPage(value=>value+1);setSearch('');}}>Next</Button></div></div>}
      </>}
    </>}
    {editor&&<RuleEditor key={typeof editor==='string'?'new':editor.id} rule={typeof editor==='string'?null:editor} accounts={accounts} onClose={()=>setEditor(null)} onSaved={async()=>{const isNew=editor==='new';setEditor(null);await reload();setNotice(isNew?'Follow-up saved paused. Activate it when you are ready to handle matching ad enquiries.':'Follow-up saved. New leads use the updated setup; existing conversations keep their current questions.');}}/>}
    {selectedConversation&&<ConversationDetail accounts={accounts} id={selectedConversation} onClose={()=>setSelectedConversation(null)} onChanged={reload} onDelete={lead=>confirmDelete({kind:'lead',lead,fromDetail:true})}/>}
    {deleteTarget&&<Modal title={deleteTarget.kind==='rule'?'Delete follow-up?':'Delete lead?'} description={deleteTarget.kind==='rule'?deleteTarget.rule.name:`${deleteTarget.lead.name} · ${deleteTarget.lead.phone}`} onClose={closeDelete}>
      <div className="whatsapp-followups wf-delete" ref={deletePanel}>
        <p>{deleteTarget.kind==='rule'?'This permanently removes this follow-up, its incoming leads, answers, and recorded message history. Pending follow-up messages will stop.':'This permanently removes this lead, their answers, and recorded message history. Pending follow-up messages for this lead will stop.'}</p>
        <p>{deleteTarget.kind==='rule'?'This cannot be undone. Messages already sent in WhatsApp remain in those chats.':deleteTarget.lead.status==='OPTED_OUT'?'Their opt-out will remain in place.':'A future new enquiry can start a fresh follow-up.'}</p>
        {deleteError&&<p role="alert" className="alert error">{deleteError}</p>}
        <div className="wf-delete-actions"><Button autoFocus data-delete-cancel disabled={deleteBusy} onClick={closeDelete}>Cancel</Button><Button variant="danger" busy={deleteBusy} onClick={()=>void remove()}><Trash2 size={15}/>{deleteTarget.kind==='rule'?'Delete follow-up':'Delete lead'}</Button></div>
      </div>
    </Modal>}
  </section>;
}

function useContacts(accountId:string,connected:boolean){
  const [contacts,setContacts]=useState<WhatsAppContact[]>([]);
  const [contactsAccount,setContactsAccount]=useState('');
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState('');
  const generation=useRef(0);
  useEffect(()=>{
    const version=++generation.current;
    setContactsAccount(accountId);setContacts([]);setError('');setLoading(connected);
    if(!accountId||!connected)return;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    const read=async()=>{
      try{
        const result=await api<{contacts:WhatsAppContact[];error?:string|null}>(`simple/contacts?accountId=${encodeURIComponent(accountId)}`,'GET',undefined,controller.signal);
        if(!controller.signal.aborted&&generation.current===version){setContacts(result.contacts);setError(result.error||'');setLoading(false);}
      }catch(error){if(!controller.signal.aborted&&generation.current===version){setError(message(error));setLoading(false);}}
      if(!controller.signal.aborted&&generation.current===version)timer=setTimeout(read,4000);
    };
    void read();
    void api('simple/contacts/refresh','POST',{accountId},controller.signal).catch(error=>{if(!controller.signal.aborted&&generation.current===version)setError(message(error));});
    return()=>{controller.abort();clearTimeout(timer);generation.current++;};
  },[accountId,connected]);
  const refresh=async()=>{
    if(!accountId||!connected)return;
    const version=generation.current;setError('');
    try{
      await api('simple/contacts/refresh','POST',{accountId});
      const result=await api<{contacts:WhatsAppContact[];error?:string|null}>(`simple/contacts?accountId=${encodeURIComponent(accountId)}`);
      if(generation.current===version){setContacts(result.contacts);setError(result.error||'');}
    }catch(error){if(generation.current===version)setError(message(error));}
  };
  return {contacts:contactsAccount===accountId?contacts:[],loading,error,refresh};
}

function RuleEditor({rule,accounts,onClose,onSaved}:{rule:FollowupRule|null;accounts:WhatsAppAccount[];onClose:()=>void;onSaved:()=>Promise<void>}){
  const [draft,setDraft]=useState<FollowupConfig>(()=>rule?{
    accountId:rule.accountId,sharingAccountId:rule.sharingAccountId||rule.accountId,name:rule.name,fallbackProject:rule.fallbackProject,triggerMessage:rule.triggerMessage||'',greeting:rule.greeting,completionMessage:rule.completionMessage,
    questions:rule.questions.map(question=>({...question,...(question.options?{options:[...question.options]}:{})})),sendTiming:rule.sendTiming,recipients:rule.recipients.map(recipient=>({...recipient})),
    executiveNotificationPhone:rule.executiveNotificationPhone,notificationPhone:rule.notificationPhone,adMappings:rule.adMappings.map(mapping=>({...mapping})),reminderAfterMinutes:rule.reminderAfterMinutes,maxReminders:rule.maxReminders,testMode:rule.testMode??false,
  }:defaultConfig(accounts.length===1?accounts[0].id:''));
  const [step,setStep]=useState(0);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [search,setSearch]=useState('');
  const [filter,setFilter]=useState<WhatsAppContactFilter>('all');
  const [manualName,setManualName]=useState('');
  const [manualPhone,setManualPhone]=useState('');
  const account=accounts.find(account=>account.id===draft.accountId);
  const connected=account?.status==='CONNECTED';
  const sharingAccountId=draft.sharingAccountId||draft.accountId;
  const sharingAccount=accounts.find(account=>account.id===sharingAccountId);
  const sharingConnected=sharingAccount?.status==='CONNECTED';
  const contacts=useContacts(sharingAccountId,sharingConnected&&step>=2);
  const update=(values:Partial<FollowupConfig>)=>setDraft(current=>({...current,...values}));
  const available=[...contacts.contacts,...draft.recipients.filter(recipient=>!contacts.contacts.some(contact=>contact.phone===recipient.phone))];
  const people=whatsAppContactOptions(available,search,filter);
  const steps=[{id:0,title:'Flow'},...(draft.sendTiming==='AFTER_ANSWERS'?[{id:1,title:'Questions'}]:[]),{id:2,title:'Recipients'},{id:3,title:'Notifications'}];
  const stepPosition=steps.findIndex(item=>item.id===step);
  const nextStep=steps[stepPosition+1];

  function changeTiming(sendTiming:FollowupConfig['sendTiming']){
    update({sendTiming,...(sendTiming==='AFTER_ANSWERS'&&!draft.questions.length?{questions:[{id:crypto.randomUUID(),text:''}]}:{}),...(sendTiming==='AFTER_ANSWERS'&&!draft.greeting.trim()?{greeting:FOLLOWUP_DEFAULT_GREETING}:{})});setError('');
  }

  function clearDestinationDraft(){setSearch('');setFilter('all');setManualName('');setManualPhone('');setError('');}
  function changeAccount(accountId:string){
    const sharingAccountId=!draft.sharingAccountId||draft.sharingAccountId===draft.accountId?accountId:draft.sharingAccountId;
    const changed=sharingAccountId!==(draft.sharingAccountId||draft.accountId);
    update({accountId,sharingAccountId,...(changed?{recipients:[],executiveNotificationPhone:null,notificationPhone:null}:{})});
    if(changed)clearDestinationDraft();else setError('');
  }
  function changeSharingAccount(sharingAccountId:string){
    if(sharingAccountId===(draft.sharingAccountId||draft.accountId))return;
    update({sharingAccountId,recipients:[],executiveNotificationPhone:null,notificationPhone:null});clearDestinationDraft();
  }
  function moveQuestion(index:number,offset:number){
    const questions=[...draft.questions];const target=index+offset;
    if(target<0||target>=questions.length)return;
    [questions[index],questions[target]]=[questions[target],questions[index]];update({questions});
  }
  function updateQuestion(id:string,values:Partial<FollowupQuestion>){
    update({questions:draft.questions.map(question=>question.id===id?{...question,...values}:question)});
  }
  function changeAnswerType(id:string,multipleChoice:boolean){
    update({questions:draft.questions.map(question=>{
      if(question.id!==id)return question;
      const next={...question};
      if(multipleChoice)next.options=['',''];else delete next.options;
      return next;
    })});setError('');
  }
  function moveOption(question:FollowupQuestion,index:number,offset:number){
    const options=[...(question.options||[])],target=index+offset;
    if(target<0||target>=options.length)return;
    [options[index],options[target]]=[options[target],options[index]];updateQuestion(question.id,{options});
  }
  function toggleRecipient(person:WhatsAppContact){
    const selected=draft.recipients.some(recipient=>recipient.phone===person.phone);
    if(!selected&&draft.recipients.length>=100){setError('Choose up to 100 recipients.');return false;}
    if(!selected&&(person.phone===draft.executiveNotificationPhone||person.phone===draft.notificationPhone)){setError('This destination is selected for notifications. Choose a different lead recipient.');return false;}
    update({recipients:selected?draft.recipients.filter(recipient=>recipient.phone!==person.phone):[...draft.recipients,{name:person.name,phone:person.phone,leadCount:1}]});setError('');
    return true;
  }
  function addNumber(){
    try{
      const phone=normalizeDestination(manualPhone);
      if(!phone||isWhatsAppGroup(phone))throw new Error('Enter a valid phone number. Choose groups from the WhatsApp list.');
      if(draft.recipients.some(recipient=>recipient.phone===phone))throw new Error('This number is already selected.');
      if(toggleRecipient({name:manualName.trim()||contacts.contacts.find(contact=>contact.phone===phone)?.name||phone,phone})){setManualName('');setManualPhone('');}
    }catch(error){setError(message(error));}
  }
  function validateStep(){
    if(step===0){
      if(!draft.accountId)throw new Error('Choose the WhatsApp account that receives your ad enquiries.');
      if(!draft.name.trim())throw new Error('Name this follow-up flow.');
      if(!draft.triggerMessage?.trim())throw new Error('Paste the unique automatic message sent by WhatsApp for this ad.');
      if(!draft.fallbackProject.trim())throw new Error('Enter a fallback project name for enquiries without a readable ad title.');
    }
    if(step===1&&draft.sendTiming==='AFTER_ANSWERS'){
      if(!draft.greeting.trim())throw new Error('Write the greeting that new leads should receive.');
      if(!draft.questions.length||draft.questions.some(question=>!question.text.trim()))throw new Error('Write each question before continuing.');
      draft.questions.forEach((question,index)=>{
        if(question.text.trim().length>(question.options?255:500))throw new Error(`Question ${index+1} must be ${question.options?255:500} characters or fewer.`);
        if(question.options){
          const options=question.options.map(option=>option.trim());
          if(options.length<2||options.length>12)throw new Error(`Add 2 to 12 options for question ${index+1}.`);
          if(options.some(option=>!option||option.length>100))throw new Error(`Write each option for question ${index+1} using 1 to 100 characters.`);
          if(new Set(options.map(option=>option.toLowerCase())).size!==options.length)throw new Error(`Each option for question ${index+1} must be different.`);
          if(options.some(option=>FOLLOWUP_OPT_OUT_WORDS.includes(option.toLowerCase().replace(/[.!?]+$/,'').trim())))throw new Error(`Replace the stop or opt-out wording in question ${index+1}'s options.`);
        }
      });
      if(draft.maxReminders&&(!Number.isInteger(draft.reminderAfterMinutes)||draft.reminderAfterMinutes<5||draft.reminderAfterMinutes>720))throw new Error('Choose a reminder delay from 5 to 720 minutes.');
    }
    if(step===2){
      if(!sharingAccountId||!sharingAccount)throw new Error('Choose the WhatsApp account that shares leads and notifications.');
      if(!draft.recipients.length)throw new Error('Choose at least one lead recipient.');
      if(draft.recipients.some(recipient=>!Number.isInteger(recipient.leadCount)||recipient.leadCount<1||recipient.leadCount>1000))throw new Error('Leads per turn must be a whole number from 1 to 1000.');
    }
  }
  async function submit(event:React.FormEvent){
    event.preventDefault();setError('');
    try{
      validateStep();
      if(nextStep){setStep(nextStep.id);return;}
      const executiveNotificationPhone=normalizeDestination(draft.executiveNotificationPhone||'');
      const notificationPhone=normalizeDestination(draft.notificationPhone||'');
      if(draft.recipients.some(recipient=>recipient.phone===executiveNotificationPhone||recipient.phone===notificationPhone))throw new Error('Choose notification destinations separately from the lead recipients.');
      const config:FollowupConfig={...draft,sharingAccountId,name:draft.name.trim(),fallbackProject:draft.fallbackProject.trim(),triggerMessage:draft.triggerMessage?.trim()||'',greeting:draft.sendTiming==='IMMEDIATE'?'':draft.greeting.trim(),completionMessage:draft.sendTiming==='IMMEDIATE'?'':draft.completionMessage.trim(),maxReminders:draft.sendTiming==='IMMEDIATE'?0:draft.maxReminders,reminderAfterMinutes:draft.sendTiming==='IMMEDIATE'?30:draft.reminderAfterMinutes,questions:draft.sendTiming==='IMMEDIATE'?[]:draft.questions.map(question=>({...question,text:question.text.trim(),...(question.options?{options:question.options.map(option=>option.trim())}:{})})),recipients:draft.recipients.map(recipient=>({...recipient,name:recipient.name.trim(),leadCount:Number(recipient.leadCount)})),adMappings:draft.adMappings.map(mapping=>({match:mapping.match.trim(),project:mapping.project.trim()})),executiveNotificationPhone,notificationPhone};
      // Test mode has its own action; an older editor must not overwrite another tab's switch.
      if(rule)delete config.testMode;
      setBusy(true);
      await api(rule?`simple/whatsapp-followups/${encodeURIComponent(rule.id)}`:'simple/whatsapp-followups',rule?'PUT':'POST',config);
      await onSaved();
    }catch(error){setError(message(error));}finally{setBusy(false);}
  }

  return <Modal title={rule?'Edit WhatsApp follow-up':'Create WhatsApp follow-up'} description={rule?'Changes apply to new leads. Existing conversations keep their current questions.':'New flows are saved paused. Activate the flow separately when ready.'} onClose={busy?()=>{}:onClose}>
    <div className="whatsapp-followups"><div className="wf-stepper" aria-label="Follow-up setup steps">{steps.map((item,index)=><span key={item.id} aria-current={step===item.id?'step':undefined}><b>{index+1}</b>{item.title}{index<steps.length-1&&<ArrowRight size={12}/>}</span>)}</div>
    <form className="wf-editor simple-form" onSubmit={submit}>
      {error&&<p role="alert" className="alert error">{error}</p>}
      {step===0?<>
        <Field label="Follow-up name"><input required autoFocus maxLength={100} placeholder="For example, Property ad enquiries" value={draft.name} onChange={event=>update({name:event.target.value})}/></Field>
        <Field label="Account that receives leads and asks questions" hint={rule?'The receiving account stays fixed for this flow. It receives ad enquiries and asks the follow-up questions.':'Choose the WhatsApp number used by your Meta ads. This account receives enquiries and asks the questions.'}><Select aria-label="Account that receives leads and asks questions" required disabled={!!rule} value={draft.accountId} onChange={event=>changeAccount(event.target.value)}><option value="">Choose a WhatsApp account</option>{accounts.map(account=><option key={account.id} value={account.id}>{whatsappAccountLabel(account)}{account.status!=='CONNECTED'?' · Not connected':''}</option>)}</Select></Field>
        <Field label="Ad automatic message to match" hint="Paste the exact automatic message sent from your WhatsApp to the client for this ad. Use a unique message for each flow on this account. Unmatched leads receive no follow-up."><textarea aria-label="Ad automatic message to match" required rows={4} maxLength={2000} placeholder="Thank you for your Stay booking At resort enquiry with Shubhkadam Resorts! 🌿 Please share your travel dates and number of guests." value={draft.triggerMessage||''} onChange={event=>update({triggerMessage:event.target.value})}/></Field>
        <p className="wf-note">Test mode {draft.testMode?'is on: any new incoming direct message can start this flow.':'is off: new leads require a matching ad automatic message. You can turn Test mode on from the saved flow’s card.'} Old chat history and groups never start a flow.</p>
        {account&&!connected&&<p role="status" className="alert info">This account is not connected. You can save the setup now and reconnect it before activating. <Link href="/whatsapp" className="inline-link">Manage WhatsApp accounts</Link></p>}
        <Field label="Fallback project name" hint="Used when the ad does not include a readable project name."><input required maxLength={120} placeholder="Project or client name" value={draft.fallbackProject} onChange={event=>update({fallbackProject:event.target.value})}/></Field>

        <h3>When should your team receive the lead?</h3><label className={`wf-choice ${draft.sendTiming==='AFTER_ANSWERS'?'selected':''}`}><input type="radio" name="send-timing" value="AFTER_ANSWERS" checked={draft.sendTiming==='AFTER_ANSWERS'} onChange={()=>changeTiming('AFTER_ANSWERS')}/><span><strong>After all questions are answered</strong><small>Send the name, project, phone number, and every question with its answer.</small></span></label><label className={`wf-choice ${draft.sendTiming==='IMMEDIATE'?'selected':''}`}><input type="radio" name="send-timing" value="IMMEDIATE" checked={draft.sendTiming==='IMMEDIATE'} onChange={()=>changeTiming('IMMEDIATE')}/><span><strong>Immediately when the lead arrives</strong><small>Share the name, project, and phone number as soon as the lead arrives. No questions are asked.</small></span></label>
      </>:step===1?<>
        <Field label="Greeting message" hint="Sent from the receiving account after a lead matches this flow. Use {name} for the WhatsApp contact name and {project} for the matched project."><textarea required rows={4} maxLength={2000} value={draft.greeting} onChange={event=>update({greeting:event.target.value})}/></Field>
        <div className="wf-question-list"><h3>Questions, in order</h3><p className="wf-note">The first question follows the greeting. Each next question waits for the lead’s answer.</p>{draft.questions.map((question,index)=><div className="wf-question" key={question.id}>
          <div className="wf-question-top"><strong>Question {index+1}</strong><div className="wf-icon-actions"><Button type="button" variant="ghost" aria-label={`Move question ${index+1} up`} disabled={index===0} onClick={()=>moveQuestion(index,-1)}><ArrowUp size={14}/></Button><Button type="button" variant="ghost" aria-label={`Move question ${index+1} down`} disabled={index===draft.questions.length-1} onClick={()=>moveQuestion(index,1)}><ArrowDown size={14}/></Button><Button type="button" variant="ghost" aria-label={`Remove question ${index+1}`} disabled={draft.questions.length===1} onClick={()=>update({questions:draft.questions.filter(item=>item.id!==question.id)})}><Trash2 size={14}/></Button></div></div>
          <textarea aria-label={`Question ${index+1}`} required maxLength={question.options?255:500} rows={2} placeholder="Write the question you want to ask" value={question.text} onChange={event=>updateQuestion(question.id,{text:event.target.value})}/>
          <Field label={`Answer type for question ${index+1}`}><Select aria-label={`Answer type for question ${index+1}`} value={question.options?'CHOICE':'TEXT'} onChange={event=>changeAnswerType(question.id,event.target.value==='CHOICE')}><option value="TEXT">Text answer</option><option value="CHOICE">Multiple choice</option></Select></Field>
          {question.options&&<>
            <p className="wf-note">Sent as a single-answer WhatsApp poll. The lead taps one option; the first valid answer is saved before the next question. They can also reply with an option’s exact text or number.</p>
            <div className="wf-options" role="group" aria-label={`Answer options for question ${index+1}`}>
              <div className="wf-options-heading"><strong>Answer options</strong><small>{question.options.length} / 12 · up to 100 characters each</small></div>
              {question.options.map((option,optionIndex)=><div className="wf-option" key={optionIndex}>
                <span className="wf-option-number" aria-hidden="true">{optionIndex+1}</span><input aria-label={`Option ${optionIndex+1} for question ${index+1}`} required maxLength={100} placeholder={`Option ${optionIndex+1}`} value={option} onChange={event=>updateQuestion(question.id,{options:question.options!.map((value,i)=>i===optionIndex?event.target.value:value)})}/>
                <div className="wf-icon-actions"><Button type="button" variant="ghost" aria-label={`Move option ${optionIndex+1} up for question ${index+1}`} disabled={optionIndex===0} onClick={()=>moveOption(question,optionIndex,-1)}><ArrowUp size={14}/></Button><Button type="button" variant="ghost" aria-label={`Move option ${optionIndex+1} down for question ${index+1}`} disabled={optionIndex===question.options!.length-1} onClick={()=>moveOption(question,optionIndex,1)}><ArrowDown size={14}/></Button><Button type="button" variant="ghost" aria-label={`Remove option ${optionIndex+1} for question ${index+1}`} disabled={question.options!.length<=2} onClick={()=>updateQuestion(question.id,{options:question.options!.filter((_,i)=>i!==optionIndex)})}><Trash2 size={14}/></Button></div>
              </div>)}
              <Button type="button" disabled={question.options.length>=12} onClick={()=>updateQuestion(question.id,{options:[...question.options!,'']})}><Plus size={14}/>Add option to question {index+1}</Button>
              <p className="wf-note">Use distinct answers. STOP and other opt-out phrases are reserved for ending follow-ups.</p>
            </div>
            <div className="wf-question-preview" role="group" aria-label={`Question ${index+1} preview`}><strong>WhatsApp poll preview · choose one</strong><p>{question.text.trim()||'Your question'}</p><ol>{question.options.map((option,optionIndex)=><li key={optionIndex}><span aria-hidden="true"/>{option.trim()||`Option ${optionIndex+1}`}</li>)}</ol></div>
          </>}
        </div>)}<Button type="button" disabled={draft.questions.length>=20} onClick={()=>update({questions:[...draft.questions,{id:crypto.randomUUID(),text:''}]})}><Plus size={15}/>Add question</Button></div>
        <Field label="Completion reply (optional)"><textarea maxLength={2000} rows={3} placeholder="Message after the final answer" value={draft.completionMessage} onChange={event=>update({completionMessage:event.target.value})}/></Field>

        <label className="wf-toggle"><input type="checkbox" checked={draft.maxReminders>0} onChange={event=>update({maxReminders:event.target.checked?1:0})}/><span>Remind the lead if they stop answering</span></label>
        {draft.maxReminders>0&&<div className="wf-two-fields"><Field label="Reminder delay in minutes"><input type="number" required min={5} max={720} step={1} value={draft.reminderAfterMinutes} onChange={event=>update({reminderAfterMinutes:Number(event.target.value)})}/></Field><Field label="Maximum reminders"><Select aria-label="Maximum reminders" value={draft.maxReminders} onChange={event=>update({maxReminders:Number(event.target.value) as 1|2})}><option value="1">1 reminder</option><option value="2">2 reminders</option></Select></Field></div>}
        <p className="wf-note">A STOP or opt-out reply stops automatic messages. Reminders stop after the configured limit and stay within the follow-up window.</p>
      </>:step===2?<>
        <Field label="Account that shares leads and notifications" hint="Choose the WhatsApp account that sends lead details to recipients and sends executive and owner notifications. It can be the same as the receiving account or a different account."><Select aria-label="Account that shares leads and notifications" required value={sharingAccountId} onChange={event=>changeSharingAccount(event.target.value)}><option value="">Choose a sharing account</option>{accounts.map(account=><option key={account.id} value={account.id}>{whatsappAccountLabel(account)}{account.status!=='CONNECTED'?' - Not connected':''}</option>)}</Select></Field>
        <h3>Who should receive these leads?</h3><p className="wf-note">Choose recipients in delivery order. Each contact or group receives their lead count before the order repeats.</p>
        {!sharingConnected&&<p role="status" className="alert info">Connect the sharing account to refresh its contacts and groups. You can save the setup now and connect both accounts before activating it. Saved recipients stay selected; you can also add a phone number.</p>}
        {contacts.error&&<p role="alert" className="alert info">{contacts.error}</p>}
        <div className="simple-recipient-search"><input aria-label="Search follow-up lead recipients" placeholder="Search contacts and groups" value={search} onChange={event=>setSearch(event.target.value)}/><Button type="button" variant="ghost" disabled={!sharingConnected} aria-label="Refresh follow-up contacts and groups" onClick={()=>void contacts.refresh()}><RefreshCw size={16}/></Button></div>
        <WhatsAppContactFilters contacts={available} value={filter} onChange={setFilter} label="Follow-up lead recipient contact types"/>
        <div className="simple-contact-list">{contacts.loading?<p>Loading contacts and groups…</p>:people.length?people.map(person=>{
          const index=draft.recipients.findIndex(recipient=>recipient.phone===person.phone);
          return <div className={`simple-contact ${index>=0?'selected':''}`} key={person.phone}><label className="simple-contact-choice"><input type="checkbox" checked={index>=0} onChange={()=>toggleRecipient(person)}/><span className="simple-contact-avatar">{isWhatsAppGroup(person.phone)?<Users size={17}/>:person.name[0]?.toUpperCase()||'#'}</span><span className="simple-contact-details"><strong>{person.name}</strong><small>{isWhatsAppGroup(person.phone)?'WhatsApp group':person.phone}</small></span>{index>=0&&<span className="simple-contact-order">{index+1}</span>}</label>{index>=0&&<label className="simple-recipient-count"><span>Leads / turn</span><input required type="number" min={1} max={1000} step={1} aria-label={`Leads per turn for ${person.name}`} value={draft.recipients[index].leadCount||''} onChange={event=>update({recipients:draft.recipients.map(recipient=>recipient.phone===person.phone?{...recipient,leadCount:Number(event.target.value)}:recipient)})}/></label>}</div>;
        }):<p>{search?'No matching contacts or groups.':'Refresh to load this account’s contacts and groups, or add a phone number.'}</p>}</div>
        <div className="simple-add-number"><h3>Add a phone number</h3><div><input aria-label="Follow-up recipient name" maxLength={100} placeholder="Name (optional)" value={manualName} onChange={event=>setManualName(event.target.value)}/><input aria-label="Follow-up recipient phone number" type="tel" maxLength={40} placeholder="+91 phone number" value={manualPhone} onChange={event=>setManualPhone(event.target.value)}/><Button type="button" disabled={!manualPhone.trim()||draft.recipients.length>=100} onClick={addNumber}><Plus size={15}/>Add</Button></div></div>
        {draft.recipients.length>0&&<div className="simple-selected-order"><strong>{draft.recipients.length} selected</strong><p>{draft.recipients.map(recipient=>`${recipient.name} (${recipient.leadCount||'…'} ${recipient.leadCount===1?'lead':'leads'})`).join(' → ')}{draft.recipients.length>1?' → repeat':''}</p></div>}
      </>:<>
        <WhatsAppDestinationPicker label="Executive follow-up notification recipient" inputLabel="Executive follow-up notification WhatsApp number" value={draft.executiveNotificationPhone||''} onChange={value=>update({executiveNotificationPhone:value||null})} contacts={contacts.contacts} excluded={draft.recipients.map(recipient=>recipient.phone)} loading={contacts.loading} disabled={busy} onRefresh={()=>void contacts.refresh()}/>
        <WhatsAppDestinationPicker label="Your follow-up notification recipient" inputLabel="Your follow-up notification WhatsApp number" value={draft.notificationPhone||''} onChange={value=>update({notificationPhone:value||null})} contacts={contacts.contacts} excluded={draft.recipients.map(recipient=>recipient.phone)} loading={contacts.loading} disabled={busy} onRefresh={()=>void contacts.refresh()}/>
        <p className="wf-note">Both notifications are optional and follow a successful lead handoff. They are sent from the sharing account selected in Recipients.</p>
        <div className="wf-review"><h3>Review your follow-up</h3><div className="wf-review-row"><span>Receives leads and asks questions</span><strong>{account?whatsappAccountLabel(account):'Not selected'}</strong></div><div className="wf-review-row"><span>Shares leads and notifications</span><strong>{sharingAccount?whatsappAccountLabel(sharingAccount):'Not selected'}</strong></div><div className="wf-review-row"><span>Test mode</span><strong>{draft.testMode?'On · any new direct message':'Off · matching ad automatic message'}</strong></div><div className="wf-review-row"><span>New lead name</span><strong>WhatsApp contact name</strong></div><div className="wf-review-row"><span>Questions</span><strong>{draft.sendTiming==='IMMEDIATE'?'Not needed':`${draft.questions.length}, in order${draft.questions.some(question=>question.options)?` · ${draft.questions.filter(question=>question.options).length} multiple choice`:''}`}</strong></div><div className="wf-review-row"><span>Share with the team</span><strong>{draft.sendTiming==='IMMEDIATE'?'Immediately':'After all answers'}</strong></div><div className="wf-review-row"><span>Reminders</span><strong>{draft.sendTiming==='AFTER_ANSWERS'&&draft.maxReminders?`${draft.maxReminders} maximum · ${draft.reminderAfterMinutes} minutes`:'Off'}</strong></div></div>
        <div className="wf-trigger"><strong>Ad automatic message to match</strong><p>{draft.triggerMessage}</p></div>
        <div className="wf-preview"><strong>Lead shared with your recipient</strong><pre>{`Hello, you got a new lead\nProject: ${draft.fallbackProject||'Ad project name'}\nName: WhatsApp contact name\nPhone: Lead’s WhatsApp number${draft.sendTiming==='AFTER_ANSWERS'?draft.questions.map((question,index)=>`\n\n${index+1}. ${question.text}\nLead’s answer`).join(''):''}`}</pre></div>
        {!rule&&<p className="wf-note">Saving creates a paused flow. Review it, then choose Activate follow-up to process matching ad enquiries.</p>}
      </>}
      <div className="wf-editor-actions"><Button type="button" disabled={busy} onClick={()=>{if(step===0)onClose();else{setError('');setStep(steps[stepPosition-1].id);}}}><ArrowLeft size={15}/>{step===0?'Cancel':'Back'}</Button><Button type="submit" variant="primary" busy={busy}>{!nextStep?<><Check size={16}/>Save follow-up</>:<>Next: {nextStep.title.toLowerCase()}<ArrowRight size={16}/></>}</Button></div>
    </form></div>
  </Modal>;
}

function safeAdLink(value?:string){
  if(!value)return null;
  try{const url=new URL(value);return ['http:','https:'].includes(url.protocol)&&!url.username&&!url.password?url.href:null;}catch{return null;}
}

const creativeStates:Record<WhatsAppAdContextDTO['status'],string>={PENDING:'Text extraction queued',PROCESSING:'Reading creative text',DONE:'Text extraction complete',UNAVAILABLE:'Text extraction unavailable',FAILED:'Text extraction failed'};
const purposeSources:Record<NonNullable<WhatsAppAdMetadata['purposeSource']>,string>={MAPPING:'Project mapping',TITLE:'Ad title',DESCRIPTION:'Ad description',IMAGE_TEXT:'Text read from creative'};
const captureSource=(value:string)=>value.replaceAll('_',' ').replaceAll('-',' ').toLowerCase();
function safeAdThumbnail(value?:string){
  return value&&value.length<=3_000_000&&/^data:image\/(?:jpeg|png);base64,[a-zA-Z0-9+/]+={0,2}$/.test(value)?value:null;
}

function AdCreative({ad,purpose,heading='Original ad'}:{ad:WhatsAppAdMetadata;purpose?:string|null;heading?:string}){
  const thumbnail=safeAdThumbnail(ad.thumbnail),identifiedPurpose=purpose?.trim()||ad.purpose?.trim();
  const evidence=ad.purposeSource==='TITLE'?ad.title:ad.purposeSource==='DESCRIPTION'?ad.body:ad.purposeSource==='IMAGE_TEXT'?ad.creativeText:null;
  const links=[{label:'View original ad',url:safeAdLink(ad.sourceUrl)},{label:'Open ad preview',url:safeAdLink(ad.previewUrl)},{label:'Open creative image',url:safeAdLink(ad.imageUrl)},{label:'Open source thumbnail',url:safeAdLink(ad.thumbnailUrl)}].filter((link,index,all)=>link.url&&all.findIndex(item=>item.url===link.url)===index);
  return <section className="wf-creative" aria-label={heading}>
    <h3>{heading}</h3>
    {thumbnail?<figure><img src={thumbnail} alt="Captured ad creative" className="wf-ad-image"/><figcaption>Thumbnail captured from WhatsApp</figcaption></figure>:<p className="wf-note">No captured thumbnail is available for this enquiry.</p>}
    {ad.title&&<div className="wf-creative-copy"><strong>Ad title</strong><p>{ad.title}</p></div>}
    {ad.body&&<div className="wf-creative-copy"><strong>Ad description</strong><p>{ad.body}</p></div>}
    <div className={`wf-purpose ${identifiedPurpose?'identified':''}`}><small>Enquiry purpose</small><strong>{identifiedPurpose||'Purpose not identified'}</strong>{identifiedPurpose&&ad.purposeSource&&<span>Identified from: {purposeSources[ad.purposeSource]}</span>}{identifiedPurpose&&evidence&&<blockquote>{evidence}</blockquote>}{!identifiedPurpose&&<p>The captured ad information has not identified the project or enquiry purpose.</p>}</div>
    {ad.creativeText&&<div className="wf-creative-copy"><strong>Text read from creative</strong><p>{ad.creativeText}</p></div>}
    {(ad.id||ad.sourceApp||ad.mediaType)&&<div className="wf-ad-provenance">{ad.id&&<span>Ad ID: {ad.id}</span>}{ad.sourceApp&&<span>Source app: {ad.sourceApp}</span>}{ad.mediaType&&<span>Creative type: {ad.mediaType.toLowerCase()}</span>}</div>}
    {!!links.length&&<div className="wf-ad-links">{links.map(link=><a key={link.url} className="inline-link" href={link.url!} target="_blank" rel="noreferrer noopener">{link.label}<ArrowRight size={14}/></a>)}</div>}
  </section>;
}

function AdEnquiries({accounts}:{accounts:WhatsAppAccount[]}){
  const [data,setData]=useState<{contexts:WhatsAppAdContextDTO[];total:number;page:number;pageSize:number}|null>(null);
  const [accountId,setAccountId]=useState(''),[page,setPage]=useState(1),[selected,setSelected]=useState<string|null>(null);
  const [error,setError]=useState(''),[loading,setLoading]=useState(false);
  const generation=useRef(0),request=useRef<AbortController|null>(null);
  const query=new URLSearchParams({page:String(page)});if(accountId)query.set('accountId',accountId);
  const endpoint=`simple/whatsapp-followups/ad-contexts?${query}`;
  const reload=useCallback(async()=>{
    const version=++generation.current;request.current?.abort();const controller=new AbortController();request.current=controller;
    try{const result=await api<{contexts:WhatsAppAdContextDTO[];total:number;page:number;pageSize:number}>(endpoint,'GET',undefined,controller.signal);if(!controller.signal.aborted&&version===generation.current){setData(result);setError('');}}
    catch(error){if(!controller.signal.aborted&&version===generation.current)setError(message(error));}
    finally{if(version===generation.current)setLoading(false);}
  },[endpoint]);
  useEffect(()=>{
    let active=true;let timer:ReturnType<typeof setTimeout>;
    const tick=async()=>{await reload();if(active)timer=setTimeout(tick,5000);};setData(null);setLoading(true);void tick();
    return()=>{active=false;generation.current++;request.current?.abort();clearTimeout(timer);};
  },[reload]);
  return <div className="wf-ad-enquiries">
    <div className="wf-ad-intro"><h2>Captured ad enquiries</h2><p>See the ad creative and enquiry purpose received by your WhatsApp accounts. Captures are visible even when follow-ups and Test mode are off. Viewing them does not activate replies or lead sharing.</p></div>
    <div className="wf-toolbar"><Select aria-label="Filter ad enquiries by WhatsApp account" value={accountId} onChange={event=>{setAccountId(event.target.value);setPage(1);}}><option value="">All WhatsApp accounts</option>{accounts.map(account=><option value={account.id} key={account.id}>{whatsappAccountLabel(account)}</option>)}</Select><Button variant="ghost" busy={loading} aria-label="Refresh ad enquiries" onClick={()=>{setLoading(true);void reload();}}><RefreshCw size={15}/>Refresh ad enquiries</Button>{data&&<span className="wf-note">{data.total} captured {data.total===1?'enquiry':'enquiries'}</span>}</div>
    {error&&<p role="alert" className="alert error">{error}</p>}
    {!data?<p className="simple-loading">{loading?'Loading captured ad enquiries…':'Captured ad enquiries could not be loaded.'}</p>:!data.contexts.length?<div className="wf-empty"><MessageCircle size={34}/><h2>No captured ad enquiries yet</h2><p>New WhatsApp ad references appear here when they arrive. Keep the receiving account connected to capture the creative; your flow can stay paused.</p></div>:<div className="wf-ad-list">{data.contexts.map(context=>{
      const account=accounts.find(account=>account.id===context.accountId),purpose=context.purpose||context.ad.purpose;
      return <article className="wf-ad-card" key={context.id}>
        <div className="wf-ad-card-top"><div><h3>{context.ad.title||'Ad creative received'}</h3><p>{context.name||context.phone}{context.name?` · ${context.phone}`:''}</p></div><span className={`wf-state ${stateClass(context.status)}`}>{creativeStates[context.status]}</span></div>
        <div className="wf-ad-card-purpose"><small>{context.ad.purposeSource==='MAPPING'?'Mapped project / enquiry purpose':'Enquiry purpose'}</small><strong>{purpose||'Purpose not identified'}</strong>{purpose&&context.ad.purposeSource&&<span>From: {purposeSources[context.ad.purposeSource]}</span>}</div>
        <dl className="wf-ad-card-facts"><div><dt>Receiving account</dt><dd>{account?whatsappAccountLabel(account):'Account unavailable'}</dd></div><div><dt>Captured from</dt><dd>{captureSource(context.sourceKind)}{context.ad.sourceApp?` · ${context.ad.sourceApp}`:''}</dd></div><div><dt>Received</dt><dd>{dateTime(context.receivedAt)}</dd></div></dl>
        {context.error&&<p className="wf-ad-error">{context.error}</p>}<Button onClick={()=>setSelected(context.id)}><Eye size={14}/>View creative</Button>
      </article>;
    })}</div>}
    {data&&(data.total>data.pageSize||page>1)&&<div className="wf-pagination"><span>Page {data.page} of {Math.max(1,Math.ceil(data.total/data.pageSize))}</span><div className="row"><Button disabled={page<=1||loading} onClick={()=>setPage(value=>value-1)}>Previous</Button><Button disabled={page*data.pageSize>=data.total||loading} onClick={()=>setPage(value=>value+1)}>Next</Button></div></div>}
    {selected&&<AdContextDetail key={selected} id={selected} accounts={accounts} onClose={()=>setSelected(null)}/>}
  </div>;
}

function AdContextDetail({id,accounts,onClose}:{id:string;accounts:WhatsAppAccount[];onClose:()=>void}){
  const [detail,setDetail]=useState<WhatsAppAdContextDTO|null>(null),[error,setError]=useState(''),[loading,setLoading]=useState(false);
  const generation=useRef(0),request=useRef<AbortController|null>(null);
  const refresh=useCallback(async()=>{
    const version=++generation.current;request.current?.abort();const controller=new AbortController();request.current=controller;
    try{const result=await api<WhatsAppAdContextDTO>(`simple/whatsapp-followups/ad-contexts/${encodeURIComponent(id)}`,'GET',undefined,controller.signal);if(!controller.signal.aborted&&version===generation.current){setDetail(result);setError('');}}
    catch(error){if(!controller.signal.aborted&&version===generation.current)setError(message(error));}
    finally{if(version===generation.current)setLoading(false);}
  },[id]);
  useEffect(()=>{
    let active=true;let timer:ReturnType<typeof setTimeout>;
    const tick=async()=>{await refresh();if(active)timer=setTimeout(tick,5000);};setLoading(true);void tick();
    return()=>{active=false;generation.current++;request.current?.abort();clearTimeout(timer);};
  },[refresh]);
  const account=accounts.find(account=>account.id===detail?.accountId);
  return <Modal title="Ad enquiry creative" description={detail?`${detail.name||'WhatsApp enquiry'} · ${detail.phone}`:undefined} onClose={onClose}><div className="whatsapp-followups wf-detail">
    {error&&<p role="alert" className="alert error">{error}</p>}
    {!detail?<p className="simple-loading">{loading?'Loading captured creative…':'Creative could not be loaded.'}</p>:<>
      <p className="wf-note">This is a captured ad reference. Opening it does not send a message or change your follow-up settings.</p>
      <div className="wf-detail-facts"><div><small>Receiving account</small><strong>{account?whatsappAccountLabel(account):'Account unavailable'}</strong></div><div><small>Creative text status</small><strong>{creativeStates[detail.status]}</strong></div><div><small>Captured from</small><strong>{captureSource(detail.sourceKind)}</strong></div><div><small>Received</small><strong>{dateTime(detail.receivedAt)}</strong></div><div><small>Original message</small><strong>{dateTime(detail.sourceTimestamp)}</strong></div>{detail.processedAt&&<div><small>Text checked</small><strong>{dateTime(detail.processedAt)}</strong></div>}</div>
      <AdCreative ad={detail.ad} purpose={detail.purpose} heading="Captured creative"/>
      {detail.error&&<p role="status" className="alert info">{detail.error}</p>}
      <Button variant="ghost" busy={loading} onClick={()=>{setLoading(true);void refresh();}}><RefreshCw size={15}/>Refresh creative</Button>
    </>}
  </div></Modal>;
}

function ConversationDetail({id,accounts,onClose,onChanged,onDelete}:{id:string;accounts:WhatsAppAccount[];onClose:()=>void;onChanged:()=>Promise<void>;onDelete:(lead:FollowupConversation)=>void}){
  const [detail,setDetail]=useState<FollowupConversationDetail|null>(null);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [resolution,setResolution]=useState<{id:string;resolution:'SENT'|'NOT_SENT'}|null>(null);
  const generation=useRef(0);
  const request=useRef<AbortController|null>(null);
  const refresh=useCallback(async()=>{
    const version=++generation.current;request.current?.abort();const controller=new AbortController();request.current=controller;
    try{const result=await api<FollowupConversationDetail>(`simple/whatsapp-followups/conversations/${encodeURIComponent(id)}`,'GET',undefined,controller.signal);if(!controller.signal.aborted&&generation.current===version)setDetail(result);}
    catch(error){if(!controller.signal.aborted&&generation.current===version)setError(message(error));}
  },[id]);
  useEffect(()=>{
    let active=true;let timer:ReturnType<typeof setTimeout>;
    const tick=async()=>{await refresh();if(active)timer=setTimeout(tick,5000);};void tick();
    return()=>{active=false;generation.current++;request.current?.abort();clearTimeout(timer);};
  },[refresh]);
  async function pause(paused:boolean){
    setBusy(true);setError('');
    try{await api(`simple/whatsapp-followups/conversations/${encodeURIComponent(id)}/paused`,'PUT',{paused});await refresh();await onChanged();}
    catch(error){setError(message(error));}finally{setBusy(false);}
  }
  async function resolve(){
    if(!resolution)return;
    setBusy(true);setError('');
    try{await api(`simple/whatsapp-followups/messages/${encodeURIComponent(resolution.id)}/resolve`,'PUT',{resolution:resolution.resolution});setResolution(null);await refresh();await onChanged();}
    catch(error){setError(message(error));}finally{setBusy(false);}
  }
  const receivingAccount=accounts.find(account=>account.id===detail?.accountId);
  const sharingAccount=accounts.find(account=>account.id===(detail?.sharingAccountId||detail?.accountId));
  return <Modal title={detail?.name||'Lead follow-up'} description={detail?`${detail.project} · ${detail.phone}`:undefined} onClose={busy?()=>{}:onClose}>
    <div className="whatsapp-followups wf-detail">
      {error&&<p role="alert" className="alert error">{error}</p>}
      {!detail?<p className="simple-loading">Loading lead and answers…</p>:<>
        <div className="wf-detail-facts"><div><small>Receives leads and asks questions</small><strong>{receivingAccount?whatsappAccountLabel(receivingAccount):'Account unavailable'}</strong></div><div><small>Shares leads and notifications</small><strong>{sharingAccount?whatsappAccountLabel(sharingAccount):'Account unavailable'}</strong></div><div><small>Question status</small><strong>{detail.status==='COMPLETED'&&!detail.questions.length?'No questions needed':questionStates[detail.status]}</strong></div><div><small>Lead sharing</small><strong>{sharingStates[detail.forwardStatus]}</strong></div><div><small>Follow-up flow</small><strong>{detail.ruleName}</strong></div><div><small>Recipient</small><strong>{detail.recipient?.name||'Not selected yet'}</strong></div><div><small>First enquiry</small><strong>{dateTime(detail.startedAt)}</strong></div><div><small>Latest answer</small><strong>{dateTime(detail.lastInboundAt)}</strong></div></div>
        {detail.ad&&<AdCreative ad={detail.ad} purpose={detail.purpose}/>}
        {detail.error&&<p role="alert" className="alert error">{detail.error}</p>}
        {detail.questions.length?<h3>Questions and answers</h3>:<p className="wf-note">This lead uses immediate sharing; no questions are asked.</p>}<div className="wf-answer-list">{detail.questions.map((question,index)=>{
          const answer=detail.answers.find(answer=>answer.questionId===question.id);
          return <div key={question.id} className={`wf-answer ${answer?'answered':''}`}><strong>{index+1}. {question.text}</strong>{question.options&&<div className="wf-answer-options" role="group" aria-label={`Options offered for question ${index+1}`}><small>Multiple choice · one answer</small><ol>{question.options.map((option,optionIndex)=><li key={optionIndex}>{option}</li>)}</ol></div>}{answer?<><p>{answer.answer}</p><small>{dateTime(answer.answeredAt)}</small></>:<small>{detail.status==='OPTED_OUT'?'Not answered · lead opted out':index===detail.questionIndex&&detail.status!=='COMPLETED'?'Waiting for this answer':'Not asked yet'}</small>}</div>;
        })}</div>
        <div className="wf-detail-actions">{detail.status==='PAUSED'?<Button variant="primary" busy={busy} onClick={()=>void pause(false)}><Play size={15}/>Resume this lead</Button>:['ASKING','WAITING_ANSWER'].includes(detail.status)?<Button busy={busy} onClick={()=>void pause(true)}><Pause size={15}/>Pause this lead</Button>:null}<Button variant="ghost" disabled={busy} onClick={()=>void refresh()}><RefreshCw size={15}/>Refresh lead</Button><Button variant="danger" disabled={busy} aria-label={`Delete lead ${detail.name} (${detail.phone})`} onClick={()=>onDelete(detail)}><Trash2 size={15}/>Delete lead</Button></div>
        {detail.status==='OPTED_OUT'&&<p role="status" className="alert info">This lead opted out. Automatic replies and reminders are stopped.</p>}
        <h3>Conversation activity</h3><div className="wf-activity">{!detail.messages.length?<p className="wf-note">No messages have been recorded for this lead yet.</p>:detail.messages.map(item=><article className={`wf-activity-item ${item.direction==='IN'?'inbound':'outbound'}`} key={item.id}><div className="wf-activity-heading"><strong>{item.direction==='IN'?'Lead':item.kind.replaceAll('_',' ').toLowerCase()}</strong><span className={`wf-state ${stateClass(item.status)}`}>{item.status.replaceAll('_',' ').toLowerCase()}</span></div><p>{item.body}</p><small>{dateTime(item.createdAt)}{item.direction==='OUT'&&item.recipient?` · ${isWhatsAppGroup(item.recipient)?'WhatsApp group':item.recipient}`:''}{item.manuallyConfirmed?' · Confirmed by you':''}</small>{item.error&&<p className="wf-message-error">{item.error}</p>}{item.direction==='OUT'&&['UNCERTAIN','FAILED'].includes(item.status)&&<div className="wf-detail-actions">{item.status==='UNCERTAIN'&&<Button type="button" disabled={busy} onClick={()=>setResolution({id:item.id,resolution:'SENT'})}>Confirm already sent</Button>}<Button type="button" disabled={busy} onClick={()=>setResolution({id:item.id,resolution:'NOT_SENT'})}>{item.status==='UNCERTAIN'?'Confirm not sent and retry':'Retry message'}</Button></div>}{resolution?.id===item.id&&<div className="wf-resolution" role="group" aria-label="Confirm message resolution"><h3><CircleAlert size={17}/>Check WhatsApp before confirming</h3><p>{resolution.resolution==='SENT'?'Confirm that this exact message is already visible in the correct WhatsApp chat. It will be marked submitted without sending again.':'Confirm that this exact message was not sent. SmartLead will queue another sending attempt.'}</p><div className="wf-detail-actions"><Button disabled={busy} onClick={()=>setResolution(null)}>Cancel resolution</Button><Button variant="primary" busy={busy} onClick={()=>void resolve()}>{resolution.resolution==='SENT'?'Mark as already sent':'Confirm not sent and retry now'}</Button></div></div>}</article>)}</div>
      </>}
    </div>
  </Modal>;
}
