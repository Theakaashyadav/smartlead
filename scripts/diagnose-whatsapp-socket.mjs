// Network-only handshake diagnostic: fresh memory auth, no application imports,
// saved sessions, database writes, account linking, or message submission.
// QR payloads and authentication material are never printed or written.
import makeWASocket, { Browsers, DEFAULT_CONNECTION_CONFIG, fetchLatestWaWebVersion, initAuthCreds } from 'baileys';
import pino from 'pino';

const started = Date.now();
const log = details => console.log(JSON.stringify({ elapsedMs: Date.now() - started, ...details }));
const versions = process.argv.includes('--latest-version')
  ? await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10000) })
  : { version: DEFAULT_CONNECTION_CONFIG.version, isLatest: false };
const browser = process.argv.includes('--ubuntu') ? Browsers.ubuntu('Chrome') : DEFAULT_CONNECTION_CONFIG.browser;
log({ event: 'config', version: versions.version, fetchedLatest: versions.isLatest, browser, freshMemoryAuth: true });
const entries = new Map();
const auth = {
  creds: initAuthCreds(),
  keys: {
    async get(type, ids) { return Object.fromEntries(ids.filter(id => entries.has(`${type}:${id}`)).map(id => [id, entries.get(`${type}:${id}`)])); },
    async set(data) {
      for (const [type, values] of Object.entries(data)) for (const [id, value] of Object.entries(values || {})) {
        if (value == null) entries.delete(`${type}:${id}`); else entries.set(`${type}:${id}`, value);
      }
    },
  },
};
const socket = makeWASocket({
  auth, logger: pino({ level: 'silent' }), version: versions.version, browser,
  markOnlineOnConnect: false, syncFullHistory: false,
  connectTimeoutMs: 20000, defaultQueryTimeoutMs: 25000, keepAliveIntervalMs: 15000,
});
let finish;
const completed = new Promise(resolve => { finish = resolve; });
const deadline = setTimeout(() => finish('deadline_without_qr'), 30000);
socket.ws.on('open', () => log({ event: 'transport_open' }));
socket.ws.on('error', error => log({ event: 'transport_error', code: /^[A-Z0-9_]+$/.test(error?.code || '') ? error.code : null }));
socket.ws.on('unexpected-response', (_request, response) => { log({ event: 'transport_http_rejected', status: response.statusCode }); finish('http_rejected'); });
socket.ev.on('creds.update', update => Object.assign(auth.creds, update));
socket.ev.on('connection.update', update => {
  log({ event: 'connection_update', connection: update.connection || null, qr: !!update.qr, statusCode: update.lastDisconnect?.error?.output?.statusCode || null });
  if (update.qr) finish('qr_received');
  if (update.connection === 'close') finish('closed_without_qr');
});
const outcome = await completed;
clearTimeout(deadline);
log({ event: 'result', outcome, linked: false, messagesSent: 0 });
const exitTimer = setTimeout(() => process.exit(outcome === 'qr_received' ? 0 : 1), 1500);
await Promise.resolve(socket.end(new Error('Memory-only diagnostic complete'))).catch(() => {});
clearTimeout(exitTimer);
process.exit(outcome === 'qr_received' ? 0 : 1);
