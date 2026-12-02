type CommandSignal={version:number;listeners:Set<()=>void>};
const runtime=globalThis as typeof globalThis&{smartleadWhatsAppCommands?:CommandSignal};
const commands=runtime.smartleadWhatsAppCommands??= {version:0,listeners:new Set()};

export const whatsappCommandVersion=()=>commands.version;
export function wakeWhatsAppWorker(){
  commands.version++;
  for(const notify of [...commands.listeners])notify();
}

// Embedded web/worker bundles share this process signal. A separate worker
// still discovers the durable job on its normal polling interval.
export function waitForWhatsAppCommand(version:number,timeoutMs:number,signal:AbortSignal){
  if(signal.aborted||commands.version!==version)return Promise.resolve();
  return new Promise<void>(resolve=>{
    const finish=()=>{clearTimeout(timer);commands.listeners.delete(finish);signal.removeEventListener('abort',finish);resolve();};
    const timer=setTimeout(finish,timeoutMs);
    commands.listeners.add(finish);
    signal.addEventListener('abort',finish,{once:true});
    if(signal.aborted||commands.version!==version)finish();
  });
}
