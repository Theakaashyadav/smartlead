import {afterAll,expect,it} from 'vitest';
import {db,usingSQLite} from '@/lib/db';
import {bulkMessagingSchema,ensureBulkMessagingStorage} from '@/lib/bulk-messaging-storage';
import {closeMongoStorage,initializeMongoDatabase,mongoDatabase} from '@/lib/mongo-storage';
import {decrypt,encrypt} from '@/lib/security';

afterAll(async()=>{await db.$disconnect();await closeMongoStorage();});

it('initializes bulk storage repeatedly without losing saved campaigns or other account settings',async()=>{
  const marker='bulk-storage-existing-account-setting';
  await db.setting.create({data:{key:marker,value:{keep:'linked account settings'}}});
  if(usingSQLite){
    const sqlite=db as unknown as import('@/generated/demo').PrismaClient;
    await sqlite.$executeRawUnsafe('DROP TABLE "WhatsAppBulkMessage"');
    await sqlite.$executeRawUnsafe('DROP TABLE "WhatsAppBulkCampaign"');
  }
  await ensureBulkMessagingStorage();
  const encryptedBody=encrypt('A saved campaign message');
  const encryptedAttachment=encrypt(Buffer.from('A saved attachment').toString('base64'));
  const campaign=await db.whatsAppBulkCampaign.create({data:{organizationId:'legacy',senderId:'bulk-storage-sender',name:'Saved draft',encryptedBody,encryptedAttachment,attachmentName:'offer.txt',attachmentMime:'text/plain',attachmentSize:18,fingerprint:'storage-fixture',recipientCount:1}});
  const recipient=await db.whatsAppBulkMessage.create({data:{organizationId:'legacy',campaignId:campaign.id,senderId:campaign.senderId,phone:'+919876543211',position:0}});

  if(usingSQLite){
    const sqlite=db as unknown as import('@/generated/demo').PrismaClient;
    // Re-run the actual startup DDL to model a fresh worker process.
    for(const statement of bulkMessagingSchema.split(';').map(value=>value.trim()).filter(Boolean))await sqlite.$executeRawUnsafe(statement);
    const indexes=await sqlite.$queryRawUnsafe<Array<{name:string;unique:number|bigint}>>('PRAGMA index_list("WhatsAppBulkMessage")');
    expect(Number(indexes.find(index=>index.name==='WhatsAppBulkMessage_campaignId_position_key')?.unique)).toBe(1);
  }else{
    const database=await mongoDatabase();
    // db:setup and worker startup must agree about compound unique index names.
    await initializeMongoDatabase(database);
    const indexes=await database.collection('whatsapp_bulk_messages').listIndexes().toArray();
    expect(indexes.filter(index=>index.unique&&index.key.campaignId===1&&index.key.position===1)).toHaveLength(1);
    expect(indexes.find(index=>index.key.campaignId===1&&index.key.position===1)?.name).toBe('campaignId_position_unique');
  }
  await ensureBulkMessagingStorage();
  const saved=await db.whatsAppBulkCampaign.findUniqueOrThrow({where:{id:campaign.id}});
  expect(saved).toMatchObject({status:'DRAFT',encryptedBody,encryptedAttachment,recipientCount:1});
  expect(decrypt(saved.encryptedBody)).toBe('A saved campaign message');
  expect(await db.whatsAppBulkMessage.findUniqueOrThrow({where:{id:recipient.id}})).toMatchObject({status:'PENDING',attempts:0,phone:recipient.phone});
  expect((await db.setting.findUniqueOrThrow({where:{key:marker}})).value).toEqual({keep:'linked account settings'});
  await expect(db.whatsAppBulkMessage.create({data:{organizationId:'legacy',campaignId:campaign.id,senderId:campaign.senderId,phone:'+919876543212',position:0}})).rejects.toMatchObject({code:'P2002'});
});
