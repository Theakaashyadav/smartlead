import type { AuthenticationState, SignalDataSet, SignalDataTypeMap } from 'baileys';
import type { AnyBulkWriteOperation } from 'mongodb';
import { db, usingSQLite } from './db';
import { mongoDatabase } from './mongo-storage';
import { AppError, decrypt, encrypt, hash } from './security';

const pendingWrites = new Map<string, Set<Promise<void>>>();
const KEY_CACHE_LIMIT = 4096;
type AuthDocument = { _id: string; value: { encrypted: string } };

// Errored sockets may have left the provider's session map while their last
// database write is still running. Cleanup must account for those writes too.
export async function flushSocketAuthWrites(senderId: string) {
  await Promise.allSettled([...(pendingWrites.get(senderId) || [])]);
}

export async function socketAuthState(senderId: string) {
  const { BufferJSON, initAuthCreds, proto } = await import('baileys');
  const prefix = `whatsapp-socket-auth:${senderId}:`;
  const keyName = (type: string, id: string) => `${prefix}${type}:${hash(id)}`;
  let writes = Promise.resolve();
  let active = true;
  // Cache committed snapshots, not mutable Signal buffers supplied by callers.
  const cache = new Map<string, string | null>();
  const remember = (key: string, json: string | null) => {
    cache.delete(key); cache.set(key, json);
    while (cache.size > KEY_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  };
  const serialize = (value: unknown) => JSON.stringify(value, BufferJSON.replacer);
  const decode = (value: unknown): any => {
    try {
      if (!value || typeof value !== 'object' || !('encrypted' in value) || typeof value.encrypted !== 'string') throw new Error();
      return JSON.parse(decrypt(value.encrypted), BufferJSON.reviver);
    } catch {
      throw new AppError(503, 'The saved WhatsApp connection could not be decrypted. Restore the original encryption key or disconnect and link again.');
    }
  };
  const write = (task: () => Promise<void>) => {
    // Keep failures sticky: continuing after losing a Signal key can corrupt a session.
    writes = writes.then(async () => { if (active) await task(); });
    const pending = pendingWrites.get(senderId) || new Set<Promise<void>>();
    pendingWrites.set(senderId, pending); pending.add(writes);
    const tracked = writes;
    const release = () => {
      pending.delete(tracked);
      if (!pending.size && pendingWrites.get(senderId) === pending) pendingWrites.delete(senderId);
    };
    void tracked.then(release, release);
    return writes;
  };
  const save = async (key: string, json: string) => {
    const value = { encrypted: encrypt(json) };
    await db.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
  };
  const stored = await db.setting.findUnique({ where: { key: `${prefix}creds` } });
  const state: AuthenticationState = {
    creds: stored ? decode(stored.value) : initAuthCreds(),
    keys: {
      async get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
        const observed = writes;
        await observed;
        if (!active) return {};
        if (observed !== writes) return state.keys.get(type, ids);
        const values = new Map<string, string | null>();
        const missing: string[] = [];
        for (const key of new Set(ids.map(id => keyName(type, id)))) {
          if (cache.has(key)) { const json = cache.get(key)!; values.set(key, json); remember(key, json); }
          else missing.push(key);
        }
        if (missing.length) {
          const rows = await db.setting.findMany({ where: { key: { in: missing } } });
          if (!active) return {};
          // A write queued during this query can make its snapshot stale. Wait
          // for that commit before returning or caching the older database read.
          if (observed !== writes) return state.keys.get(type, ids);
          const indexed = new Map(rows.map(row => [row.key, row.value]));
          for (const key of missing) {
            const value = indexed.get(key);
            const json = value === undefined ? null : serialize(decode(value));
            values.set(key, json); remember(key, json);
          }
        }
        const result: { [id: string]: SignalDataTypeMap[T] } = {};
        for (const id of ids) {
          const json = values.get(keyName(type, id));
          if (json == null) continue;
          const decoded = JSON.parse(json, BufferJSON.reviver);
          result[id] = type === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(decoded) : decoded;
        }
        return result;
      },
      set(data: SignalDataSet) {
        // Snapshot buffers before entering the write queue; the caller can reuse them.
        const entries = Object.entries(data).flatMap(([type, keys]) => Object.entries(keys || {}).map(([id, value]) => ({
          key: keyName(type, id), json: value == null ? null : serialize(value),
        })));
        if (!entries.length) return writes;
        return write(async () => {
          if (usingSQLite) for (const { key, json } of entries) {
            if (!active) return;
            if (json === null) await db.setting.deleteMany({ where: { key } });
            else await save(key, json);
          } else {
            // First login commits 812 pre-keys. One database round trip per key
            // can exceed the SDK's upload deadline on hosted MongoDB.
            const database = await mongoDatabase();
            if (!active) return;
            const operations: AnyBulkWriteOperation<AuthDocument>[] = entries.map(({ key, json }) => json === null
              ? { deleteOne: { filter: { _id: key } } }
              : { updateOne: { filter: { _id: key }, update: { $set: { value: { encrypted: encrypt(json) } } }, upsert: true } });
            await database.client.withSession(session => session.withTransaction(async () => {
              if (active) await database.collection<AuthDocument>('settings').bulkWrite(operations, { session, ordered: true });
            }, { writeConcern: { w: 'majority' }, maxCommitTimeMS: 10000 }));
          }
          if (active) for (const { key, json } of entries) remember(key, json);
        });
      },
    },
  };
  return {
    state,
    saveCreds() {
      const json = serialize(state.creds);
      return write(() => save(`${prefix}creds`, json));
    },
    flush: () => writes,
    // A cancelled socket may finish protocol work after logout. Ignore its
    // queued and future writes so it cannot recreate the deleted identity.
    dispose() { active = false; cache.clear(); },
  };
}

export async function clearSocketAuth(senderId: string) {
  await flushSocketAuthWrites(senderId);
  await db.setting.deleteMany({ where: { key: { startsWith: `whatsapp-socket-auth:${senderId}:` } } });
}
