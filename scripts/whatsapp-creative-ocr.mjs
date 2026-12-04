import {copyFile,stat} from 'node:fs/promises';
import {createRequire} from 'node:module';
import path from 'node:path';

const MAX_IMAGE_BYTES=2*1024*1024;
const resolver=createRequire(import.meta.url);
let worker,busy=false,ready=false,failed=false;

function fail(){
  if(failed)return;
  failed=true;
  try{process.send?.({type:'failure'});}catch{}
  // Initialization can fail before the SDK returns a worker handle. Exiting
  // this managed process also stops every SDK thread without awaiting it.
  process.exit(1);
}

process.on('uncaughtException',fail);
process.on('unhandledRejection',fail);
process.on('disconnect',()=>process.exit(0));

function send(packet){
  if(!process.connected)process.exit(0);
  try{process.send(packet,error=>{if(error)fail();});}catch{fail();}
}

process.on('message',async packet=>{
  if(!ready||busy||!packet||typeof packet!=='object'||packet.type!=='recognize'||typeof packet.requestId!=='string'||!/^image-\d{1,20}$/.test(packet.requestId)||typeof packet.image!=='string'||packet.image.length>Math.ceil(MAX_IMAGE_BYTES/3)*4||!/^[A-Za-z0-9+/]+={0,2}$/.test(packet.image)){fail();return;}
  const image=Buffer.from(packet.image,'base64');
  if(image.length<24||image.length>MAX_IMAGE_BYTES){fail();return;}
  busy=true;
  try{
    const result=await worker.recognize(image,{rotateAuto:true},{text:true});
    const text=typeof result.data.text==='string'?result.data.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'').trim().slice(0,8000):'';
    const confidence=Number.isFinite(result.data.confidence)?Math.max(0,Math.min(100,result.data.confidence)):0;
    busy=false;send({type:'result',requestId:packet.requestId,text,confidence});
  }catch{fail();}
});

try{
  const directory=process.argv[2];
  if(process.argv.length!==3||!directory||!path.isAbsolute(directory)||!path.basename(directory).startsWith('smartlead-ocr-')||!(await stat(directory)).isDirectory())throw new Error('Invalid model directory');
  // The parent owns this fresh temporary directory and removes it on every
  // exit path, including forced termination during a partial language copy.
  await Promise.all(['eng','hin'].map(async code=>{
    const location=path.dirname(resolver.resolve(`@tesseract.js-data/${code}`));
    await copyFile(path.join(location,'4.0.0_best_int',`${code}.traineddata.gz`),path.join(directory,`${code}.traineddata.gz`));
  }));
  const {createWorker,OEM,PSM}=resolver('tesseract.js');
  worker=await createWorker('eng+hin',OEM.LSTM_ONLY,{langPath:directory,gzip:true,workerPath:resolver.resolve('tesseract.js/src/worker-script/node/index.js'),cacheMethod:'none',logger:()=>{},errorHandler:fail});
  await worker.setParameters({tessedit_pageseg_mode:PSM.SPARSE_TEXT,preserve_interword_spaces:'1'});
  ready=true;send({type:'ready'});
}catch{fail();}
