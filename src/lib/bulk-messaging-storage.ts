import {db,usingSQLite} from './db';
import {mongoDatabase} from './mongo-storage';

export const bulkMessagingSchema=`
CREATE TABLE IF NOT EXISTS "WhatsAppBulkCampaign" (
 "id" TEXT NOT NULL PRIMARY KEY, "organizationId" TEXT NOT NULL, "senderId" TEXT NOT NULL,
 "name" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'DRAFT', "encryptedBody" TEXT NOT NULL,
 "encryptedAttachment" TEXT, "attachmentName" TEXT, "attachmentMime" TEXT, "attachmentSize" INTEGER,
 "fingerprint" TEXT NOT NULL, "recipientCount" INTEGER NOT NULL, "nextSendAt" DATETIME,
 "consent" BOOLEAN NOT NULL DEFAULT false, "startedAt" DATETIME, "finishedAt" DATETIME,
 "error" TEXT, "version" INTEGER NOT NULL DEFAULT 1, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "WhatsAppBulkCampaign_organizationId_createdAt_idx" ON "WhatsAppBulkCampaign"("organizationId","createdAt");
CREATE INDEX IF NOT EXISTS "WhatsAppBulkCampaign_senderId_status_nextSendAt_idx" ON "WhatsAppBulkCampaign"("senderId","status","nextSendAt");
CREATE TABLE IF NOT EXISTS "WhatsAppBulkMessage" (
 "id" TEXT NOT NULL PRIMARY KEY, "organizationId" TEXT NOT NULL, "campaignId" TEXT NOT NULL,
 "senderId" TEXT NOT NULL, "phone" TEXT NOT NULL, "name" TEXT, "position" INTEGER NOT NULL,
 "status" TEXT NOT NULL DEFAULT 'PENDING', "attempts" INTEGER NOT NULL DEFAULT 0,
 "claimToken" TEXT, "processingAt" DATETIME, "sendStartedAt" DATETIME, "submittedAt" DATETIME,
 "providerMessageId" TEXT, "error" TEXT, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "WhatsAppBulkMessage_campaignId_position_key" ON "WhatsAppBulkMessage"("campaignId","position");
CREATE INDEX IF NOT EXISTS "WhatsAppBulkMessage_campaignId_status_position_idx" ON "WhatsAppBulkMessage"("campaignId","status","position");
CREATE INDEX IF NOT EXISTS "WhatsAppBulkMessage_senderId_status_processingAt_idx" ON "WhatsAppBulkMessage"("senderId","status","processingAt");
`;
let ready:Promise<void>|undefined;
export function ensureBulkMessagingStorage(){
  return ready??=(async()=>{
    if(usingSQLite){
      const sqlite=db as unknown as import('@/generated/demo').PrismaClient;
      for(const statement of bulkMessagingSchema.split(';').map(value=>value.trim()).filter(Boolean))await sqlite.$executeRawUnsafe(statement);
      return;
    }
    const database=await mongoDatabase();
    await database.collection('whatsapp_bulk_campaigns').createIndexes([{key:{organizationId:1,createdAt:-1}},{key:{senderId:1,status:1,nextSendAt:1}}]);
    await database.collection('whatsapp_bulk_messages').createIndexes([{key:{campaignId:1,position:1},unique:true,name:'campaignId_position_unique'},{key:{campaignId:1,status:1,position:1}},{key:{senderId:1,status:1,processingAt:1}}]);
  })().catch(error=>{ready=undefined;throw error;});
}
