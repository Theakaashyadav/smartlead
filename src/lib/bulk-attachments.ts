import {AppError} from './security';
import {BULK_MAX_FILE_BYTES} from './bulk-messaging-shared';

const types:Record<string,string>={jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',webp:'image/webp',mp4:'video/mp4',pdf:'application/pdf',txt:'text/plain',csv:'text/csv',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation'};
export type BulkAttachmentData={data:Uint8Array;filename:string;mimeType:string};
export function validateBulkAttachment(data:Uint8Array,filename:string,declaredType=''):BulkAttachmentData{
  const safeName=filename.replace(/[\u0000-\u001f\u007f/\\]/g,'_').trim().slice(0,150);
  const extension=safeName.split('.').pop()?.toLowerCase()||'',mimeType=types[extension];
  if(!data.length||data.length>BULK_MAX_FILE_BYTES)throw new AppError(400,'Choose a non-empty attachment up to 5 MB.');
  if(!mimeType)throw new AppError(400,'Use a JPG, PNG, WebP, MP4, PDF, TXT, CSV, DOCX, XLSX or PPTX file.');
  if(declaredType&&declaredType!=='application/octet-stream'&&declaredType!==mimeType&&!(mimeType==='text/csv'&&['application/vnd.ms-excel','text/plain'].includes(declaredType)))throw new AppError(400,'The attachment type does not match its filename.');
  const bytes=Buffer.from(data),head=bytes.subarray(0,12);
  const valid=mimeType==='image/jpeg'?head[0]===255&&head[1]===216&&head[2]===255:mimeType==='image/png'?head.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):mimeType==='image/webp'?head.subarray(0,4).toString()==='RIFF'&&head.subarray(8,12).toString()==='WEBP':mimeType==='video/mp4'?head.subarray(4,8).toString()==='ftyp':mimeType==='application/pdf'?head.subarray(0,5).toString()==='%PDF-':extension.endsWith('x')?head[0]===80&&head[1]===75:!bytes.includes(0);
  if(!valid)throw new AppError(400,'The attachment contents do not match the selected file type.');
  return {data:bytes,filename:safeName,mimeType};
}
