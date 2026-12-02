'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './ui';

export type WhatsAppAccount={id:string;phone:string|null;status:string;qrCode:string|null;lastError:string|null};
export type WhatsAppConnection={account:WhatsAppAccount|null;workerRunning:boolean;workerMessage?:string|null;whatsappLoginMode?:'background'|'browser'|'qr'};
const transitional=new Set(['CONNECTING','WAITING_QR','WAITING_LOGIN','DISCONNECTING']);
const errorMessage=(error:unknown)=>error instanceof Error?error.message:'Please try again.';

export function useWhatsAppConnection(initial:WhatsAppConnection|null,onError:(message:string)=>void){
  const [connection,setConnection]=useState<WhatsAppConnection|null>(null);
  const [busy,setBusy]=useState(false);const [disconnecting,setDisconnecting]=useState(false);
  const latest=useRef(initial);latest.current=connection||initial;
  const mounted=useRef(true);const generation=useRef(0);
  const pending=useRef<'connect'|'disconnect'|null>(null);
  const actionRequest=useRef<AbortController|null>(null);
  const statusRequest=useRef<{controller:AbortController;generation:number;done:Promise<void>}|null>(null);
  const wake=useRef(()=>{});const reschedule=useRef(()=>{});const reportError=useRef(onError);reportError.current=onError;
  const applyConnection=useCallback((result:WhatsAppConnection)=>{
    const value={account:result.account,workerRunning:result.workerRunning,workerMessage:result.workerMessage,whatsappLoginMode:result.whatsappLoginMode};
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
    request.done=api<WhatsAppConnection>('simple/whatsapp/status','GET',undefined,request.controller.signal).then(result=>{
      if(mounted.current&&!request.controller.signal.aborted&&generation.current===version&&!pending.current)applyConnection(result);
    }).catch(error=>{
      if(mounted.current&&!request.controller.signal.aborted&&generation.current===version)reportError.current(errorMessage(error));
    }).finally(()=>{if(statusRequest.current===request)statusRequest.current=null;});
    return request.done;
  },[applyConnection]);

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
    pending.current=kind;invalidateStatus();setBusy(kind==='connect');setDisconnecting(kind==='disconnect');reportError.current('');
    const current=latest.current;
    if(current)applyConnection({...current,account:current.account?{...current.account,status:kind==='connect'?'CONNECTING':'DISCONNECTING',phone:null,qrCode:null,lastError:null}:null});
    wake.current();
    try{
      const result=await api<Partial<WhatsAppConnection>>(`simple/whatsapp/${kind}`,'POST',undefined,request.signal);
      if(request.signal.aborted||!mounted.current)return;
      pending.current=null;invalidateStatus();setBusy(false);setDisconnecting(false);
      if('account' in result&&typeof result.workerRunning==='boolean')applyConnection(result as WhatsAppConnection);
      await refresh();
    }catch(error){
      if(!request.signal.aborted&&mounted.current){pending.current=null;invalidateStatus();reportError.current(errorMessage(error));await refresh();}
    }finally{
      if(actionRequest.current===request){actionRequest.current=null;pending.current=null;if(mounted.current){setBusy(false);setDisconnecting(false);reschedule.current();}}
    }
  },[applyConnection,invalidateStatus,refresh]);

  return {connection,busy,disconnecting,connect:()=>run('connect'),disconnect:()=>run('disconnect')};
}
