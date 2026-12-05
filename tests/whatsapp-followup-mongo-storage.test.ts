import {beforeEach,expect,it,vi} from 'vitest';

const storage=vi.hoisted(()=>{
  const createIndexes=vi.fn(async(_indexes:unknown)=>[]),createIndex=vi.fn(async(_key:Record<string,number>)=>''),dropIndex=vi.fn(async(_name:string)=>{});
  const listIndexes=vi.fn(()=>({toArray:async()=>[]}));
  const rules={createIndexes,createIndex,dropIndex,listIndexes};
  const other={createIndexes:vi.fn(async()=>[]),createIndex:vi.fn(async()=> '')};
  return {rules,other,collection:vi.fn((name:string)=>name==='whatsapp_followup_rules'?rules:other)};
});
vi.mock('@/lib/db',()=>({db:{},usingSQLite:false}));
vi.mock('@/lib/mongo-storage',()=>({mongoDatabase:async()=>({collection:storage.collection})}));

beforeEach(()=>{vi.resetModules();vi.clearAllMocks();storage.rules.dropIndex.mockReset();storage.rules.dropIndex.mockResolvedValue(undefined);});

it('removes only legacy unique sender indexes before allowing several flows per account',async()=>{
  storage.rules.listIndexes.mockReturnValue({toArray:async()=>[
    {name:'_id_',key:{_id:1},unique:true},
    {name:'senderId_unique',key:{senderId:1},unique:true},
    {name:'WhatsAppFollowupRule_senderId_key',key:{senderId:1},unique:true},
    {name:'senderId_1',key:{senderId:1}},
    {name:'unrelated_unique',key:{senderId:1,name:1},unique:true},
  ]} as never);
  const {ensureWhatsAppFollowupStorage}=await import('@/lib/whatsapp-followup-storage');
  await ensureWhatsAppFollowupStorage();
  expect(storage.rules.dropIndex.mock.calls.map(call=>call[0])).toEqual(['senderId_unique','WhatsAppFollowupRule_senderId_key']);
  expect(storage.rules.createIndex).toHaveBeenCalledExactlyOnceWith({senderId:1});
  expect(storage.other.createIndexes).toHaveBeenCalledWith(expect.arrayContaining([{key:{senderId:1,phone:1,startedAt:-1}},{key:{ruleId:1,phone:1,startedAt:-1}}]));
  expect(storage.collection.mock.calls.map(call=>call[0])).toContain('whatsapp_followup_messages');
  await ensureWhatsAppFollowupStorage();
  expect(storage.rules.listIndexes).toHaveBeenCalledTimes(1);
});

it('accepts another worker having already removed the legacy constraint',async()=>{
  storage.rules.listIndexes.mockReturnValue({toArray:async()=>[{name:'senderId_unique',key:{senderId:1},unique:true}]} as never);
  storage.rules.dropIndex.mockRejectedValueOnce({code:27});
  const {ensureWhatsAppFollowupStorage}=await import('@/lib/whatsapp-followup-storage');
  await expect(ensureWhatsAppFollowupStorage()).resolves.toBeUndefined();
  expect(storage.rules.createIndex).toHaveBeenCalledWith({senderId:1});
});

it('surfaces migration errors and allows retry after the storage issue is resolved',async()=>{
  storage.rules.listIndexes.mockReturnValue({toArray:async()=>[{name:'senderId_unique',key:{senderId:1},unique:true}]} as never);
  storage.rules.dropIndex.mockRejectedValueOnce(new Error('index operation failed'));
  const {ensureWhatsAppFollowupStorage}=await import('@/lib/whatsapp-followup-storage');
  await expect(ensureWhatsAppFollowupStorage()).rejects.toThrow('index operation failed');
  await expect(ensureWhatsAppFollowupStorage()).resolves.toBeUndefined();
  expect(storage.rules.dropIndex).toHaveBeenCalledTimes(2);
});
