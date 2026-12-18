import {z} from 'zod';
import {requiredWhatsappDestinationSchema,whatsappDestinationSchema} from './validation';

export const recipientChangeKey=(sheetId:string)=>`simple:recipient-change:${sheetId}`;
export const recipientChangeJobKey=(sheetId:string,revision:string)=>`simple:recipients:${sheetId}:${revision}`;

export const recipientSelectionSchema=z.object({
  name:z.string().trim().min(1).max(100),
  phone:requiredWhatsappDestinationSchema,
  leadCount:z.number().int().min(1).max(1000).default(1),
});

export type PendingRecipientChange={
  revision:string;
  requestedBy:string;
  senderId:string;
  recipients:{name:string;phone:string;leadCount:number}[];
  executiveNotificationPhone?:string|null;
  notificationPhone?:string|null;
  enabled:boolean;
  requestedAt:string;
  error?:string|null;
};

const pendingRecipientChangeSchema=z.object({
  revision:z.string().trim().min(1).max(200),
  requestedBy:z.string().trim().min(1).max(200),
  senderId:z.string().trim().min(1).max(200),
  recipients:z.array(recipientSelectionSchema).min(1).max(100),
  executiveNotificationPhone:whatsappDestinationSchema,
  notificationPhone:whatsappDestinationSchema,
  enabled:z.boolean(),
  requestedAt:z.iso.datetime(),
  // A verbose integration error must not invalidate an otherwise valid pending
  // request and accidentally release its delivery barrier.
  error:z.string().transform(value=>value.slice(0,2000)).nullable().optional(),
}).superRefine((change,ctx)=>{
  const phones=change.recipients.map(recipient=>recipient.phone);
  if(new Set(phones).size!==phones.length)ctx.addIssue({code:'custom',path:['recipients'],message:'Recipients must be unique.'});
  for(const key of ['executiveNotificationPhone','notificationPhone'] as const){
    if(change[key]&&phones.includes(change[key]))ctx.addIssue({code:'custom',path:[key],message:'Choose notifications separately from lead recipients.'});
  }
});

export function readRecipientChange(value:unknown):PendingRecipientChange|undefined{
  const parsed=pendingRecipientChangeSchema.safeParse(value);
  return parsed.success?parsed.data:undefined;
}
