'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { api } from './ui';

export type WhatsAppAccount={id:string;name?:string;phone:string|null;status:string;qrCode:string|null;lastError:string|null};
export type WhatsAppConnection={account:WhatsAppAccount|null;accounts?:WhatsAppAccount[];workerRunning:boolean;workerMessage?:string|null;whatsappLoginMode?:'background'|'browser'|'qr'};
export const whatsappAccountLabel=(account:WhatsAppAccount)=>`${account.name||'WhatsApp'}${account.phone?` · ${account.phone}`:''}`;
const transitional=new Set(['CONNECTING','WAITING_QR','WAITING_LOGIN','DISCONNECTING']);
const STATUS_TIMEOUT_MS=10000;const COMMAND_TIMEOUT_MS=15000;
const errorMessage=(error:unknown)=>error instanceof Error?error.message:'Please try again.';

export function useWhatsAppConnection(initial:WhatsAppConnection|null,onError:Dispatch<SetStateAction<string>>,accountId?:string){
  const [connection,setConnection]=useState<WhatsAppConnection|null>(null);
  const [busy,setBusy]=useState(false);const [disconnecting,setDisconnecting]=useState(false);
  const latest=useRef(initial);latest.current=connection||initial;
  const mounted=useRef(true);const generation=useRef(0);
  const pending=useRef<'connect'|'disconnect'|null>(null);
  const actionRequest=useRef<AbortController|null>(null);
  const statusError=useRef<string|null>(null);
  const statusRequest=useRef<{controller:AbortController;generation:number;done:Promise<void>}|null>(null);
  const wake=useRef(()=>{});const reschedule=useRef(()=>{});const reportError=useRef(onError);reportError.current=onError;
  const applyConnection=useCallback((result:WhatsAppConnection)=>{
    const value={account:result.account,accounts:result.accounts,workerRunning:result.workerRunning,workerMessage:result.workerMessage,whatsappLoginMode:result.whatsappLoginMode};
    latest.current=value;setConnection(value);
  },[]);

  const invalidateStatus=useCallback(()=>{
    generation.current++;statusRequest.current?.controller.abort();statusRequest.current=null;
  },[]);

  const refresh=useCallback(()=>{
    const version=generation.current;
    if(statusRequest.current?.generation===version)return statusRequest.current.done;
    const request={controller:new AbortController(),generation:version,done:Promise.resolve()};
    statusRequest.current=request;
    let timedOut=false;
    const timeout=setTimeout(()=>{timedOut=true;request.controller.abort();},STATUS_TIMEOUT_MS);
    request.done=api<WhatsAppConnection>(`simple/whatsapp/status${accountId?`?accountId=${encodeURIComponent(accountId)}`:''}`,'GET',undefined,request.controller.signal).then(result=>{
      if(!mounted.current||request.controller.signal.aborted||generation.current!==version)return;
      if(statusError.current){const previous=statusError.current;statusError.current=null;reportError.current(current=>current===previous?'':current);}
      // A queued connection can finish before its POST response arrives. Its
      // independent status response must still show the QR or linked account.
      if(pending.current!=='disconnect'){
        if(pending.current!=='connect'||result.account&&['CONNECTING','WAITING_QR','WAITING_LOGIN','CONNECTED','ERROR','AUTH_REQUIRED'].includes(result.account.status))applyConnection(result);
        if(pending.current==='connect'&&result.workerRunning&&(result.account?.status==='WAITING_QR'&&result.account.qrCode||result.account?.status==='CONNECTED')){
          pending.current=null;setBusy(false);actionRequest.current?.abort();
        }
      }
    }).catch(error=>{
      if(mounted.current&&generation.current===version&&(timedOut||!request.controller.signal.aborted)){
        const text=timedOut?'WhatsApp status took too long to respond. Checking again automatically.':errorMessage(error);
        statusError.current=text;reportError.current(text);
      }
    }).finally(()=>{clearTimeout(timeout);if(statusRequest.current===request)statusRequest.current=null;});
    return request.done;
  },[accountId,applyConnection]);

  const enabled=!!initial;
  useEffect(()=>{
    if(!enabled)return;
    let active=true;let timer:ReturnType<typeof setTimeout>|undefined;let tickSequence=0;
    const scheduleNext=()=>{
      const fast=pending.current||transitional.has(latest.current?.account?.status||'');
      timer=setTimeout(tick,fast?750:5000);
    };
    const tick=async()=>{
      const sequence=++tickSequence;clearTimeout(timer);timer=undefined;await refresh();
      if(active&&sequence===tickSequence)scheduleNext();
    };
    wake.current=()=>{clearTimeout(timer);void tick();};
    reschedule.current=()=>{tickSequence++;clearTimeout(timer);if(active)scheduleNext();};
    void tick();
    return()=>{active=false;tickSequence++;clearTimeout(timer);wake.current=()=>{};reschedule.current=()=>{};invalidateStatus();};
  },[enabled,invalidateStatus,refresh]);

  useEffect(()=>{
    mounted.current=true;
    return()=>{mounted.current=false;actionRequest.current?.abort();invalidateStatus();};
  },[invalidateStatus]);

  const run=useCallback(async(kind:'connect'|'disconnect')=>{
    const request=new AbortController();actionRequest.current?.abort();actionRequest.current=request;
    pending.current=kind;invalidateStatus();setBusy(kind==='connect');setDisconnecting(kind==='disconnect');statusError.current=null;reportError.current('');
    const current=latest.current;
    if(current)applyConnection({...current,account:current.account?{...current.account,status:kind==='connect'?'CONNECTING':'DISCONNECTING',phone:null,qrCode:null,lastError:null}:null});
    wake.current();
    let timedOut=false;
    const timeout=setTimeout(()=>{timedOut=true;request.abort();},COMMAND_TIMEOUT_MS);
    try{
      const result=await api<Partial<WhatsAppConnection>>(`simple/whatsapp/${kind}`,'POST',accountId?{accountId}:undefined,request.signal);
      if(request.signal.aborted||!mounted.current)return;
      pending.current=null;invalidateStatus();setBusy(false);setDisconnecting(false);
      if('account' in result&&typeof result.workerRunning==='boolean')applyConnection(result as WhatsAppConnection);
      await refresh();
    }catch(error){
      if((timedOut||!request.signal.aborted)&&mounted.current){pending.current=null;invalidateStatus();setBusy(false);setDisconnecting(false);reportError.current(timedOut?'WhatsApp did not confirm the request in time. Checking the current connection; you can still log out and try again.':errorMessage(error));await refresh();}
    }finally{
      clearTimeout(timeout);
      if(actionRequest.current===request){actionRequest.current=null;pending.current=null;if(mounted.current){setBusy(false);setDisconnecting(false);reschedule.current();}}
    }
  },[accountId,applyConnection,invalidateStatus,refresh]);

  return {connection,busy,disconnecting,connect:()=>run('connect'),disconnect:()=>run('disconnect')};
}
