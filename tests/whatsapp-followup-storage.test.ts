import {afterAll,expect,it} from 'vitest';
import {db,usingSQLite} from '@/lib/db';
import {ensureWhatsAppFollowupStorage} from '@/lib/whatsapp-followup-storage';
import {decrypt,encrypt} from '@/lib/security';

afterAll(()=>db.$disconnect());

it.skipIf(!usingSQLite)('upgrades legacy storage for multiple flows and polls while preserving saved rules and queued messages',async()=>{
  const sqlite=db as unknown as import('@/generated/demo').PrismaClient;
  await sqlite.$executeRawUnsafe('DROP INDEX IF EXISTS "WhatsAppFollowupConversation_senderId_phone_startedAt_idx"');
  await sqlite.$executeRawUnsafe('CREATE UNIQUE INDEX IF NOT EXISTS "WhatsAppFollowupRule_senderId_key" ON "WhatsAppFollowupRule"("senderId")');
  const rule=await db.whatsAppFollowupRule.create({data:{id:'legacy-flow',organizationId:'legacy',senderId:'shared-account',name:'Stay enquiry',config:{triggerMessage:'Thank you for your stay enquiry'}}});
  const encryptedBody=encrypt('Previously queued question');
  await db.whatsAppFollowupMessage.create({data:{id:'legacy-question',organizationId:'legacy',conversationId:'legacy-conversation',senderId:'legacy-sender',kind:'QUESTION',recipient:'+919876543211',encryptedBody}});
  await sqlite.$executeRawUnsafe('ALTER TABLE "WhatsAppFollowupMessage" DROP COLUMN "encryptedPayload"');

  await ensureWhatsAppFollowupStorage();
  expect(await db.whatsAppFollowupRule.findUniqueOrThrow({where:{id:rule.id}})).toMatchObject({name:rule.name,config:rule.config});
  await db.whatsAppFollowupRule.create({data:{id:'second-flow',organizationId:'legacy',senderId:rule.senderId,name:'Event enquiry',config:{triggerMessage:'Thank you for your event enquiry'}}});
  expect(await db.whatsAppFollowupRule.count({where:{senderId:rule.senderId}})).toBe(2);
  const indexes=await sqlite.$queryRawUnsafe<Array<{name:string;unique:number|bigint}>>('PRAGMA index_list("WhatsAppFollowupRule")');
  expect(indexes.some(index=>index.name==='WhatsAppFollowupRule_senderId_key')).toBe(false);
  expect(Number(indexes.find(index=>index.name==='WhatsAppFollowupRule_senderId_idx')?.unique)).toBe(0);
  const conversationIndexes=await sqlite.$queryRawUnsafe<Array<{name:string;unique:number|bigint}>>('PRAGMA index_list("WhatsAppFollowupConversation")');
  expect(Number(conversationIndexes.find(index=>index.name==='WhatsAppFollowupConversation_senderId_phone_startedAt_idx')?.unique)).toBe(0);
  expect(conversationIndexes.some(index=>index.name==='WhatsAppFollowupConversation_ruleId_phone_startedAt_idx')).toBe(true);
  expect(await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:'legacy-question'}})).toMatchObject({encryptedBody,encryptedPayload:null,status:'QUEUED'});

  const payload=encrypt(JSON.stringify({kind:'POLL',options:['Yes','No'],secret:'isolated-test-secret'}));
  await db.whatsAppFollowupMessage.update({where:{id:'legacy-question'},data:{encryptedPayload:payload}});
  await ensureWhatsAppFollowupStorage();
  const preserved=await db.whatsAppFollowupMessage.findUniqueOrThrow({where:{id:'legacy-question'}});
  expect(preserved.encryptedBody).toBe(encryptedBody);
  expect(decrypt(preserved.encryptedPayload!)).toContain('isolated-test-secret');
  const columns=await sqlite.$queryRawUnsafe<Array<{name:string}>>('PRAGMA table_info("WhatsAppFollowupMessage")');
  expect(columns.filter(column=>column.name==='encryptedPayload')).toHaveLength(1);
});
