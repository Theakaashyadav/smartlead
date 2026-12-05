import {parsePhoneNumberFromString} from 'libphonenumber-js';

export const BULK_MAX_RECIPIENTS=1000;
export const BULK_MAX_FILE_BYTES=5*1024*1024;
export const BULK_TEXT_LIMIT=4000;
export const BULK_CAPTION_LIMIT=1024;
export type BulkRecipient={phone:string;name?:string};
export type BulkRecipientPreview={recipients:BulkRecipient[];invalid:Array<{row:number;value:string;reason:string}>;duplicates:number;ownNumbers:number;total:number};
export type BulkCampaignStatus='DRAFT'|'RUNNING'|'PAUSED'|'NEEDS_REVIEW'|'COMPLETED'|'CANCELLED';
export type BulkMessageStatus='PENDING'|'PROCESSING'|'SUBMITTED'|'FAILED'|'UNCERTAIN'|'SKIPPED'|'CANCELLED';
export type BulkMessage={id:string;phone:string;name:string|null;position:number;status:BulkMessageStatus;attempts:number;submittedAt:string|null;error:string|null};
export type BulkCampaign={id:string;name:string;accountId:string;status:BulkCampaignStatus;recipientCount:number;counts:Record<BulkMessageStatus,number>;attachment:{filename:string;mimeType:string;size:number}|null;nextSendAt:string|null;createdAt:string;startedAt:string|null;finishedAt:string|null;error:string|null};
export type BulkCampaignDetail=BulkCampaign&{body:string;recipients:BulkMessage[]};
export type BulkState={campaigns:BulkCampaign[]};

export function normalizeBulkPhone(value:string):string|null{
  const raw=value.trim().replace(/^'/,'').replace(/^00/,'+');
  if(!raw||raw.length>40||!/^\+?[0-9().\s-]+$/.test(raw))return null;
  const phone=parsePhoneNumberFromString(raw,{defaultCountry:'IN',extract:false});
  return phone?.isValid()?phone.number:null;
}
function rows(input:string){
  const first=input.split(/\r?\n/,1)[0]||'';
  const delimiter=first.includes('\t')?'\t':first.includes(';')&&!first.includes(',')?';':',';
  const result:string[][]=[];let row:string[]=[],cell='',quoted=false;
  for(let index=0;index<input.length;index++){
    const char=input[index];
    if(char==='"'){
      if(quoted&&input[index+1]==='"'){cell+='"';index++;}else quoted=!quoted;
    }else if(char===delimiter&&!quoted){row.push(cell.trim());cell='';}
    else if((char==='\n'||char==='\r')&&!quoted){if(char==='\r'&&input[index+1]==='\n')index++;row.push(cell.trim());if(row.some(Boolean))result.push(row);row=[];cell='';}
    else cell+=char;
  }
  row.push(cell.trim());if(row.some(Boolean))result.push(row);
  return {values:result,unclosed:quoted};
}
export function parseBulkRecipients(input:string,ownPhone?:string):BulkRecipientPreview{
  const result:BulkRecipientPreview={recipients:[],invalid:[],duplicates:0,ownNumbers:0,total:0};
  if(input.length>1024*1024){result.invalid.push({row:1,value:'',reason:'Use a CSV or pasted list smaller than 1 MB.'});return result;}
  const parsed=rows(input.replace(/^\uFEFF/,''));
  if(parsed.unclosed){result.invalid.push({row:1,value:'',reason:'A quoted CSV field is not closed.'});return result;}
  const values=parsed.values;
  const header=(values[0]||[]).map(value=>value.toLowerCase().replace(/[^a-z]/g,''));
  const phoneIndex=header.findIndex(value=>['phone','phonenumber','mobile','mobilenumber','number','whatsapp','whatsappnumber','contactnumber'].includes(value));
  const nameIndex=header.findIndex(value=>['name','fullname','customername','contactname'].includes(value));
  const seen=new Set<string>();const own=ownPhone?normalizeBulkPhone(ownPhone):null;
  values.slice(phoneIndex>=0?1:0).forEach((row,index)=>{
    const items=phoneIndex<0&&row.length===1&&/^\+?\d{10,15}(?:\s+\+?\d{10,15})+$/.test(row[0])?row[0].split(/\s+/):null;
    // Headerless separated rows are lists: never silently discard a cell.
    // A CSV with names uses a phone header and an optional name header.
    const entries=items?items.map(phone=>({raw:phone,name:''})):phoneIndex<0?row.map(raw=>({raw,name:''})):[{raw:row[phoneIndex]||'',name:nameIndex>=0?row[nameIndex]||'':''}];
    for(const entry of entries){
      result.total++;const phone=normalizeBulkPhone(entry.raw);
      if(!phone){result.invalid.push({row:index+(phoneIndex>=0?2:1),value:entry.raw.slice(0,150),reason:'Enter a valid phone number including its country code when outside India.'});continue;}
      if(phone===own){result.ownNumbers++;continue;}
      if(seen.has(phone)){result.duplicates++;continue;}
      seen.add(phone);result.recipients.push({phone,...(entry.name.trim()?{name:entry.name.trim().slice(0,100)}:{})});
    }
  });
  if(result.recipients.length>BULK_MAX_RECIPIENTS)result.invalid.push({row:0,value:'',reason:`Use up to ${BULK_MAX_RECIPIENTS} unique recipients per campaign.`});
  return result;
}
