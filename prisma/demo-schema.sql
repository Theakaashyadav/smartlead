CREATE TABLE "Organization" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "Organization" ("id", "name") VALUES ('legacy', 'My Organisation');

-- CreateTable
CREATE TABLE "User" (
    "organizationId" TEXT NOT NULL DEFAULT 'legacy',
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "email" TEXT,
    "phone" TEXT,
    "pinHash" TEXT,
    "passwordHash" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'EXECUTIVE',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "totpSecret" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "User_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AuthSession" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AuthSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ResetToken" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "usedAt" DATETIME,
    CONSTRAINT "ResetToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "SheetAccess" (
    "userId" TEXT NOT NULL,
    "sheetId" TEXT NOT NULL,

    PRIMARY KEY ("userId", "sheetId"),
    CONSTRAINT "SheetAccess_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "SheetAccess_sheetId_fkey" FOREIGN KEY ("sheetId") REFERENCES "Sheet" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "GoogleCredential" (
    "organizationId" TEXT NOT NULL DEFAULT 'legacy',
    "id" TEXT NOT NULL PRIMARY KEY,
    "label" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "encryptedValue" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GoogleCredential_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Sheet" (
    "organizationId" TEXT NOT NULL DEFAULT 'legacy',
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "project" TEXT NOT NULL,
    "sendFeedbackLink" BOOLEAN NOT NULL DEFAULT true,
    "spreadsheetId" TEXT NOT NULL,
    "worksheetId" INTEGER NOT NULL DEFAULT 0,
    "worksheetName" TEXT NOT NULL DEFAULT 'Sheet1',
    "connectionType" TEXT NOT NULL DEFAULT 'SERVICE_ACCOUNT',
    "credentialId" TEXT,
    "columnMapping" JSONB NOT NULL,
    "managedColumnsApproved" BOOLEAN NOT NULL DEFAULT false,
    "sourceSummary" JSONB,
    "syncInterval" INTEGER NOT NULL DEFAULT 180,
    "lastSyncAt" DATETIME,
    "syncStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "lastSyncError" TEXT,
    "lastImported" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Sheet_credentialId_fkey" FOREIGN KEY ("credentialId") REFERENCES "GoogleCredential" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Sheet_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Sender" (
    "organizationId" TEXT NOT NULL DEFAULT 'legacy',
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "phone" TEXT,
    "provider" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DISCONNECTED',
    "encryptedCredentials" TEXT,
    "qrCode" TEXT,
    "lastConnectedAt" DATETIME,
    "lastError" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Sender_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Employee" (
    "organizationId" TEXT NOT NULL DEFAULT 'legacy',
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "department" TEXT NOT NULL DEFAULT 'Sales',
    "role" TEXT NOT NULL DEFAULT 'Sales Executive',
    "projects" JSONB NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "dailyLimit" INTEGER NOT NULL DEFAULT 50,
    "capacity" INTEGER NOT NULL DEFAULT 100,
    "remarks" TEXT NOT NULL DEFAULT '',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Employee_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Employee_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "DistributionRule" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sheetId" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'ROUND_ROBIN',
    "senderId" TEXT,
    "cursor" INTEGER NOT NULL DEFAULT 0,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "template" TEXT NOT NULL,
    "metaTemplate" TEXT,
    "metaLanguage" TEXT NOT NULL DEFAULT 'en',
    "notificationPhone" TEXT,
    "executiveNotificationPhone" TEXT,
    CONSTRAINT "DistributionRule_sheetId_fkey" FOREIGN KEY ("sheetId") REFERENCES "Sheet" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "DistributionRule_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "Sender" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "RuleRecipient" (
    "ruleId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "weight" INTEGER NOT NULL DEFAULT 0,
    "position" INTEGER NOT NULL DEFAULT 0,

    PRIMARY KEY ("ruleId", "employeeId"),
    CONSTRAINT "RuleRecipient_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "DistributionRule" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "RuleRecipient_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Lead" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sheetId" TEXT NOT NULL,
    "stableSourceId" TEXT NOT NULL,
    "metadataId" INTEGER,
    "sourceRow" INTEGER NOT NULL,
    "sourceFingerprint" TEXT NOT NULL,
    "sourceData" JSONB,
    "sourceDeleted" BOOLEAN NOT NULL DEFAULT false,
    "customerName" TEXT NOT NULL,
    "mobile" TEXT NOT NULL,
    "email" TEXT,
    "project" TEXT NOT NULL,
    "location" TEXT,
    "budget" TEXT,
    "source" TEXT,
    "requirement" TEXT,
    "leadDate" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL DEFAULT 'New',
    "interest" TEXT,
    "lastFeedback" TEXT,
    "nextFollowupAt" DATETIME,
    "lastContactAt" DATETIME,
    "version" INTEGER NOT NULL DEFAULT 0,
    "writebackStatus" TEXT NOT NULL DEFAULT 'SYNCED',
    "managedSnapshot" JSONB,
    "redactedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Lead_sheetId_fkey" FOREIGN KEY ("sheetId") REFERENCES "Sheet" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Assignment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "leadId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "assignedBy" TEXT,
    "isPrimary" BOOLEAN NOT NULL DEFAULT true,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "generation" INTEGER NOT NULL DEFAULT 1,
    "assignedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Assignment_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Assignment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "FeedbackToken" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "assignmentId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "revokedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FeedbackToken_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "Assignment" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "FeedbackLink" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tokenHash" TEXT NOT NULL,
    "sheetId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "assignmentId" TEXT NOT NULL,
    "encryptedSourceId" TEXT NOT NULL,
    "sourceHash" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "outputHash" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "revokedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "FeedbackLink_tokenHash_key" ON "FeedbackLink"("tokenHash");
CREATE INDEX "FeedbackLink_sheetId_sourceHash_idx" ON "FeedbackLink"("sheetId","sourceHash");
CREATE INDEX "FeedbackLink_leadId_idx" ON "FeedbackLink"("leadId");

CREATE TABLE "Message" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "idempotencyKey" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "assignmentId" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "encryptedBody" TEXT NOT NULL,
    "providerMessageId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "uncertain" BOOLEAN NOT NULL DEFAULT false,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "queuedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "submittedAt" DATETIME,
    "sentAt" DATETIME,
    "deliveredAt" DATETIME,
    "readAt" DATETIME,
    "failedAt" DATETIME,
    "lastAttemptAt" DATETIME,
    "failureReason" TEXT,
    "notificationPhone" TEXT,
    "notificationName" TEXT,
    "notificationStatus" TEXT,
    "notificationProviderMessageId" TEXT,
    "notificationAttemptCount" INTEGER NOT NULL DEFAULT 0,
    "notificationLastAttemptAt" DATETIME,
    "notificationSubmittedAt" DATETIME,
    "notificationFailureReason" TEXT,
    "notificationUncertain" BOOLEAN NOT NULL DEFAULT false,
    "executiveNotificationPhone" TEXT,
    "executiveNotificationStatus" TEXT,
    "executiveNotificationProviderMessageId" TEXT,
    "executiveNotificationAttemptCount" INTEGER NOT NULL DEFAULT 0,
    "executiveNotificationLastAttemptAt" DATETIME,
    "executiveNotificationSubmittedAt" DATETIME,
    "executiveNotificationFailureReason" TEXT,
    "executiveNotificationUncertain" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "Message_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Message_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "Assignment" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Message_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "Sender" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Feedback" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "leadId" TEXT NOT NULL,
    "assignmentId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "remarks" TEXT NOT NULL,
    "interest" TEXT,
    "callOutcome" TEXT,
    "contactMethod" TEXT,
    "siteVisitAt" DATETIME,
    "expectedBudget" TEXT,
    "nextFollowupAt" DATETIME,
    "submittedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Feedback_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Feedback_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "Assignment" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Followup" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "leadId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "scheduledAt" DATETIME NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "notes" TEXT,
    "completedAt" DATETIME,
    "remindedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Followup_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Followup_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Job" (
    "organizationId" TEXT NOT NULL DEFAULT 'legacy',
    "id" TEXT NOT NULL PRIMARY KEY,
    "key" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "runAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedAt" DATETIME,
    "lockToken" TEXT,
    "error" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Job_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "SyncLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sheetId" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "details" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SyncLog_sheetId_fkey" FOREIGN KEY ("sheetId") REFERENCES "Sheet" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT,
    "metadata" JSONB,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "Setting" (
    "key" TEXT NOT NULL PRIMARY KEY,
    "value" JSONB NOT NULL
);

-- CreateTable
CREATE TABLE "RateLimit" (
    "key" TEXT NOT NULL PRIMARY KEY,
    "count" INTEGER NOT NULL DEFAULT 1,
    "expiresAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");
CREATE UNIQUE INDEX "User_phone_key" ON "User"("phone");

-- CreateIndex
CREATE INDEX "AuthSession_userId_idx" ON "AuthSession"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "Sheet_organizationId_spreadsheetId_worksheetId_key" ON "Sheet"("organizationId", "spreadsheetId", "worksheetId");

-- CreateIndex
CREATE UNIQUE INDEX "Employee_userId_key" ON "Employee"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "Employee_organizationId_phone_key" ON "Employee"("organizationId", "phone");

-- CreateIndex
CREATE UNIQUE INDEX "DistributionRule_sheetId_key" ON "DistributionRule"("sheetId");

-- CreateIndex
CREATE INDEX "Lead_sheetId_status_createdAt_idx" ON "Lead"("sheetId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "Lead_mobile_idx" ON "Lead"("mobile");

-- CreateIndex
CREATE INDEX "Lead_nextFollowupAt_idx" ON "Lead"("nextFollowupAt");

-- CreateIndex
CREATE UNIQUE INDEX "Lead_sheetId_stableSourceId_key" ON "Lead"("sheetId", "stableSourceId");

-- CreateIndex
CREATE INDEX "Assignment_employeeId_active_idx" ON "Assignment"("employeeId", "active");

-- CreateIndex
CREATE UNIQUE INDEX "Assignment_leadId_employeeId_generation_key" ON "Assignment"("leadId", "employeeId", "generation");

-- CreateIndex
CREATE UNIQUE INDEX "FeedbackToken_tokenHash_key" ON "FeedbackToken"("tokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "Message_idempotencyKey_key" ON "Message"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "Message_providerMessageId_key" ON "Message"("providerMessageId");

-- CreateIndex
CREATE INDEX "Message_status_queuedAt_idx" ON "Message"("status", "queuedAt");

-- CreateIndex
CREATE INDEX "Feedback_leadId_submittedAt_idx" ON "Feedback"("leadId", "submittedAt");

-- CreateIndex
CREATE INDEX "Followup_status_scheduledAt_idx" ON "Followup"("status", "scheduledAt");

-- CreateIndex
CREATE UNIQUE INDEX "Job_key_key" ON "Job"("key");

-- CreateIndex
CREATE INDEX "Job_status_runAt_idx" ON "Job"("status", "runAt");

-- CreateIndex
CREATE INDEX "SyncLog_sheetId_createdAt_idx" ON "SyncLog"("sheetId", "createdAt");

-- CreateIndex
CREATE INDEX "AuditLog_entityType_entityId_idx" ON "AuditLog"("entityType", "entityId");

-- Independent WhatsApp ad-inquiry questionnaires.

CREATE TABLE IF NOT EXISTS "WhatsAppFollowupRule" (
 "id" TEXT NOT NULL PRIMARY KEY, "organizationId" TEXT NOT NULL, "senderId" TEXT NOT NULL,
 "name" TEXT NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT false, "activatedAt" DATETIME,
 "config" JSONB NOT NULL, "cursor" INTEGER NOT NULL DEFAULT 0, "version" INTEGER NOT NULL DEFAULT 1,
 "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "WhatsAppFollowupRule_senderId_idx" ON "WhatsAppFollowupRule"("senderId");
CREATE INDEX IF NOT EXISTS "WhatsAppFollowupRule_organizationId_createdAt_idx" ON "WhatsAppFollowupRule"("organizationId","createdAt");
CREATE TABLE IF NOT EXISTS "WhatsAppFollowupConversation" (
 "id" TEXT NOT NULL PRIMARY KEY, "organizationId" TEXT NOT NULL, "ruleId" TEXT NOT NULL, "senderId" TEXT NOT NULL,
 "phone" TEXT NOT NULL, "name" TEXT NOT NULL, "project" TEXT NOT NULL, "ad" JSONB, "config" JSONB NOT NULL,
 "answers" JSONB NOT NULL, "recipient" JSONB, "status" TEXT NOT NULL DEFAULT 'ASKING', "resumeStatus" TEXT,
 "forwardStatus" TEXT NOT NULL DEFAULT 'NOT_READY', "questionIndex" INTEGER NOT NULL DEFAULT 0,
 "questionSentAt" DATETIME, "lastInboundAt" DATETIME NOT NULL, "lastOutboundAt" DATETIME, "completedAt" DATETIME,
 "error" TEXT, "version" INTEGER NOT NULL DEFAULT 1, "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "WhatsAppFollowupConversation_organizationId_startedAt_idx" ON "WhatsAppFollowupConversation"("organizationId","startedAt");
CREATE INDEX IF NOT EXISTS "WhatsAppFollowupConversation_ruleId_phone_startedAt_idx" ON "WhatsAppFollowupConversation"("ruleId","phone","startedAt");
CREATE INDEX IF NOT EXISTS "WhatsAppFollowupConversation_senderId_phone_startedAt_idx" ON "WhatsAppFollowupConversation"("senderId","phone","startedAt");
CREATE INDEX IF NOT EXISTS "WhatsAppFollowupConversation_status_updatedAt_idx" ON "WhatsAppFollowupConversation"("status","updatedAt");
CREATE TABLE IF NOT EXISTS "WhatsAppFollowupIncoming" (
 "id" TEXT NOT NULL PRIMARY KEY, "organizationId" TEXT NOT NULL, "conversationId" TEXT NOT NULL,
 "senderId" TEXT NOT NULL, "providerMessageId" TEXT NOT NULL, "encryptedBody" TEXT NOT NULL,
 "hasMedia" BOOLEAN NOT NULL DEFAULT false, "questionIndex" INTEGER, "processed" BOOLEAN NOT NULL DEFAULT false,
 "timestamp" DATETIME NOT NULL, "receivedAt" DATETIME NOT NULL
);
CREATE INDEX IF NOT EXISTS "WhatsAppFollowupIncoming_conversationId_questionIndex_processed_idx" ON "WhatsAppFollowupIncoming"("conversationId","questionIndex","processed");
CREATE TABLE IF NOT EXISTS "WhatsAppFollowupMessage" (
 "id" TEXT NOT NULL PRIMARY KEY, "organizationId" TEXT NOT NULL, "conversationId" TEXT NOT NULL,
 "senderId" TEXT NOT NULL, "kind" TEXT NOT NULL, "questionIndex" INTEGER, "recipient" TEXT NOT NULL,
 "encryptedBody" TEXT NOT NULL, "encryptedPayload" TEXT, "dependsOnId" TEXT, "status" TEXT NOT NULL DEFAULT 'QUEUED',
 "attemptCount" INTEGER NOT NULL DEFAULT 0, "processingAt" DATETIME, "sendStartedAt" DATETIME, "claimToken" TEXT,
 "providerMessageId" TEXT, "submittedAt" DATETIME, "error" TEXT, "manualResolution" TEXT,
 "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "WhatsAppFollowupMessage_conversationId_status_idx" ON "WhatsAppFollowupMessage"("conversationId","status");
CREATE INDEX IF NOT EXISTS "WhatsAppFollowupMessage_status_processingAt_idx" ON "WhatsAppFollowupMessage"("status","processingAt");
CREATE INDEX IF NOT EXISTS "WhatsAppFollowupMessage_senderId_providerMessageId_idx" ON "WhatsAppFollowupMessage"("senderId","providerMessageId");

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
