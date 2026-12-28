import { verifyCalendsSignature } from '../../../packages/plugin-sdk/index.ts';
import { readJobStatusChecked, requestJobChecked } from './first-job/client.mjs';

// The HTTPS adapter must limit the body before buffering and pass the exact POST text.
export async function receive(headers: Headers, body: string, secret: string): Promise<Response> {
  if (headers.get('x-calends-plugin-id') !== 'outbox-report' || !(await verifyCalendsSignature(secret, headers, body))) {
    return new Response(null, { status: 401 });
  }

  let id: string;
  let input: Buffer;
  try {
    const { type, data } = JSON.parse(body);
    const { event, payload } = data;
    id = data.id;
    if (type !== 'outbox' || event !== 'ledger.changed' || payload.event !== event || typeof id !== 'string' || !id) throw new Error();
    const revision = payload.detail.rev;
    const { charges, chargesTruncated } = payload.data;
    if (payload.truncated || chargesTruncated !== false || !Array.isArray(charges) || !Number.isSafeInteger(revision)) throw new Error();
    // Keep only the dates of non-projected charges. No amounts or subscription IDs go on disk.
    const days: string[] = [];
    for (const { date, projected } of charges) {
      if (
        typeof projected !== 'boolean' ||
        typeof date !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        new Date(date).toISOString().slice(0, 10) !== date
      ) {
        throw new Error();
      }
      if (!projected) days.push(date);
    }
    input = Buffer.from(JSON.stringify({ revision, days }));
  } catch {
    return new Response(null, { status: 422 });
  }

  // A retry has a fresh nonce but the same outbox row ID. Confirm an uncertain save by ID and input.
  const options = { timeoutMs: 3000 };
  let saved = await requestJobChecked(id, input, options);
  if (!saved.ok && saved.outcome === 'unknown') saved = await readJobStatusChecked(id, input, options);
  if (!saved.ok) return new Response(null, { status: saved.outcome === 'conflict' ? 409 : 503 });
  return Response.json({ accepted: id }, { status: 202 });
}
