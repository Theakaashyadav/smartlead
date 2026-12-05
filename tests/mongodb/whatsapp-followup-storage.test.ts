import {afterAll,expect,it} from 'vitest';
import {db} from '@/lib/db';
import {closeMongoStorage,mongoDatabase} from '@/lib/mongo-storage';
import {ensureWhatsAppFollowupStorage} from '@/lib/whatsapp-followup-storage';

afterAll(async()=>{await db.$disconnect();await closeMongoStorage();});

it('migrates the legacy Mongo account constraint without changing rules or other unique indexes',async()=>{
  const database=await mongoDatabase(),rules=database.collection('whatsapp_followup_rules');
  const rule=await db.whatsAppFollowupRule.create({data:{id:'mongo-legacy-followup',organizationId:'legacy',senderId:'mongo-shared-account',name:'Stay enquiries',config:{triggerMessage:'Thank you for your stay enquiry'}}});
  await rules.createIndex({senderId:1},{name:'senderId_unique',unique:true});
  await rules.createIndex({organizationId:1,name:1},{name:'storage_test_flow_name_unique',unique:true});

  await ensureWhatsAppFollowupStorage();
  expect(await db.whatsAppFollowupRule.findUniqueOrThrow({where:{id:rule.id}})).toMatchObject({name:rule.name,config:rule.config});
  await db.whatsAppFollowupRule.create({data:{id:'mongo-second-followup',organizationId:'legacy',senderId:rule.senderId,name:'Event enquiries',config:{triggerMessage:'Thank you for your event enquiry'}}});
  expect(await db.whatsAppFollowupRule.count({where:{senderId:rule.senderId}})).toBe(2);
  const indexes=await rules.listIndexes().toArray();
  expect(indexes.some(index=>index.name==='senderId_unique')).toBe(false);
  expect(indexes.find(index=>index.name==='senderId_1')?.unique).toBeUndefined();
  expect(indexes.find(index=>index.name==='storage_test_flow_name_unique')?.unique).toBe(true);
  await rules.dropIndex('storage_test_flow_name_unique');
});
