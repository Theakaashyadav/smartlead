export type WhatsAppAdMetadata={
  id?:string;title?:string;body?:string;sourceUrl?:string;previewUrl?:string;imageUrl?:string;thumbnailUrl?:string;thumbnail?:string;
  mediaType?:'IMAGE'|'VIDEO';sourceApp?:string;creativeText?:string;purpose?:string;purposeSource?:'MAPPING'|'TITLE'|'DESCRIPTION'|'IMAGE_TEXT';
};
export type WhatsAppAdContextDTO={
  id:string;accountId:string;phone:string;name:string|null;ad:WhatsAppAdMetadata;purpose:string|null;
  status:'PENDING'|'PROCESSING'|'DONE'|'UNAVAILABLE'|'FAILED';sourceKind:string;sourceTimestamp:string;receivedAt:string;processedAt:string|null;expiresAt:string;error:string|null;
};
export type IncomingWhatsAppMessage={
  accountId:string;messageId:string;from:string;name:string|null;body:string;
  timestamp:number;receivedAt?:number;hasMedia:boolean;
  triggerMessage?:string;source?:'AUTO_GREETING';
  ad?:WhatsAppAdMetadata;
  choice?:{messageId:string;option:string};
};
export type FollowupQuestion={id:string;text:string;options?:string[]};
export type FollowupRecipient={name:string;phone:string;leadCount:number};
export type FollowupConfig={
  accountId:string;name:string;fallbackProject:string;greeting:string;completionMessage:string;
  sharingAccountId?:string;
  triggerMessage?:string;
  testMode?:boolean;
  questions:FollowupQuestion[];sendTiming:'IMMEDIATE'|'AFTER_ANSWERS';
  recipients:FollowupRecipient[];executiveNotificationPhone:string|null;notificationPhone:string|null;
  adMappings:Array<{match:string;project:string}>;reminderAfterMinutes:number;maxReminders:0|1|2;
};
export type FollowupRule=FollowupConfig&{
  id:string;enabled:boolean;activatedAt:string|null;createdAt:string;updatedAt:string;conversationCount:number;
};
export type FollowupConversationStatus='ASKING'|'WAITING_ANSWER'|'COMPLETED'|'PAUSED'|'OPTED_OUT'|'NEEDS_REVIEW';
export type FollowupForwardStatus='NOT_READY'|'QUEUED'|'SUBMITTED'|'FAILED'|'UNCERTAIN';
export type FollowupAnswer={questionId:string;question:string;answer:string;answeredAt:string};
export type FollowupConversation={
  id:string;ruleId:string;ruleName:string;accountId:string;name:string;phone:string;project:string;
  sharingAccountId?:string;
  status:FollowupConversationStatus;forwardStatus:FollowupForwardStatus;questionIndex:number;
  questions:FollowupQuestion[];answers:FollowupAnswer[];recipient:{name:string;phone:string}|null;
  startedAt:string;lastInboundAt:string;lastOutboundAt:string|null;
  ad?:IncomingWhatsAppMessage['ad'];error:string|null;
  purpose?:string|null;
};
export type FollowupMessage={
  id:string;direction:'IN'|'OUT';kind:string;body:string;status:string;recipient:string;
  createdAt:string;error:string|null;manuallyConfirmed?:boolean;
};
export type FollowupConversationDetail=FollowupConversation&{messages:FollowupMessage[]};
export type FollowupState={
  rules:FollowupRule[];conversations:FollowupConversation[];total:number;page:number;pageSize:number;
  summary:{total:number;waiting:number;completed:number;needsReview:number};
};
export const FOLLOWUP_DEFAULT_GREETING='Hi {name}, thank you for your interest in {project}! I’ll ask a few quick questions so our team can help you.';
export const FOLLOWUP_DEFAULT_COMPLETION='Thank you, {name}. Our team has your details and will be in touch shortly.';
// Preserve wording, punctuation and emoji; tolerate WhatsApp line wrapping only.
export const normalizeFollowupTrigger=(message:string)=>message.normalize('NFC').replace(/\s+/gu,' ').trim();
export const FOLLOWUP_OPT_OUT_WORDS=['stop','unsubscribe','cancel','quit','end','stop messages','do not contact me','not interested','remove me','do not message me',"don't message me"];
