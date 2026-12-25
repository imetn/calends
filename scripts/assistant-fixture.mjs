// Both the HTTP suite and the browser drive the real Worker and an ephemeral D1.
// Intercept outbound traffic in workerd. No test key, model request or fixture leaves the machine.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

export const website = (name, days) => ({
  name,
  currency: 'EUR',
  price: 12,
  cycle: { unit: 'month', every: 1 },
  category: 'Test',
  remind_days: days,
  renewal: 'auto',
  url: 'https://fictional.example.test/',
});

export const tool = (id, name, args) => ({
  tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});

export async function withAssistant(run) {
  const { outputFiles } = await build({
    entryPoints: ['worker/index.ts'],
    write: false,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'],
    mainFields: ['module', 'main'],
    external: ['node:*', 'cloudflare:*'],
  });
  const replies = [];
  const requests = [];
  const model = 'https://model.example.test/v1';
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      host: '127.0.0.1',
      port: 0,
      logRequests: false,
      modules: true,
      script: outputFiles[0].text,
      compatibilityDate: '2026-10-01',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: ['DB'],
      r2Buckets: ['FILES'],
      bindings: { DEV_BYPASS_AUTH: '1', CALENDS_TELEMETRY: '0' },
      outboundService: async (req) => {
        if (new URL(req.url).hostname === 'itunes.apple.com') return Response.json({ results: [] });
        if (req.url !== model + '/chat/completions') return new Response(null, { status: 404 });
        requests.push(await req.json());
        const delta = replies.shift();
        if (!delta || delta.status) return Response.json({ error: { message: 'Fixture error' } }, { status: delta?.status ?? 400 });
        const chunk = {
          id: 'fixture',
          model: 'fictional',
          object: 'chat.completion.chunk',
          created: 1,
          choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }],
        };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
      },
    }),
  );
  try {
    const { origin } = await mf.ready;
    const api = async (path, method = 'GET', body) => {
      const res = await fetch(origin + '/api/' + path, {
        method,
        headers: { origin, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10000),
      });
      assert.equal(res.status, 200, path + ' HTTP ' + res.status);
      return res.json();
    };
    assert.deepEqual((await api('state')).subscriptions, []);
    await api('settings', 'PUT', { language: 'zh-CN', timezone: 'UTC', baseCurrency: 'USD', categories: [{ name: 'Test' }] });
    await api('assistant/config', 'PUT', { provider: 'custom-openai', apiKey: 'fictional', baseUrl: model, model: 'fictional', effort: 'none' });
    await run({ origin, api, replies, requests });
    assert.equal(replies.length, 0, 'Every scripted model response must be consumed');
  } finally {
    await mf.dispose();
  }
}
