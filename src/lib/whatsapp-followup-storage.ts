import {db,usingSQLite} from './db';
import {mongoDatabase} from './mongo-storage';

const schema="\nCREATE TABLE IF NOT EXISTS \"WhatsAppFollowupRule\" (\n \"id\" TEXT NOT NULL PRIMARY KEY, \"organizationId\" TEXT NOT NULL, \"senderId\" TEXT NOT NULL,\n \"name\" TEXT NOT NULL, \"enabled\" BOOLEAN NOT NULL DEFAULT false, \"activatedAt\" DATETIME,\n \"config\" JSONB NOT NULL, \"cursor\" INTEGER NOT NULL DEFAULT 0, \"version\" INTEGER NOT NULL DEFAULT 1,\n \"createdAt\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, \"updatedAt\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP\n);\nDROP INDEX IF EXISTS \"WhatsAppFollowupRule_senderId_key\";\nCREATE INDEX IF NOT EXISTS \"WhatsAppFollowupRule_senderId_idx\" ON \"WhatsAppFollowupRule\"(\"senderId\");\nCREATE INDEX IF NOT EXISTS \"WhatsAppFollowupRule_organizationId_createdAt_idx\" ON \"WhatsAppFollowupRule\"(\"organizationId\",\"createdAt\");\nCREATE TABLE IF NOT EXISTS \"WhatsAppFollowupConversation\" (\n \"id\" TEXT NOT NULL PRIMARY KEY, \"organizationId\" TEXT NOT NULL, \"ruleId\" TEXT NOT NULL, \"senderId\" TEXT NOT NULL,\n \"phone\" TEXT NOT NULL, \"name\" TEXT NOT NULL, \"project\" TEXT NOT NULL, \"ad\" JSONB, \"config\" JSONB NOT NULL,\n \"answers\" JSONB NOT NULL, \"recipient\" JSONB, \"status\" TEXT NOT NULL DEFAULT 'ASKING', \"resumeStatus\" TEXT,\n \"forwardStatus\" TEXT NOT NULL DEFAULT 'NOT_READY', \"questionIndex\" INTEGER NOT NULL DEFAULT 0,\n \"questionSentAt\" DATETIME, \"lastInboundAt\" DATETIME NOT NULL, \"lastOutboundAt\" DATETIME, \"completedAt\" DATETIME,\n \"error\" TEXT, \"version\" INTEGER NOT NULL DEFAULT 1, \"startedAt\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,\n \"updatedAt\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP\n);\nCREATE INDEX IF NOT EXISTS \"WhatsAppFollowupConversation_organizationId_startedAt_idx\" ON \"WhatsAppFollowupConversation\"(\"organizationId\",\"startedAt\");\nCREATE INDEX IF NOT EXISTS \"WhatsAppFollowupConversation_ruleId_phone_startedAt_idx\" ON \"WhatsAppFollowupConversation\"(\"ruleId\",\"phone\",\"startedAt\");\nCREATE INDEX IF NOT EXISTS \"WhatsAppFollowupConversation_senderId_phone_startedAt_idx\" ON \"WhatsAppFollowupConversation\"(\"senderId\",\"phone\",\"startedAt\");\nCREATE INDEX IF NOT EXISTS \"WhatsAppFollowupConversation_status_updatedAt_idx\" ON \"WhatsAppFollowupConversation\"(\"status\",\"updatedAt\");\nCREATE TABLE IF NOT EXISTS \"WhatsAppFollowupIncoming\" (\n \"id\" TEXT NOT NULL PRIMARY KEY, \"organizationId\" TEXT NOT NULL, \"conversationId\" TEXT NOT NULL,\n \"senderId\" TEXT NOT NULL, \"providerMessageId\" TEXT NOT NULL, \"encryptedBody\" TEXT NOT NULL,\n \"hasMedia\" BOOLEAN NOT NULL DEFAULT false, \"questionIndex\" INTEGER, \"processed\" BOOLEAN NOT NULL DEFAULT false,\n \"timestamp\" DATETIME NOT NULL, \"receivedAt\" DATETIME NOT NULL\n);\nCREATE INDEX IF NOT EXISTS \"WhatsAppFollowupIncoming_conversationId_questionIndex_processed_idx\" ON \"WhatsAppFollowupIncoming\"(\"conversationId\",\"questionIndex\",\"processed\");\nCREATE TABLE IF NOT EXISTS \"WhatsAppFollowupMessage\" (\n \"id\" TEXT NOT NULL PRIMARY KEY, \"organizationId\" TEXT NOT NULL, \"conversationId\" TEXT NOT NULL,\n \"senderId\" TEXT NOT NULL, \"kind\" TEXT NOT NULL, \"questionIndex\" INTEGER, \"recipient\" TEXT NOT NULL,\n \"encryptedBody\" TEXT NOT NULL, \"dependsOnId\" TEXT, \"status\" TEXT NOT NULL DEFAULT 'QUEUED',\n \"attemptCount\" INTEGER NOT NULL DEFAULT 0, \"processingAt\" DATETIME, \"sendStartedAt\" DATETIME, \"claimToken\" TEXT,\n \"providerMessageId\" TEXT, \"submittedAt\" DATETIME, \"error\" TEXT, \"manualResolution\" TEXT,\n \"createdAt\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, \"updatedAt\" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP\n);\nCREATE INDEX IF NOT EXISTS \"WhatsAppFollowupMessage_conversationId_status_idx\" ON \"WhatsAppFollowupMessage\"(\"conversationId\",\"status\");\nCREATE INDEX IF NOT EXISTS \"WhatsAppFollowupMessage_status_processingAt_idx\" ON \"WhatsAppFollowupMessage\"(\"status\",\"processingAt\");\n";
const adSchema=`
CREATE TABLE IF NOT EXISTS "WhatsAppAdContext" (
 "id" TEXT NOT NULL PRIMARY KEY, "organizationId" TEXT NOT NULL, "senderId" TEXT NOT NULL,
 "phone" TEXT NOT NULL, "contactName" TEXT, "providerMessageId" TEXT NOT NULL,
 "sourceTimestamp" DATETIME NOT NULL, "receivedAt" DATETIME NOT NULL, "encryptedAd" TEXT NOT NULL,
 "adFingerprint" TEXT NOT NULL, "sourceKind" TEXT NOT NULL, "ocrStatus" TEXT NOT NULL DEFAULT 'PENDING',
 "ocrError" TEXT, "processingAt" DATETIME, "processedAt" DATETIME, "expiresAt" DATETIME NOT NULL,
 "version" INTEGER NOT NULL DEFAULT 1, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "WhatsAppAdContext_senderId_phone_key" ON "WhatsAppAdContext"("senderId","phone");
CREATE INDEX IF NOT EXISTS "WhatsAppAdContext_organizationId_receivedAt_idx" ON "WhatsAppAdContext"("organizationId","receivedAt");
CREATE INDEX IF NOT EXISTS "WhatsAppAdContext_ocrStatus_receivedAt_idx" ON "WhatsAppAdContext"("ocrStatus","receivedAt");
`;
let ready:Promise<void>|undefined;
export function ensureWhatsAppFollowupStorage(){
 return ready??=(async()=>{
  if(usingSQLite){
    const sqlite=db as unknown as import('@/generated/demo').PrismaClient;
    for(const statement of (schema+adSchema).split(';').map(s=>s.trim()).filter(Boolean))await sqlite.$executeRawUnsafe(statement);
    await sqlite.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "WhatsAppFollowupMessage_senderId_providerMessageId_idx" ON "WhatsAppFollowupMessage"("senderId","providerMessageId")');
    const columns=await sqlite.$queryRawUnsafe<Array<{name:string}>>('PRAGMA table_info("WhatsAppFollowupMessage")');
    for(const [name,type] of [['sendStartedAt','DATETIME'],['encryptedPayload','TEXT']] as const)if(!columns.some(column=>column.name===name)){
      try{await sqlite.$executeRawUnsafe(`ALTER TABLE "WhatsAppFollowupMessage" ADD COLUMN "${name}" ${type}`);}
      catch(error){const latest=await sqlite.$queryRawUnsafe<Array<{name:string}>>('PRAGMA table_info("WhatsAppFollowupMessage")');if(!latest.some(column=>column.name===name))throw error;}
    }
    return;
  }
  const database=await mongoDatabase();
  const rules=database.collection('whatsapp_followup_rules');
  // Create the collection before inspecting indexes, including on a fresh install.
  await rules.createIndexes([{key:{organizationId:1,createdAt:1}}]);
  for(const index of await rules.listIndexes().toArray()){
    // Older versions allowed one flow per account. Remove only that constraint;
    // other unique indexes and every existing rule remain in place.
    if(index.unique&&Object.keys(index.key).length===1&&index.key.senderId===1&&index.name){
      try{await rules.dropIndex(index.name);}catch(error){if((error as {code?:number}).code!==27)throw error;}
    }
  }
  await rules.createIndex({senderId:1});
  await database.collection('whatsapp_followup_conversations').createIndexes([{key:{organizationId:1,startedAt:-1}},{key:{ruleId:1,phone:1,startedAt:-1}},{key:{senderId:1,phone:1,startedAt:-1}},{key:{status:1,updatedAt:1}}]);
  await database.collection('whatsapp_followup_incoming').createIndex({conversationId:1,questionIndex:1,processed:1});
  await database.collection('whatsapp_followup_messages').createIndexes([{key:{conversationId:1,status:1}},{key:{status:1,processingAt:1}},{key:{senderId:1,providerMessageId:1}}]);
  await database.collection('whatsapp_ad_contexts').createIndexes([{key:{senderId:1,phone:1},unique:true,name:'senderId_phone_unique'},{key:{organizationId:1,receivedAt:-1}},{key:{ocrStatus:1,receivedAt:1}},{key:{expiresAt:1},expireAfterSeconds:0,name:'ad_context_expiry'}]);
 })().catch(error=>{ready=undefined;throw error;});
}
