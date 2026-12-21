// Reference handler for the Bank CSV importer (Tier 3 importer.parser).
// Run: CALENDS_SIGNING_SECRET=... node server.mjs  (put it behind HTTPS at the endpoint in bundle.json)
// Calends sends POST {"type":"importerParser","data":{"text":"..."}} signed with HMAC-SHA256.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const SECRET = process.env.CALENDS_SIGNING_SECRET ?? '';
const seen = new Map(); // nonce -> expiry, rejects replays inside the 5 minute window

export function verify(headers, body, now = Date.now()) {
  const ts = String(headers['x-calends-timestamp'] ?? '');
  const nonce = String(headers['x-calends-nonce'] ?? '');
  const sig = String(headers['x-calends-signature'] ?? '');
  if (!SECRET || !/^\d+$/.test(ts) || !/^[a-f0-9]{16,64}$/.test(nonce)) return false;
  if (Math.abs(Math.floor(now / 1000) - Number(ts)) > 300 || seen.has(nonce)) return false;
  const want = Buffer.from(`sha256=${createHmac('sha256', SECRET).update(`${ts}.${nonce}.${body}`).digest('hex')}`);
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return false;
  seen.set(nonce, now + 300_000);
  for (const [n, exp] of seen) if (exp < now) seen.delete(n);
  return true;
}

/** date,description,amount,currency -> Calends ImportSource rows (one subscription per description) */
export function parse(text) {
  const rows = [];
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (i === 0 || !line.trim()) continue;
    const [date, name, amount, currency] = line.split(',').map((x) => x.trim());
    const price = Math.abs(Number(amount));
    if (!name || !Number.isFinite(price)) continue;
    rows.push({ key: `line-${i}`, name, price, currency: (currency || 'USD').toUpperCase(), start: date, cycle: { unit: 'month', every: 1 }, category: '' });
  }
  return { rows, users: [] };
}

createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.method !== 'POST' || !verify(req.headers, body)) return void res.writeHead(401).end();
    const msg = JSON.parse(body);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(parse(String(msg.data?.text ?? ''))));
  });
}).listen(Number(process.env.PORT ?? 8787));
