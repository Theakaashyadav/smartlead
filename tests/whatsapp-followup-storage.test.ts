import {afterAll,expect,it} from 'vitest';
import {db,usingSQLite} from '@/lib/db';
import {ensureWhatsAppFollowupStorage} from '@/lib/whatsapp-followup-storage';
import {decrypt,encrypt} from '@/lib/security';

afterAll(()=>db.$disconnect());

it.skipIf(!usingSQLite)('adds encrypted poll storage to an existing outbox without changing its queued message',async()=>{
  const sqlite=db as unknown as import('@/generated/demo').PrismaClient;
  const encryptedBody=encrypt('Previously queued question');
  await db.whatsAppFollowupMessage.create({data:{id:'legacy-question',organizationId:'legacy',conversationId:'legacy-conversation',senderId:'legacy-sender',kind:'QUESTION',recipient:'+919876543211',encryptedBody}});
  await sqlite.$executeRawUnsafe('ALTER TABLE "WhatsAppFollowupMessage" DROP COLUMN "encryptedPayload"');

  await ensureWhatsAppFollowupStorage();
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
