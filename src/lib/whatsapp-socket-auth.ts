import type { AuthenticationState, SignalDataSet, SignalDataTypeMap } from 'baileys';
import { db } from './db';
import { AppError, decrypt, encrypt, hash } from './security';

const pendingWrites = new Map<string, Set<Promise<void>>>();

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
        await writes;
        const rows = await db.setting.findMany({ where: { key: { in: ids.map(id => keyName(type, id)) } } });
        const indexed = new Map(rows.map(row => [row.key, row.value]));
        const result: { [id: string]: SignalDataTypeMap[T] } = {};
        for (const id of ids) {
          const value = indexed.get(keyName(type, id));
          if (value === undefined) continue;
          const decoded = decode(value);
          result[id] = type === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(decoded) : decoded;
        }
        return result;
      },
      set(data: SignalDataSet) {
        // Snapshot buffers before entering the write queue; the caller can reuse them.
        const entries = Object.entries(data).flatMap(([type, keys]) => Object.entries(keys || {}).map(([id, value]) => ({
          key: keyName(type, id), json: value == null ? null : serialize(value),
        })));
        return write(async () => {
          for (const { key, json } of entries) {
            if (!active) return;
            if (json === null) await db.setting.deleteMany({ where: { key } });
            else await save(key, json);
          }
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
    dispose() { active = false; },
  };
}

export async function clearSocketAuth(senderId: string) {
  await flushSocketAuthWrites(senderId);
  await db.setting.deleteMany({ where: { key: { startsWith: `whatsapp-socket-auth:${senderId}:` } } });
}
