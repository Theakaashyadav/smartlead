import type { Prisma } from '@/generated/mongo';
import { db } from './db';
import { AppError } from './security';
import type { SendInput } from './whatsapp';

// The final provider handoff must still belong to a live processing message.
// Sheet-free test flows intentionally have no Message record.
export async function assertMessageSubmission(input:Pick<SendInput,'messageId'|'purpose'|'followupClaimToken'|'bulkClaimToken'>,senderId:string){
  if(input.purpose==='WHATSAPP_BULK'){
    if(!input.messageId||!input.bulkClaimToken)throw new AppError(409,'This bulk message has no active sending claim.','WORK_CANCELLED');
    const {assertBulkSubmission}=await import('./bulk-messaging');
    await assertBulkSubmission(input.messageId,senderId,input.bulkClaimToken);
    return;
  }
  if(input.purpose==='WHATSAPP_FOLLOWUP'){
    if(!input.messageId)throw new AppError(409,'This WhatsApp follow-up has no saved message.','WORK_CANCELLED');
    const {assertFollowupSubmission}=await import('./whatsapp-followup');
    if(input.followupClaimToken)await assertFollowupSubmission(input.messageId,senderId,input.followupClaimToken);
    else await assertFollowupSubmission(input.messageId,senderId);
    return;
  }
  if(!input.messageId)return;
  const state:Prisma.MessageWhereInput=input.purpose==='EXECUTIVE_LEAD_SENT_NOTIFICATION'
    ? {notificationStatus:'PROCESSING',executiveNotificationStatus:'PROCESSING'}
    : input.purpose==='LEAD_SENT_NOTIFICATION'
      ? {notificationStatus:'PROCESSING'}
      : {status:'PROCESSING'};
  const pending=await db.message.findFirst({where:{id:input.messageId,senderId,...state,lead:{sourceDeleted:false,sheet:{syncStatus:{not:'DELETING'}}}},select:{id:true}});
  if(!pending)throw new AppError(409,'This message was cancelled or its sheet was deleted.','WORK_CANCELLED');
}
