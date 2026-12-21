// Reference handler for the FX provider adapter (Tier 3 fx.provider).
// Run: CALENDS_SIGNING_SECRET=... node server.mjs  (put it behind HTTPS at the endpoint in bundle.json)
// Calends sends POST {"type":"fxProvider","data":{"base":"USD","date":"YYYY-MM-DD"}} signed with HMAC-SHA256
// and expects {"base":"USD","rates":{"EUR":0.92,...}} where 1 USD = rate units of each currency.
// Calends rejects any rate more than 15% away from its built-in reference and never overwrites a stored day.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const SECRET = process.env.CALENDS_SIGNING_SECRET ?? '';
const seen = new Map();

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

/** Replace with your own source (a bank feed, a paid API). Fixed sample rates keep the example self-contained. */
export function ratesFor(date) {
  return { base: 'USD', date, rates: { USD: 1, EUR: 0.92, GBP: 0.79, JPY: 151.2, CNY: 7.24 } };
}

createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.method !== 'POST' || !verify(req.headers, body)) return void res.writeHead(401).end();
    const msg = JSON.parse(body);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(ratesFor(String(msg.data?.date ?? ''))));
  });
}).listen(Number(process.env.PORT ?? 8788));
