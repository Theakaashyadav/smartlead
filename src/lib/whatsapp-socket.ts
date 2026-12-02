import type { Contact, GroupMetadata, WASocket, WAMessage, WAVersion } from 'baileys';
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
import { UncertainDelivery, type SendInput, type WhatsAppProvider } from './whatsapp';
import { redactSessionLogs } from './session-log-redaction';

type Session = {
  id: string; stopped: boolean; connected: boolean; attempts: number;
  auth?: Awaited<ReturnType<typeof socketAuthState>>; socket?: WASocket;
  opening?: Promise<void>; retry?: ReturnType<typeof setTimeout>; deadline?: ReturnType<typeof setTimeout>;
  events: Promise<void>; background: Promise<void>; warming?: Promise<void>;
  contactsLoaded: boolean;
  contacts: Map<string, WhatsAppContact>; recipients: Map<string, { jid: string; expiresAt: number }>;
  recentMessages: Map<string,{body:string;expiresAt:number}>;
  pendingContacts: Map<string, Partial<Contact>>; contactMappings: Map<string,string>; namesHydrated: boolean; refreshingContacts?: Promise<void>;
};
const sessions = new Map<string, Session>();
const disconnecting = new Map<string, Promise<void>>();
// Keep started writes visible even if an errored socket has already been
// removed from sessions. Logout must also fence that retired socket's writes.
const contactWrites = new Map<string, Set<Promise<unknown>>>();
const CONNECTION_TIMEOUT_MS = 60000;
const VERSION_CACHE_MS = 15 * 60000;
let versionCache: { version: WAVersion; expiresAt: number } | undefined;
let versionLookup: Promise<{ version: WAVersion; verified: boolean }> | undefined;
const logger = pino({ level: 'silent' });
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
  const value = { contacts: [...session.contacts.values()].sort((a, b) => a.name.localeCompare(b.name)), pendingContacts:[...session.pendingContacts.values()],nameSyncVersion:session.namesHydrated?2:1,updatedAt: new Date().toISOString(), error: null };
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
  const value = cached?.value as { contacts?: WhatsAppContact[]; pendingContacts?: Partial<Contact>[]; nameSyncVersion?: number } | undefined;
  for (const contact of value?.contacts || []) session.contacts.set(contact.phone, contact);
  for (const contact of value?.pendingContacts || []) if (contact.id) session.pendingContacts.set(contact.id, contact);
  session.namesHydrated = value?.nameSyncVersion === 2;
}

function clearSessionMemory(session: Session) {
  session.contacts.clear(); session.recipients.clear(); session.recentMessages.clear();
  session.pendingContacts.clear(); session.contactMappings.clear(); session.namesHydrated = false;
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
  // The release's bundled revision can be rejected with 405 before any QR.
  // Ask WhatsApp for its live revision, sharing a bounded lookup across accounts.
  const version = await currentWhatsAppVersion();
  if (session.stopped) return;
  if (!version.verified) await updateSession(session, { lastError: 'Could not check the current WhatsApp connection version. Trying the saved version; automatic retries remain active.' });
  if (!session.auth) {
    const auth = await socketAuthState(session.id);
    if (session.stopped) { auth.dispose(); return; }
    session.auth = auth;
  }
  await session.auth.saveCreds();
  if (session.stopped) return;
  // Contact restoration is independent of login. A new unregistered identity
  // needs a fresh QR and must never inherit an earlier account's contact cache.
  if (!session.contactsLoaded) {
    session.contactsLoaded = true;
    if (session.auth.state.creds.registered) session.background = hydrateContacts(session).catch(() => {
      console.error(JSON.stringify({ event: 'whatsapp_contact_restore_failed' }));
    });
  }
  const socket = makeWASocket({
    auth: session.auth.state, logger, version: version.version, markOnlineOnConnect: false, syncFullHistory: false,
    connectTimeoutMs: 20000, defaultQueryTimeoutMs: 25000, keepAliveIntervalMs: 15000,
    getMessage: async key => {
      if (session.stopped || !key.id) return;
      const recent=session.recentMessages.get(key.id);
      if(recent&&recent.expiresAt>Date.now())return {conversation:recent.body};
      session.recentMessages.delete(key.id);
      const message = await db.message.findUnique({ where: { providerMessageId: providerId(session.id, key.id) } });
      if (message?.senderId === session.id) return { conversation: decrypt(message.encryptedBody) };
    },
  });
  session.socket = socket;
  const armDeadline = () => {
    clearTimeout(session.deadline);
    session.deadline = setTimeout(() => {
      if (session.stopped || session.socket !== socket || session.connected) return;
      // The websocket can open while login/bootstrap stalls. The transport's
      // connectTimeout does not cover that state, so retire it and restore auth.
      session.socket = undefined;
      socket.end(new Error('WhatsApp login timed out'));
      void updateSession(session, { status: 'CONNECTING', qrCode: null, lastError: 'WhatsApp is taking longer than expected. Reconnecting automatically; you can also log out and link again.' }).catch(() => fail(session));
      session.retry = setTimeout(() => {
        if (!session.stopped) void open(session).catch(() => fail(session));
      }, 1000);
      session.retry.unref();
    }, CONNECTION_TIMEOUT_MS);
    session.deadline.unref();
  };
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
  socket.ev.on('creds.update', creds => handle(async () => {
    Object.assign(session.auth!.state.creds, creds); await session.auth!.saveCreds();
  }));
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
  socket.ev.on('messaging-history.set', event => handle(async () => {
    await saveContacts(session, event.contacts); await reconcile(session, event.messages);
  }, true));
  socket.ev.on('messages.upsert', event => handle(() => reconcile(session, event.messages), true));
  socket.ev.on('connection.update', event => {
    if (session.socket === socket && event.connection === 'close') session.connected = false;
    if (!session.stopped && session.socket === socket && event.isNewLogin) armDeadline();
    handle(async () => {
    if (event.qr) {
      clearTimeout(session.deadline);
      const qrCode = await QRCode.toDataURL(event.qr, { width: 264, margin: 2 });
      if (session.stopped || session.socket !== socket) return;
      await updateSession(session, { status: 'WAITING_QR', qrCode, lastError: null });
    }
    if (event.connection === 'open') {
      clearTimeout(session.deadline);
      await session.auth!.saveCreds();
      if (session.stopped || session.socket !== socket) return;
      const updated = await updateSession(session, { status: 'CONNECTED', qrCode: null, phone: phoneFromJid(socket.user?.id), lastConnectedAt: new Date(), lastError: null });
      if (!updated.count || session.stopped || session.socket !== socket) return;
      session.connected = true; session.attempts = 0;
      // Releasing delivery retries must not wait for an older contact sync.
      void wakePendingSends(session).catch(() => console.error(JSON.stringify({ event: 'whatsapp_pending_sends_wake_failed' })));
      handle(() => saveContacts(session, []), true);
      handle(() => refreshGroups(session, socket), true);
      session.warming = warmRecipients(session, socket).catch(() => {});
    } else if (event.connection === 'close') {
      clearTimeout(session.deadline);
      session.connected = false;
      const error = event.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined;
      const code = error?.output?.statusCode;
      if (code === 405) {
        if (versionCache?.version.join('.') === version.version.join('.')) versionCache.expiresAt = 0;
        console.error(JSON.stringify({ event: 'whatsapp_version_rejected', statusCode: 405 }));
      }
      const loggedOut = code === DisconnectReason.loggedOut;
      const terminal = loggedOut || code === DisconnectReason.forbidden || code === DisconnectReason.connectionReplaced ||
        (!session.auth!.state.creds.registered && code === DisconnectReason.timedOut);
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
      await updateSession(session, { status: 'CONNECTING', qrCode: null, lastError: code === 405 ? 'WhatsApp rejected an outdated connection version (405). Checking the current version and reconnecting automatically.' : null });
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
    const session: Session = { id: this.sender.id, stopped: false, connected: false, attempts: 0, events: Promise.resolve(), background: Promise.resolve(), contactsLoaded: false, contacts: new Map(), recipients: new Map(),recentMessages:new Map(),pendingContacts:new Map(),contactMappings:new Map(),namesHydrated:false };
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
    await session.background;
    if (!session.connected) throw new AppError(409, 'WhatsApp is reconnecting; leads remain queued.', 'DISCONNECTED');
    if(!session.refreshingContacts){
      const socket=session.socket!;
      session.refreshingContacts=(async()=>{
        // Rebuild only the local contact replication cursor once to recover saved
        // phone names missed by older versions. This never edits phone contacts.
        if(!session.namesHydrated)await socket.authState.keys.set({'app-state-sync-version':{'critical_unblock_low':null}});
        await socket.resyncAppState(['critical_unblock_low'],false);
        await session.background;
        if(!session.connected||session.socket!==socket)throw new AppError(409,'WhatsApp is reconnecting; refresh contacts again.','DISCONNECTED');
        session.namesHydrated=true;await saveContacts(session,[]);
        await refreshGroups(session,socket);
      })().finally(()=>{session.refreshingContacts=undefined;});
    }
    await session.refreshingContacts;
    return [...session.contacts.values()];
  }
  async sendMessage(input: SendInput) {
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
    const { generateMessageIDV2 } = await import('baileys');
    const messageId = generateMessageIDV2(socket.user?.id);
    if (input.messageId) {
      const claimed = input.purpose==='EXECUTIVE_LEAD_SENT_NOTIFICATION'
        ? await db.message.updateMany({where:{id:input.messageId,senderId:this.sender.id,notificationStatus:'PROCESSING',executiveNotificationStatus:'PROCESSING'},data:{executiveNotificationProviderMessageId:providerId(this.sender.id,messageId)}})
        : input.purpose==='LEAD_SENT_NOTIFICATION'
        ? await db.message.updateMany({where:{id:input.messageId,senderId:this.sender.id,notificationStatus:'PROCESSING'},data:{notificationProviderMessageId:providerId(this.sender.id,messageId)}})
        : await db.message.updateMany({ where: { id: input.messageId, senderId: this.sender.id, status: 'PROCESSING' }, data: { providerMessageId: providerId(this.sender.id, messageId) } });
      if (!claimed.count) throw new AppError(409, 'This message was cancelled or its sheet was deleted.', 'WORK_CANCELLED');
    }
    try {
      // WhatsApp can request a short protocol retry after the processing row is
      // removed. Keep its body in bounded RAM only, never in lasting storage.
      for(const [id,recent] of session.recentMessages)if(recent.expiresAt<=Date.now())session.recentMessages.delete(id);
      session.recentMessages.set(messageId,{body:input.body,expiresAt:Date.now()+10*60000});
      while(session.recentMessages.size>500)session.recentMessages.delete(session.recentMessages.keys().next().value!);
      const message = await socket.sendMessage(recipient.jid, { text: input.body, linkPreview: null }, { messageId });
      if (message?.key.id !== messageId) throw new Error('Missing submission identifier');
      return { id: providerId(this.sender.id, messageId), status: 'SUBMITTED' as const };
    } catch {
      throw new UncertainDelivery('WhatsApp submission outcome is uncertain. Check the linked account before resending.');
    }
  }
  async getMessageStatus() { return null; }
  async handleIncomingEvents() {}
}
