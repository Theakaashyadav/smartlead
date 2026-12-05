import type { AnyMessageContent, Contact, GroupMetadata, WASocket, WAMessage, WAVersion } from 'baileys';
import type { Sender } from '@/generated/mongo';
import QRCode from 'qrcode';
import pino from 'pino';
import { db, databaseTransaction } from './db';
import { queueDeliveryWriteback } from './delivery';
import { AppError, decrypt } from './security';
import { phoneSchema } from './validation';
import { isWhatsAppGroup, mergeWhatsAppContact, type WhatsAppContact } from './simple-shared';
import { socketAuthState } from './whatsapp-socket-auth';
import { clearWhatsAppLoginData } from './whatsapp-login-data';
import { UncertainDelivery, prepareWhatsAppAttachment, type SendInput, type WhatsAppProvider } from './whatsapp';
import {reserveSocketFollowupPoll,restoredSocketFollowupPoll} from './whatsapp-followup-polls';
import { redactSessionLogs } from './session-log-redaction';
import { captureSocketAdMetadata, clearIncomingAdContext, normalizeSocketIncomingMessage, persistIncomingMessage } from './whatsapp-incoming';
import { assertMessageSubmission } from './message-submission';

type Session = {
  id: string; stopped: boolean; connected: boolean; attempts: number; pairing: boolean;
  phase: string;
  auth?: Awaited<ReturnType<typeof socketAuthState>>; socket?: WASocket;
  opening?: Promise<void>; retry?: ReturnType<typeof setTimeout>; deadline?: ReturnType<typeof setTimeout>;
  events: Promise<void>; background: Promise<void>; incoming:Promise<void>; warming?: Promise<void>;
  contactsLoaded: boolean;
  contacts: Map<string, WhatsAppContact>; recipients: Map<string, { jid: string; expiresAt: number }>;
  recentMessages: Map<string,{body:string;content?:import('baileys').WAMessageContent;mediaRecipient?:string;expiresAt:number}>;
  pendingContacts: Map<string, Partial<Contact>>; contactMappings: Map<string,string>; namesHydrated: boolean; refreshingContacts?: Promise<void>;
  missingContactKeys: Set<string>; requestedContactKeys: Map<string,number>; contactSyncBlocked: boolean;
  contactSyncError: string | null; contactSyncStatus: 'READY' | 'SYNCING' | 'WAITING_PHONE' | 'ERROR';
};
const sessions = new Map<string, Session>();
const disconnecting = new Map<string, Promise<void>>();
// Keep started writes visible even if an errored socket has already been
// removed from sessions. Logout must also fence that retired socket's writes.
const contactWrites = new Map<string, Set<Promise<unknown>>>();
const CONNECTION_TIMEOUT_MS = 60000;
const VERSION_CACHE_MS = 15 * 60000;
const CONTACT_COLLECTION = 'critical_unblock_low';
const CONTACT_KEY_RETRY_MS = 24 * 60 * 60000;
let versionCache: { version: WAVersion; expiresAt: number } | undefined;
let versionLookup: Promise<{ version: WAVersion; verified: boolean }> | undefined;
const hasLinkedIdentity = (session: Session) => !!(session.auth?.state.creds.me?.id || session.auth?.state.creds.registered);
const providerId = (senderId: string, id: string) => `socket:${senderId}:${id}`;
const phoneFromJid = (jid?: string | null) => {
  if (!jid || !/^(?:\d+)(?::\d+)?@(?:s\.whatsapp\.net|c\.us)$/.test(jid)) return null;
  const result = phoneSchema.safeParse(`+${jid.split('@')[0].split(':')[0]}`);
  return result.success ? result.data : null;
};
const destinationFromJid = (jid?: string | null) => jid && isWhatsAppGroup(jid) ? jid : phoneFromJid(jid);
const normalizedUser = (jid?: string | null) => jid?.replace(/:\d+@/, '@').replace('@c.us', '@s.whatsapp.net');
const ownParticipant = (session: Session, participant: Partial<Contact>) => {
  const own = [session.socket?.user?.id, session.socket?.user?.lid, session.socket?.user?.phoneNumber].map(normalizedUser).filter(Boolean);
  return [participant.id, participant.lid, participant.phoneNumber].some(jid => !!jid && own.includes(normalizedUser(jid)));
};
const update = (id: string, data: Record<string, unknown>) => db.sender.update({ where: { id }, data });
const updateSession = (session: Session, data: Record<string, unknown>) => {
  if (session.stopped || sessions.get(session.id) !== session) return Promise.resolve({ count: 0 });
  return db.sender.updateMany({ where: { id: session.id, status: { not: 'DISCONNECTING' } }, data });
};

async function currentWhatsAppVersion() {
  if (versionCache && versionCache.expiresAt > Date.now()) return { version: versionCache.version, verified: true };
  if (!versionLookup) versionLookup = (async () => {
    const { fetchLatestWaWebVersion, DEFAULT_CONNECTION_CONFIG } = await import('baileys');
    try {
      const result = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(7000) });
      if (result.isLatest && result.version.length === 3 && result.version.every(value => Number.isSafeInteger(value) && value > 0)) {
        versionCache = { version: result.version, expiresAt: Date.now() + VERSION_CACHE_MS };
        console.info(JSON.stringify({ event: 'whatsapp_web_version', source: 'LIVE', version: result.version }));
        return { version: result.version, verified: true };
      }
    } catch { /* Use the last known version while the live endpoint recovers. */ }
    console.error(JSON.stringify({ event: 'whatsapp_version_lookup_failed', reason: 'LIVE_VERSION_UNAVAILABLE' }));
    return { version: versionCache?.version || DEFAULT_CONNECTION_CONFIG.version, verified: false };
  })();
  const lookup = versionLookup;
  try { return await lookup; } finally { if (versionLookup === lookup) versionLookup = undefined; }
}

async function fail(session: Session) {
  session.stopped = true; session.connected = false; clearTimeout(session.retry); clearTimeout(session.deadline);
  session.auth?.dispose();
  session.socket?.end(new Error('WhatsApp connection stopped'));
  if (sessions.get(session.id) !== session) return;
  clearIncomingAdContext(session.id);
  sessions.delete(session.id);
  console.error(JSON.stringify({ event: 'whatsapp_socket_failed', reason: 'CONNECTION_OR_STORAGE' }));
  await db.sender.updateMany({ where: { id: session.id, status: { not: 'DISCONNECTING' } }, data: { status: 'ERROR', qrCode: null, lastError: 'The WhatsApp connection stopped. Check the server database connection, then try again.' } }).catch(() => {});
}

async function saveContacts(session: Session, contacts: Partial<Contact>[]) {
  if (session.stopped) return;
  for (const contact of contacts) {
    const id=contact.id||contact.lid||contact.phoneNumber;
    if(!id||(!id.endsWith('@lid')&&!phoneFromJid(contact.phoneNumber||id)))continue;
    session.pendingContacts.set(id,{...session.pendingContacts.get(id),...Object.fromEntries(Object.entries(contact).filter(([,value])=>value!==undefined))});
    if(contact.lid&&phoneFromJid(contact.phoneNumber||contact.id))session.contactMappings.set(contact.lid,(contact.phoneNumber||contact.id)!);
  }
  for(const [id,contact] of session.pendingContacts){
    let jid = contact.phoneNumber || contact.id || contact.lid;
    if (jid?.endsWith('@lid')) {const lid=jid;jid=session.contactMappings.get(lid)||await session.socket?.signalRepository.lidMapping.getPNForLID(lid)||undefined;if(session.stopped)return;if(jid)session.contactMappings.set(lid,jid);}
    const phone = phoneFromJid(jid);
    if (!phone) continue;
    session.pendingContacts.delete(id);
    if(phone === phoneFromJid(session.socket?.user?.id))continue;
    const previous = session.contacts.get(phone);
    session.contacts.set(phone,mergeWhatsAppContact(previous,phone,contact.name,contact.notify||contact.verifiedName));
  }
  const key = `whatsapp-contacts:${session.id}`;
  const value = { contacts: [...session.contacts.values()].sort((a, b) => a.name.localeCompare(b.name)), pendingContacts:[...session.pendingContacts.values()],nameSyncVersion:session.namesHydrated?3:1,updatedAt: new Date().toISOString(), error: session.contactSyncError, syncStatus: session.contactSyncStatus };
  if (session.stopped) return;
  const write = Promise.resolve(db.setting.upsert({ where: { key }, create: { key, value }, update: { value } }));
  const pending = contactWrites.get(session.id) || new Set<Promise<unknown>>();
  contactWrites.set(session.id, pending); pending.add(write);
  try { await write; } finally {
    pending.delete(write);
    if (!pending.size && contactWrites.get(session.id) === pending) contactWrites.delete(session.id);
  }
}

async function saveGroups(session: Session, groups: Partial<GroupMetadata>[], replace = false) {
  if (session.stopped) return;
  if (replace) {
    const active = new Set(groups.map(group => group.id));
    for (const id of session.contacts.keys()) if (isWhatsAppGroup(id) && !active.has(id)) {
      session.contacts.delete(id); session.recipients.delete(id);
    }
  }
  for (const group of groups) {
    if (!group.id || !isWhatsAppGroup(group.id)) continue;
    const previous = session.contacts.get(group.id);
    session.contacts.set(group.id, { phone: group.id, name: group.subject?.trim().slice(0, 100) || previous?.name || group.id, kind: 'group' });
    session.recipients.delete(group.id);
  }
  await saveContacts(session, []);
}

async function hydrateContacts(session: Session) {
  const cached = await db.setting.findUnique({ where: { key: `whatsapp-contacts:${session.id}` } });
  if (session.stopped) return;
  const value = cached?.value as { contacts?: WhatsAppContact[]; pendingContacts?: Partial<Contact>[]; nameSyncVersion?: number; error?: string | null } | undefined;
  for (const contact of value?.contacts || []) session.contacts.set(contact.phone, contact);
  for (const contact of value?.pendingContacts || []) if (contact.id) session.pendingContacts.set(contact.id, contact);
  // Older caches marked a replay complete even when the SDK had no sync key.
  session.namesHydrated = value?.nameSyncVersion === 3;
  session.contactSyncError = value?.error || null;
}

function clearSessionMemory(session: Session) {
  if(sessions.get(session.id)===session||!sessions.has(session.id))clearIncomingAdContext(session.id);
  session.contacts.clear(); session.recipients.clear(); session.recentMessages.clear();
  session.pendingContacts.clear(); session.contactMappings.clear(); session.namesHydrated = false;
  session.missingContactKeys.clear(); session.requestedContactKeys.clear();
}

async function requestMissingContactKeys(session: Session, socket: WASocket) {
  const now = Date.now();
  const ids = [...session.missingContactKeys].filter(id => !session.requestedContactKeys.has(id) || now - session.requestedContactKeys.get(id)! >= CONTACT_KEY_RETRY_MS).slice(0, 128);
  const keyIds = ids.flatMap(id => {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(id) || id.length > 128) return [];
    const keyId = Buffer.from(id, 'base64');
    return keyId.length && keyId.toString('base64').replace(/=+$/, '') === id.replace(/=+$/, '') ? [{ keyId }] : [];
  });
  const own = normalizedUser(socket.user?.id || session.auth?.state.creds.me?.id);
  if (!keyIds.length || !own || session.stopped || !session.connected || session.socket !== socket) return;
  const { proto } = await import('baileys');
  if (session.stopped || !session.connected || session.socket !== socket) return;
  // Match Baileys' own-peer protocol envelope. This requests keys from the
  // linked phone; it never creates a user-facing message or a new login.
  await socket.relayMessage(own, { protocolMessage: {
    type: proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST,
    appStateSyncKeyRequest: { keyIds },
  } }, { additionalAttributes: { category: 'peer', push_priority: 'high_force' }, additionalNodes: [{ tag: 'meta', attrs: { appdata: 'default' } }] });
  for (const id of ids) session.requestedContactKeys.set(id, now);
  while (session.requestedContactKeys.size > 256) session.requestedContactKeys.delete(session.requestedContactKeys.keys().next().value!);
  console.info(JSON.stringify({ event: 'whatsapp_contact_keys_requested', count: keyIds.length }));
}

async function refreshContactDirectory(session: Session, socket: WASocket) {
  if (!session.refreshingContacts) session.refreshingContacts = (async () => {
    await session.background;
    if (session.stopped || !session.connected || session.socket !== socket) throw new AppError(409, 'WhatsApp is reconnecting; refresh contacts again.', 'DISCONNECTED');
    session.contactSyncStatus = 'SYNCING'; session.contactSyncError = null; session.contactSyncBlocked = false;
    try {
      // Replay only address-book state, preserving login, chat history and groups.
      if (!session.namesHydrated) await socket.authState.keys.set({ 'app-state-sync-version': { [CONTACT_COLLECTION]: null } });
      await socket.resyncAppState([CONTACT_COLLECTION], false);
      await session.background;
      if (session.stopped || !session.connected || session.socket !== socket) throw new AppError(409, 'WhatsApp is reconnecting; refresh contacts again.', 'DISCONNECTED');
      const versions = await socket.authState.keys.get('app-state-sync-version', [CONTACT_COLLECTION]);
      const version = versions[CONTACT_COLLECTION]?.version;
      const complete = typeof version === 'number' && version > 0 && !session.contactSyncBlocked;
      if (!complete) {
        session.namesHydrated = false; session.contactSyncStatus = 'WAITING_PHONE';
        session.contactSyncError = 'WhatsApp has not finished sharing its saved contacts. Open WhatsApp on your phone and keep it online, then refresh. Existing contacts and groups remain available.';
        try { await requestMissingContactKeys(session, socket); }
        catch {
          session.contactSyncError = 'WhatsApp could not request its saved contacts from your phone. Open WhatsApp on your phone and refresh again; existing contacts and groups remain available.';
          console.error(JSON.stringify({ event: 'whatsapp_contact_key_request_failed' }));
        }
      } else { session.namesHydrated = true; session.contactSyncStatus = 'READY'; }
      await saveContacts(session, []);
      await refreshGroups(session, socket);
      if (!complete) throw new AppError(409, session.contactSyncError!, 'CONTACTS_SYNC_PENDING');
    } catch (error) {
      if (session.stopped || session.socket !== socket) throw error;
      if (!(error instanceof AppError && error.code === 'CONTACTS_SYNC_PENDING')) {
        session.contactSyncStatus = 'ERROR'; session.contactSyncError = 'Could not refresh WhatsApp contacts. Existing contacts and groups remain available; refresh again shortly.';
        await saveContacts(session, []).catch(() => {});
      }
      throw error;
    }
  })().finally(() => { session.refreshingContacts = undefined; });
  return session.refreshingContacts;
}

async function refreshGroups(session: Session, socket: WASocket) {
  const groups = await socket.groupFetchAllParticipating();
  if (session.stopped || !session.connected || session.socket !== socket) return;
  await saveGroups(session, Object.values(groups), true);
}

async function reconcile(session: Session, messages: WAMessage[]) {
  // Match only IDs reserved by this app before submission, never arbitrary chat history.
  const own = messages.filter(item => item.key.fromMe && item.key.id);
  const pending = [];
  for (let offset = 0; offset < own.length; offset += 500) pending.push(...await db.message.findMany({ where: {
    senderId: session.id, status: 'FAILED', uncertain: true,
    providerMessageId: { in: own.slice(offset, offset + 500).map(item => providerId(session.id, item.key.id!)) },
  } }));
  const indexed = new Map(pending.map(message => [message.providerMessageId, message]));
  for (const item of own) {
    const message = indexed.get(providerId(session.id, item.key.id!));
    if (!message) continue;
    const body = item.message?.conversation || item.message?.extendedTextMessage?.text;
    if (destinationFromJid(item.key.remoteJid) !== message.recipient || body !== decrypt(message.encryptedBody)) continue;
    await databaseTransaction(async tx=>{
      const updated=await tx.message.updateMany({ where: { id: message.id, status: 'FAILED', uncertain: true }, data: {
        status: 'SUBMITTED', uncertain: false, submittedAt: new Date(), failedAt: null, failureReason: null,
      } });
      if(updated.count)await queueDeliveryWriteback(tx,message,`reconciled:${message.attemptCount}`);
    });
  }
}

async function wakePendingSends(session: Session) {
  const queued = await db.message.findMany({ where: { senderId: session.id, status: 'QUEUED', lead: { sheet: { rule: { enabled: true } } } }, select: { id: true } });
  for (let offset = 0; offset < queued.length; offset += 500) await db.job.updateMany({
    where: { type: 'SEND', status: 'PENDING', entityId: { in: queued.slice(offset, offset + 500).map(message => message.id) } },
    data: { runAt: new Date() },
  });
  const notifications=await db.message.findMany({where:{senderId:session.id,notificationStatus:'QUEUED'},select:{id:true}});
  for(let offset=0;offset<notifications.length;offset+=500)await db.job.updateMany({
    where:{type:'NOTIFY',status:'PENDING',entityId:{in:notifications.slice(offset,offset+500).map(message=>message.id)}},
    data:{runAt:new Date()},
  });
}

async function warmRecipients(session: Session, socket: WASocket) {
  const selected = await db.ruleRecipient.findMany({ where: { rule: { senderId: session.id, enabled: true }, employee: { active: true } }, select: { employee: { select: { phone: true } } } });
  const numbers = [...new Set(selected.filter(recipient => !isWhatsAppGroup(recipient.employee.phone)).map(recipient => recipient.employee.phone.replace('+', '')))];
  for (let offset = 0; offset < numbers.length && !session.stopped; offset += 50) {
    const registered = await socket.onWhatsApp(...numbers.slice(offset, offset + 50));
    if (session.socket !== socket || !session.connected) return;
    for (const recipient of registered || []) {
      const phone = phoneFromJid(recipient.jid);
      if (recipient.exists && phone) session.recipients.set(phone, { jid: recipient.jid, expiresAt: Date.now() + 3600000 });
    }
  }
}

async function open(session: Session) {
  redactSessionLogs();
  const { default: makeWASocket, DisconnectReason } = await import('baileys');
  if (session.stopped) return;
  const startedAt = Date.now();
  let pairingApproved = false;
  let closed = false;
  let socket: WASocket | undefined;
  let refreshDeadline = () => {};
  const phase = (name: string, details: { count?: number; statusCode?: number } = {}) => {
    if (session.stopped || socket && session.socket !== socket || session.phase === name) return;
    session.phase = name;
    console.info(JSON.stringify({ event: 'whatsapp_connection_phase', senderId: session.id, phase: name, elapsedMs: Date.now() - startedAt, ...details }));
    // Measure a stalled setup phase, rather than total time since websocket
    // creation. Keepalives and unrelated sync traffic never extend this limit.
    if (['AUTHENTICATED_INITIALIZING', 'UPLOADING_KEYS', 'PERSISTING_KEYS', 'KEYS_UPLOADED'].includes(name)) refreshDeadline();
  };
  // Baileys logs contain JIDs, QR payloads and private key material. Translate
  // only fixed lifecycle messages; never forward its objects or error text.
  const logger = pino({ level: 'debug', hooks: { logMethod(args) {
    const message = typeof args[0] === 'string' ? args[0] : args[1];
    if (!session.stopped && (!socket || session.socket === socket) && typeof message === 'string' && typeof args[0] === 'object' && args[0] !== null && 'name' in args[0] && args[0].name === CONTACT_COLLECTION && (message.includes('blocked on missing key') || message.includes('giving up'))) session.contactSyncBlocked = true;
    const names: Record<string, string> = {
      'connected to WA': 'TRANSPORT_OPEN',
      'not logged in, attempting registration...': 'REQUESTING_QR',
      'logging in...': 'AUTHENTICATING',
      'pair success recv': 'PAIRING_APPROVED',
      'uploading pre-keys': 'UPLOADING_KEYS',
      'generating pre-keys with requested count': 'PERSISTING_KEYS',
      'uploaded pre-keys successfully': 'KEYS_UPLOADED',
      'Failed to check/upload pre-keys during initialization': 'KEY_SETUP_FAILED',
      'failed to send initial passive iq': 'INITIALIZATION_QUERY_FAILED',
      'failed to run digest after login': 'KEY_CHECK_FAILED',
      'opened connection to WA': 'SOCKET_READY',
    };
    if (typeof message === 'string' && names[message]) {
      const count = typeof args[0] === 'object' && args[0] !== null && 'count' in args[0] && typeof args[0].count === 'number' ? args[0].count : undefined;
      phase(names[message], count === undefined ? {} : { count });
    }
  } } });
  // The release's bundled revision can be rejected with 405 before any QR.
  // Ask WhatsApp for its live revision, sharing a bounded lookup across accounts.
  phase('CHECKING_VERSION');
  const version = await currentWhatsAppVersion();
  if (session.stopped) return;
  if (!version.verified) await updateSession(session, { lastError: 'Could not check the current WhatsApp connection version. Trying the saved version; automatic retries remain active.' });
  if (!session.auth) {
    phase('LOADING_AUTH');
    const auth = await socketAuthState(session.id);
    if (session.stopped) { auth.dispose(); return; }
    session.auth = auth;
    const readKeys = auth.state.keys.get;
    auth.state.keys.get = async (type, ids) => {
      const values = await readKeys(type, ids);
      if (!session.stopped && type === 'app-state-sync-key') for (const id of ids) {
        if (values[id]) session.missingContactKeys.delete(id); else session.missingContactKeys.add(id);
        while (session.missingContactKeys.size > 256) session.missingContactKeys.delete(session.missingContactKeys.values().next().value!);
      }
      return values;
    };
  }
  phase('SAVING_AUTH');
  await session.auth.saveCreds();
  if (session.stopped) return;
  // Contact restoration is independent of login. A new unregistered identity
  // needs a fresh QR and must never inherit an earlier account's contact cache.
  if (!session.contactsLoaded) {
    session.contactsLoaded = true;
    if (hasLinkedIdentity(session)) session.background = hydrateContacts(session).catch(() => {
      console.error(JSON.stringify({ event: 'whatsapp_contact_restore_failed' }));
    });
  }
  phase('OPENING_SOCKET');
  const activeSocket = makeWASocket({
    auth: session.auth.state, logger, version: version.version, markOnlineOnConnect: false, syncFullHistory: false,
    connectTimeoutMs: 20000, defaultQueryTimeoutMs: 25000, keepAliveIntervalMs: 15000,
    getMessage: async key => {
      if (session.stopped || !key.id) return;
      let requestedJid=key.remoteJidAlt||key.remoteJid;
      if(requestedJid?.endsWith('@lid'))requestedJid=session.contactMappings.get(requestedJid)||await activeSocket.signalRepository.lidMapping.getPNForLID(requestedJid)||requestedJid;
      const poll=await restoredSocketFollowupPoll(session.id,key.id,requestedJid,[activeSocket.user?.id,activeSocket.user?.lid].filter((jid):jid is string=>!!jid));
      if(poll)return poll;
      const recent=session.recentMessages.get(key.id);
      if(recent?.mediaRecipient&&recent.expiresAt>Date.now())return requestedJid&&normalizedUser(requestedJid)===normalizedUser(recent.mediaRecipient)?recent.content:undefined;
      if(recent&&recent.expiresAt>Date.now())return recent.content?undefined:{conversation:recent.body};
      session.recentMessages.delete(key.id);
      const message = await db.message.findUnique({ where: { providerMessageId: providerId(session.id, key.id) } });
      if (message?.senderId === session.id) return { conversation: decrypt(message.encryptedBody) };
    },
  });
  socket = activeSocket;
  session.socket = socket;
  socket.ws?.on('CB:success', () => phase('AUTHENTICATED_INITIALIZING'));
  const armDeadline = () => {
    clearTimeout(session.deadline);
    session.deadline = setTimeout(() => {
      if (session.stopped || session.socket !== socket || session.connected) return;
      console.error(JSON.stringify({ event: 'whatsapp_connection_timeout', senderId: session.id, phase: session.phase, elapsedMs: Date.now() - startedAt }));
      // The websocket can open while login/bootstrap stalls. The transport's
      // connectTimeout does not cover that state, so retire it and restore auth.
      session.socket = undefined;
      activeSocket.end(new Error('WhatsApp login timed out'));
      const approved = hasLinkedIdentity(session);
      void updateSession(session, { status: session.pairing ? 'WAITING_LOGIN' : 'CONNECTING', qrCode: null, lastError: approved ? `WhatsApp approved the login, but secure connection setup is taking longer than expected (${session.phase}). Reconnecting automatically; you can also log out and link again.` : `WhatsApp is taking longer than expected (${session.phase}). Reconnecting automatically; you can also log out and link again.` }).catch(() => fail(session));
      session.retry = setTimeout(() => {
        if (!session.stopped) void open(session).catch(() => fail(session));
      }, 1000);
      session.retry.unref();
    }, CONNECTION_TIMEOUT_MS);
    session.deadline.unref();
  };
  refreshDeadline = armDeadline;
  armDeadline();
  const handle = (task: () => Promise<void>, background = false) => {
    const lane = background ? 'background' : 'events';
    session[lane] = session[lane].then(async () => {
      if (!session.stopped && session.socket === socket) await task();
    }).catch(() => {
      if (!background) return fail(session);
      console.error(JSON.stringify({ event: 'whatsapp_background_sync_failed' }));
    });
  };
  socket.ev.on('creds.update', creds => {
    if (session.stopped || session.socket !== socket) return;
    // rc14 has already merged this event synchronously. Preserve that ordering:
    // reapplying an old partial update after slow storage can rewind key IDs.
    Object.assign(session.auth!.state.creds, creds);
    handle(() => session.auth!.saveCreds());
    if (creds.myAppStateKeyId && session.connected && !session.namesHydrated) {
      // A key response may arrive before the current failed replay unwinds.
      // Retry afterwards, outside the contact event lane to avoid self-waiting.
      void Promise.resolve(session.refreshingContacts).catch(() => {}).then(() => {
        if (!session.stopped && session.connected && session.socket === socket) return refreshContactDirectory(session, socket);
      }).catch(() => {});
    }
  });
  socket.ev.on('contacts.upsert', contacts => handle(() => saveContacts(session, contacts), true));
  socket.ev.on('contacts.update', contacts => handle(() => saveContacts(session, contacts), true));
  socket.ev.on('groups.upsert', groups => handle(() => saveGroups(session, groups), true));
  socket.ev.on('groups.update', groups => handle(() => saveGroups(session, groups), true));
  socket.ev.on('group-participants.update', event => handle(async () => {
    session.recipients.delete(event.id);
    if (event.action === 'remove' && event.participants.some(participant => ownParticipant(session, participant))) {
      session.contacts.delete(event.id); await saveContacts(session, []);
    } else if (event.action === 'add' && event.participants.some(participant => ownParticipant(session, participant))) {
      await saveGroups(session, [await socket.groupMetadata(event.id)]);
    }
  }, true));
  socket.ev.on('lid-mapping.update', mapping => handle(async()=>{session.contactMappings.set(mapping.lid,mapping.pn);await saveContacts(session,[]);},true));
  const captureHistoricalAdMetadata=async(messages:WAMessage[],receivedAt:number)=>{
    const active=()=>!session.stopped&&session.socket===socket;
    const resolvePhone=async(jid:string)=>session.contactMappings.get(jid)||await socket!.signalRepository.lidMapping.getPNForLID(jid);
    // Inspect only metadata on messages WhatsApp already delivered. History
    // never enters the live-inquiry handler or seeds eligibility for new leads.
    for(let offset=0;offset<messages.length&&active();offset+=25)await Promise.allSettled(messages.slice(offset,offset+25).map(message=>captureSocketAdMetadata(session.id,message,{receivedAt,resolvePhone,isActive:active,history:true,contactName:phone=>session.contacts.get(phone)?.name})));
  };
  socket.ev.on('messaging-history.set', event => {
    const receivedAt=Date.now();
    for (const mapping of event.lidPnMappings || []) if (mapping.lid.endsWith('@lid') && phoneFromJid(mapping.pn)) session.contactMappings.set(mapping.lid, mapping.pn);
    void captureHistoricalAdMetadata(event.messages,receivedAt).catch(()=>{console.error(JSON.stringify({event:'whatsapp_ad_context_capture_failed',transport:'socket'}));});
    handle(async()=>{await saveContacts(session,event.contacts);await reconcile(session,event.messages);},true);
  });
  socket.ev.on('messages.upsert', event => {
    const receivedAt=Date.now();
    handle(() => reconcile(session, event.messages), true);
    if(event.type!=='notify'){
      if(event.type==='append')void captureHistoricalAdMetadata(event.messages,receivedAt).catch(()=>{console.error(JSON.stringify({event:'whatsapp_ad_context_capture_failed',transport:'socket'}));});
      return;
    }
    const active=()=>!session.stopped&&session.socket===socket;
    const resolvePhone=async(jid:string)=>session.contactMappings.get(jid)||await socket!.signalRepository.lidMapping.getPNForLID(jid);
    // Inspect the entire live batch first: WhatsApp can emit the customer's
    // message before its own Meta automated greeting carrying the creative.
    const ownJids=[socket!.user?.id,socket!.user?.lid].filter((jid):jid is string=>!!jid);
    const contactName=(phone:string)=>session.contacts.get(phone)?.name||event.messages.find(message=>!message.key.fromMe&&(phoneFromJid(message.key.remoteJid||'')===phone||phoneFromJid(message.key.remoteJidAlt||'')===phone))?.pushName||undefined;
    const adContexts=Promise.allSettled(event.messages.filter(message=>message.key.fromMe).map(message=>captureSocketAdMetadata(session.id,message,{receivedAt,resolvePhone,isActive:active,ownJids,contactName})));
    session.incoming=session.incoming.then(async()=>{
      await adContexts;
      for(const message of event.messages){
        if(!active())return;
        const incoming=await normalizeSocketIncomingMessage(session.id,message,{receivedAt,contactName:phone=>session.contacts.get(phone)?.name,resolvePhone,ownJids:[socket!.user?.id,socket!.user?.lid].filter((jid):jid is string=>!!jid)});
        if(incoming)try{await persistIncomingMessage(incoming,active);}catch{console.error(JSON.stringify({event:'whatsapp_incoming_capture_failed',transport:'socket'}));}
      }
    }).catch(()=>{console.error(JSON.stringify({event:'whatsapp_incoming_capture_failed',transport:'socket'}));});
  });
  socket.ev.on('connection.update', event => {
    if (event.connection === 'close') {
      closed = true;
      if (session.socket === socket) session.connected = false;
    }
    // The SDK's async login callback can emit open after its transport closed.
    // Fence that retired attempt even before the retry creates another socket.
    if (event.connection === 'open' && closed) return;
    if (!session.stopped && session.socket === socket && event.isNewLogin) { pairingApproved = true; session.pairing = true; phase('PAIRING_APPROVED'); armDeadline(); }
    handle(async () => {
    if (event.qr && !pairingApproved) {
      phase('WAITING_QR');
      clearTimeout(session.deadline);
      const qrCode = await QRCode.toDataURL(event.qr, { width: 264, margin: 2 });
      if (session.stopped || session.socket !== socket) return;
      await updateSession(session, { status: 'WAITING_QR', qrCode, lastError: null });
    }
    if (event.isNewLogin) await updateSession(session, { status: 'WAITING_LOGIN', qrCode: null, lastError: null });
    if (event.connection === 'open') {
      phase('PERSISTING_CONNECTED');
      clearTimeout(session.deadline);
      await session.auth!.saveCreds();
      if (session.stopped || session.socket !== socket || closed) return;
      const updated = await updateSession(session, { status: 'CONNECTED', qrCode: null, phone: phoneFromJid(socket.user?.id), lastConnectedAt: new Date(), lastError: null });
      if (!updated.count || session.stopped || session.socket !== socket || closed) return;
      session.connected = true; session.attempts = 0; session.pairing = false;
      phase('CONNECTED');
      // Releasing delivery retries must not wait for an older contact sync.
      void wakePendingSends(session).catch(() => console.error(JSON.stringify({ event: 'whatsapp_pending_sends_wake_failed' })));
      handle(() => saveContacts(session, []), true);
      handle(() => refreshGroups(session, socket), true);
      void refreshContactDirectory(session, socket).catch(() => {});
      session.warming = warmRecipients(session, socket).catch(() => {});
    } else if (event.connection === 'close') {
      clearTimeout(session.deadline);
      session.connected = false;
      const error = event.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined;
      const code = error?.output?.statusCode;
      phase(code === DisconnectReason.restartRequired ? 'PAIRING_RESTART_REQUIRED' : 'RECONNECTING', code === undefined ? {} : { statusCode: code });
      if (code === 405) {
        if (versionCache?.version.join('.') === version.version.join('.')) versionCache.expiresAt = 0;
        console.error(JSON.stringify({ event: 'whatsapp_version_rejected', statusCode: 405 }));
      }
      const loggedOut = code === DisconnectReason.loggedOut;
      const terminal = loggedOut || code === DisconnectReason.forbidden || code === DisconnectReason.connectionReplaced ||
        (!hasLinkedIdentity(session) && code === DisconnectReason.timedOut);
      if (terminal) {
        session.stopped = true; sessions.delete(session.id);
        const cleanup = (async () => {
          if (loggedOut) {
            session.auth!.dispose();
            await Promise.all([session.auth!.flush().catch(() => {}), Promise.allSettled([...(contactWrites.get(session.id) || [])])]);
            clearSessionMemory(session);
            await clearWhatsAppLoginData(session.id);
          }
          await db.sender.updateMany({ where: { id: session.id, status: { not: 'DISCONNECTING' } }, data: { status: loggedOut ? 'AUTH_REQUIRED' : 'DISCONNECTED', qrCode: null, lastError: 'WhatsApp disconnected. Connect again to resume sending.' } });
        })();
        disconnecting.set(session.id, cleanup);
        try { await cleanup; } finally { if (disconnecting.get(session.id) === cleanup) disconnecting.delete(session.id); }
        return;
      }
      await updateSession(session, { status: session.pairing ? 'WAITING_LOGIN' : 'CONNECTING', qrCode: null, lastError: code === 405 ? 'WhatsApp rejected an outdated connection version (405). Checking the current version and reconnecting automatically.' : null });
      clearTimeout(session.retry);
      const delay = code === DisconnectReason.restartRequired ? 500 : Math.min(1000 * 2 ** Math.min(session.attempts++, 5), 30000);
      session.retry = setTimeout(() => {
        if (!session.stopped) void open(session).catch(() => fail(session));
      }, delay);
      session.retry.unref();
    }
    });
  });
}

async function stop(session: Session) {
  session.stopped = true; session.connected = false; clearTimeout(session.retry); clearTimeout(session.deadline);
  session.socket?.end(new Error('Worker stopped'));
  await Promise.all([session.auth?.flush().catch(() => {}), Promise.allSettled([...(contactWrites.get(session.id) || [])])]);
  session.auth?.dispose();
  clearSessionMemory(session);
  session.socket = undefined;
  if (sessions.get(session.id) === session) sessions.delete(session.id);
}

export async function closeSocketWhatsApp() {
  await Promise.all([...sessions.values()].map(stop));
}

export class SocketWhatsAppProvider implements WhatsAppProvider {
  constructor(private sender: Sender) {}
  async connect({ interactive = true }: { interactive?: boolean } = {}) {
    await disconnecting.get(this.sender.id);
    const existing = sessions.get(this.sender.id);
    if (existing && !existing.stopped) { await existing.opening; return; }
    const session: Session = { id: this.sender.id, stopped: false, connected: false, attempts: 0, pairing: false, phase: 'STARTING', events: Promise.resolve(), background: Promise.resolve(), incoming:Promise.resolve(), contactsLoaded: false, contacts: new Map(), recipients: new Map(),recentMessages:new Map(),pendingContacts:new Map(),contactMappings:new Map(),namesHydrated:false, missingContactKeys: new Set(), requestedContactKeys: new Map(), contactSyncBlocked: false, contactSyncError: null, contactSyncStatus: 'SYNCING' };
    sessions.set(this.sender.id, session);
    session.opening = (async () => {
      // A worker may hold an old sender snapshot while logout completes. Apply
      // the restore decision atomically against the current stored status.
      const updated = await db.sender.updateMany({
        where: { id: session.id, status: interactive ? { not: 'DISCONNECTING' } : { in: ['CONNECTED', 'CONNECTING', 'WAITING_QR', 'WAITING_LOGIN', 'ERROR'] } },
        data: { status: 'CONNECTING', qrCode: null, lastError: null },
      });
      if (!updated.count || session.stopped) { await stop(session); return; }
      await open(session);
    })();
    try { await session.opening; } catch (error) { await fail(session); throw error; }
  }
  async disconnect(): Promise<void> {
    const pending = disconnecting.get(this.sender.id);
    if (pending) {
      await pending.catch(() => {});
      if (disconnecting.get(this.sender.id) === pending) disconnecting.delete(this.sender.id);
      // Remote logout cleanup leaves a pending user logout marker untouched.
      // Finish the explicit reset after that cleanup has released the identity.
      return this.disconnect();
    }
    const work = (async () => {
      const session = sessions.get(this.sender.id);
      if (session) {
        session.stopped = true; session.connected = false; clearTimeout(session.retry); clearTimeout(session.deadline);
        session.auth?.dispose();
        // Sending the unlink request is best effort. Socket shutdown and clearing
        // local auth must not wait for a stalled WhatsApp or contact sync request.
        void session.socket?.logout().catch(() => {});
        await stop(session);
      }
      await Promise.allSettled([...(contactWrites.get(this.sender.id) || [])]);
      await clearWhatsAppLoginData(this.sender.id);
      await update(this.sender.id, { status: 'DISCONNECTED', qrCode: null, lastError: null });
    })();
    disconnecting.set(this.sender.id, work);
    try { await work; } finally { if (disconnecting.get(this.sender.id) === work) disconnecting.delete(this.sender.id); }
  }
  async getConnectionStatus() { return sessions.get(this.sender.id)?.connected ? 'CONNECTED' : 'DISCONNECTED'; }
  async getQRCode() { return (await db.sender.findUniqueOrThrow({ where: { id: this.sender.id } })).qrCode; }
  async refreshContacts() {
    const session = sessions.get(this.sender.id);
    if (!session?.connected) throw new AppError(409, 'WhatsApp is disconnected', 'DISCONNECTED');
    await refreshContactDirectory(session, session.socket!);
    // A caller may have joined an automatic replay just as newer contact/LID
    // events arrived. Include those already-queued events in its result too.
    await session.background;
    if (session.stopped || !session.connected) throw new AppError(409, 'WhatsApp is reconnecting; refresh contacts again.', 'DISCONNECTED');
    return [...session.contacts.values()];
  }
  async sendMessage(input: SendInput) {
    const attachment=prepareWhatsAppAttachment(input);
    const session = sessions.get(this.sender.id);
    if (!session?.connected || !session.socket) throw new AppError(409, 'WhatsApp is disconnected', 'DISCONNECTED');
    const socket = session.socket;
    let recipient = session.recipients.get(input.to);
    if (!recipient || recipient.expiresAt <= Date.now()) {
      if (isWhatsAppGroup(input.to)) {
        let group: GroupMetadata;
        try { group = await socket.groupMetadata(input.to); }
        catch {
          if (!session.connected || session.socket !== socket) throw new AppError(409, 'WhatsApp is reconnecting; outgoing leads remain queued.', 'DISCONNECTED');
          throw new AppError(400, 'This WhatsApp group is unavailable. Refresh contacts and groups, then select it again.');
        }
        const member = group.participants.find(participant => ownParticipant(session, participant));
        if (!member) throw new AppError(400, 'The linked WhatsApp account is no longer a member of this group.');
        if (group.announce && !member.admin && !member.isAdmin && !member.isSuperAdmin) throw new AppError(400, 'Only group admins can send messages to this WhatsApp group.');
        recipient = { jid: input.to, expiresAt: Date.now() + 60000 };
      } else {
        let checked;
        try { checked = (await socket.onWhatsApp(input.to.replace('+', '')))?.find(item => item.exists); }
        catch { throw new AppError(409, 'WhatsApp is reconnecting; outgoing leads remain queued.', 'DISCONNECTED'); }
        if (!checked) throw new AppError(400, 'This phone number is not registered on WhatsApp.');
        recipient = { jid: checked.jid, expiresAt: Date.now() + 3600000 };
      }
      session.recipients.set(input.to, recipient);
    }
    if (!session.connected || session.socket !== socket) throw new AppError(409, 'WhatsApp is reconnecting; leads remain queued.', 'DISCONNECTED');
    const { generateMessageIDV2,proto } = await import('baileys');
    const messageId = generateMessageIDV2(socket.user?.id);
    const preparedPoll=input.poll?await reserveSocketFollowupPoll(input,this.sender.id,providerId(this.sender.id,messageId),recipient.jid,[socket.user?.id,socket.user?.lid].filter((jid):jid is string=>!!jid),socket.waUploadToServer):undefined;
    if (input.messageId&&!preparedPoll) {
      if(input.purpose==='WHATSAPP_BULK'){
        const {reserveBulkProviderMessage}=await import('./bulk-messaging');
        await reserveBulkProviderMessage(input.messageId,this.sender.id,input.bulkClaimToken!,providerId(this.sender.id,messageId));
      }else{
        const claimed = input.purpose==='WHATSAPP_FOLLOWUP'
          ? await db.whatsAppFollowupMessage.updateMany({where:{id:input.messageId,senderId:this.sender.id,status:'PROCESSING',...(input.followupClaimToken!==undefined?{claimToken:input.followupClaimToken}:{})},data:{providerMessageId:providerId(this.sender.id,messageId)}})
          : input.purpose==='EXECUTIVE_LEAD_SENT_NOTIFICATION'
          ? await db.message.updateMany({where:{id:input.messageId,senderId:this.sender.id,notificationStatus:'PROCESSING',executiveNotificationStatus:'PROCESSING'},data:{executiveNotificationProviderMessageId:providerId(this.sender.id,messageId)}})
          : input.purpose==='LEAD_SENT_NOTIFICATION'
          ? await db.message.updateMany({where:{id:input.messageId,senderId:this.sender.id,notificationStatus:'PROCESSING'},data:{notificationProviderMessageId:providerId(this.sender.id,messageId)}})
          : await db.message.updateMany({ where: { id: input.messageId, senderId: this.sender.id, status: 'PROCESSING' }, data: { providerMessageId: providerId(this.sender.id, messageId) } });
        if (!claimed.count) throw new AppError(409, 'This message was cancelled or is no longer processing.', 'WORK_CANCELLED');
      }
    }
    await assertMessageSubmission(input,this.sender.id);
    if(session.stopped||!session.connected||sessions.get(this.sender.id)!==session||session.socket!==socket)throw new AppError(409,'WhatsApp is reconnecting; outgoing questions remain queued.','DISCONNECTED');
    try {
      // Text retries use bounded RAM. Media retries are added only after the
      // SDK returns uploaded-media metadata; never retain the raw attachment.
      for(const [id,recent] of session.recentMessages)if(recent.expiresAt<=Date.now())session.recentMessages.delete(id);
      if(!attachment)session.recentMessages.set(messageId,{body:input.body,...(preparedPoll?{content:preparedPoll.content}:{}),expiresAt:Date.now()+10*60000});
      while(session.recentMessages.size>500)session.recentMessages.delete(session.recentMessages.keys().next().value!);
      const content:AnyMessageContent=attachment?attachment.mimeType.startsWith('image/')?{image:Buffer.from(attachment.data),mimetype:attachment.mimeType,caption:input.body}:attachment.mimeType==='video/mp4'?{video:Buffer.from(attachment.data),mimetype:attachment.mimeType,caption:input.body}:{document:Buffer.from(attachment.data),mimetype:attachment.mimeType,fileName:attachment.filename,caption:input.body}:preparedPoll?{poll:preparedPoll.poll}:{text:input.body,linkPreview:null};
      const message = await socket.sendMessage(recipient.jid, content, { messageId });
      if (message?.key.id !== messageId) throw new Error('Missing submission identifier');
      if(attachment&&message.message&&(message.message.imageMessage||message.message.videoMessage||message.message.documentMessage)){
        try{
          if(proto.Message.encode(message.message).finish().byteLength<=256*1024){
            const mediaEntries=[...session.recentMessages].filter(([,recent])=>!!recent.mediaRecipient);
            if(mediaEntries.length>=50)session.recentMessages.delete(mediaEntries[0][0]);
            session.recentMessages.set(messageId,{body:'',content:message.message,mediaRecipient:recipient.jid,expiresAt:Date.now()+10*60000});
            while(session.recentMessages.size>500)session.recentMessages.delete(session.recentMessages.keys().next().value!);
          }
        }catch{/* Retry caching must not change an accepted submission. */}
      }
      return { id: providerId(this.sender.id, messageId), status: 'SUBMITTED' as const };
    } catch {
      throw new UncertainDelivery('WhatsApp submission outcome is uncertain. Check the linked account before resending.');
    }
  }
  async getMessageStatus() { return null; }
  async handleIncomingEvents() {}
}
