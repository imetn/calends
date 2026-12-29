import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AI_PROVIDERS,
  configView,
  getProvider,
  inferProvider,
  isConfigured,
  isMissingOpenCodeSessionError,
  isOfficialProviderHost,
  isOpenCodeBaseUrl,
  isProviderId,
  modelDisplayName,
  modelsRequest,
  modelsRequestCandidates,
  normalizeSessionId,
  normProviderBaseUrl,
  parseModelsResponse,
  providerRequestHeaders,
  resolveProvider,
} from './ai-providers.ts';
import { probeProviderModel, streamTurn } from '../worker/ai/provider.ts';

test('供应商注册表：每个预设具备合法协议与唯一 id', () => {
  const ids = new Set(AI_PROVIDERS.map((p) => p.id));
  assert.equal(ids.size, AI_PROVIDERS.length);
  assert.ok(isProviderId('deepseek'));
  assert.ok(isProviderId('openai'));
  assert.ok(isProviderId('anthropic'));
  assert.ok(isProviderId('google'));
  assert.ok(isProviderId('openrouter'));
  assert.ok(isProviderId('custom-openai'));
  assert.ok(isProviderId('custom-anthropic'));
  assert.equal(isProviderId('unknown-provider'), false);
  assert.equal(getProvider('anthropic')?.protocol, 'anthropic');
  assert.equal(getProvider('google')?.protocol, 'google');
  assert.equal(getProvider('openrouter')?.protocol, 'openai-compatible');
});

test('旧配置无 provider 字段时按 Base URL 自动推断供应商', () => {
  assert.equal(inferProvider(undefined), 'deepseek');
  assert.equal(inferProvider(''), 'deepseek');
  assert.equal(inferProvider('https://api.deepseek.com'), 'deepseek');
  assert.equal(inferProvider('https://api.openai.com/v1'), 'openai');
  assert.equal(inferProvider('https://api.openai.com'), 'openai');
  assert.equal(inferProvider('https://api.anthropic.com/v1'), 'anthropic');
  assert.equal(inferProvider('https://generativelanguage.googleapis.com/v1beta'), 'google');
  // 早期通过 Google OpenAI 兼容端点保存的配置必须保持兼容模式
  assert.equal(inferProvider('https://generativelanguage.googleapis.com/v1beta/openai'), 'custom-openai');
  assert.equal(inferProvider('https://openrouter.ai/api/v1'), 'openrouter');
  assert.equal(inferProvider('https://open.bigmodel.cn/api/paas/v4'), 'zhipu');
  assert.equal(inferProvider('https://ark.cn-beijing.volces.com/api/v3'), 'ark');
  assert.equal(inferProvider('https://dashscope.aliyuncs.com/compatible-mode/v1'), 'dashscope');
  assert.equal(inferProvider('https://api.moonshot.cn/v1'), 'moonshot');
  assert.equal(inferProvider('http://localhost:11434/v1'), 'ollama');
  assert.equal(inferProvider('https://relay.example.com/v1'), 'custom-openai');

  // 显式 provider 优先于 baseUrl（方便给 OpenAI/Claude 填自定义代理地址）
  assert.equal(resolveProvider({ provider: 'anthropic', baseUrl: 'https://proxy.example.com/v1' }).id, 'anthropic');
  assert.equal(resolveProvider({ baseUrl: 'https://api.openai.com/v1' }).id, 'openai');
});

test('Base URL 规范化：按协议去掉误填端点并补齐官方裸域名版本路径', () => {
  assert.equal(normProviderBaseUrl('deepseek', ''), 'https://api.deepseek.com');
  assert.equal(normProviderBaseUrl('openai', 'https://api.openai.com'), 'https://api.openai.com/v1');
  assert.equal(normProviderBaseUrl('openai', 'https://api.openai.com/v1/responses/'), 'https://api.openai.com/v1');
  assert.equal(normProviderBaseUrl('openai', 'https://api.openai.com/v1/chat/completions'), 'https://api.openai.com/v1');
  assert.equal(normProviderBaseUrl('anthropic', 'https://api.anthropic.com'), 'https://api.anthropic.com/v1');
  assert.equal(normProviderBaseUrl('anthropic', 'https://api.anthropic.com/v1/messages'), 'https://api.anthropic.com/v1');
  assert.equal(normProviderBaseUrl('google', 'https://generativelanguage.googleapis.com'), 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(normProviderBaseUrl('google', 'https://generativelanguage.googleapis.com/v1beta/models'), 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(normProviderBaseUrl('custom-openai', ''), '');
  assert.equal(normProviderBaseUrl('custom-openai', 'https://my-gateway.local/v1/chat/completions'), 'https://my-gateway.local/v1');
});

test('配置视图：不泄露完整 Key，免 Key 本地服务（Ollama）按模型判为已配置', () => {
  const v = configView({ provider: 'anthropic', apiKey: 'sk-ant-secret9876', model: 'claude-sonnet-4-5' });
  assert.equal(v.configured, true);
  assert.equal(v.provider, 'anthropic');
  assert.equal(v.keyHint, '…9876');
  assert.equal(v.baseUrl, 'https://api.anthropic.com/v1');
  assert.ok(!JSON.stringify(v).includes('secret'));

  assert.equal(isConfigured(undefined), false);
  assert.equal(isConfigured({ provider: 'openai', model: 'gpt-4.1-mini' }), false);
  assert.equal(isConfigured({ provider: 'ollama', model: 'qwen3:8b' }), true);
  assert.equal(isConfigured({ provider: 'ollama' }), false);

  assert.equal(modelDisplayName('deepseek', 'deepseek-flash'), 'DeepSeek V4.1 Flash');
  assert.equal(modelDisplayName('anthropic', 'claude-sonnet-4-5'), 'claude-sonnet-4-5');
  assert.equal(modelDisplayName('openai', ''), 'OpenAI');
});

test('模型列表请求与响应解析：覆盖 OpenAI 兼容、Anthropic 与 Google Gemini', () => {
  const oai = modelsRequest('openai', 'https://api.openai.com/v1/', 'sk-1');
  assert.equal(oai.url, 'https://api.openai.com/v1/models');
  assert.equal(oai.headers.authorization, 'Bearer sk-1');
  assert.deepEqual(parseModelsResponse('openai', { data: [{ id: 'gpt-4.1-mini' }, { id: 'o4-mini' }] }), ['gpt-4.1-mini', 'o4-mini']);

  const ollama = modelsRequest('openai-compatible', 'http://localhost:11434/v1', undefined);
  assert.equal(ollama.url, 'http://localhost:11434/v1/models');
  assert.deepEqual(ollama.headers, {});

  const ant = modelsRequest('anthropic', 'https://api.anthropic.com/v1', 'sk-ant');
  assert.equal(ant.url, 'https://api.anthropic.com/v1/models?limit=100');
  assert.equal(ant.headers['x-api-key'], 'sk-ant');
  assert.equal(ant.headers['anthropic-version'], '2023-06-01');
  assert.deepEqual(parseModelsResponse('anthropic', { data: [{ id: 'claude-sonnet-4-5' }] }), ['claude-sonnet-4-5']);

  const goo = modelsRequest('google', 'https://generativelanguage.googleapis.com/v1beta', 'AIza-key');
  assert.equal(goo.url, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200');
  assert.equal(goo.headers['x-goog-api-key'], 'AIza-key');
  assert.deepEqual(
    parseModelsResponse('google', {
      models: [
        { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
      ],
    }),
    ['gemini-2.5-flash'],
  );
});

test('反代探测候选与宽松模型响应解析：自动补 /v1、Anthropic Bearer 回退及数组/models 变体', () => {
  assert.equal(isOfficialProviderHost('openai', 'https://api.openai.com/v1'), true);
  assert.equal(isOfficialProviderHost('openai', 'https://proxy.example.com/v1'), false);
  assert.equal(isOfficialProviderHost('custom-openai', 'https://proxy.example.com/v1'), false);

  // 未写 /v1 的反代根地址会依次探测 /models 与 /v1/models
  const cands = modelsRequestCandidates('openai-compatible', 'https://proxy.example.com', 'sk-proxy');
  assert.deepEqual(
    cands.map((c) => [c.url, c.resolvedBaseUrl]),
    [
      ['https://proxy.example.com/models', 'https://proxy.example.com'],
      ['https://proxy.example.com/v1/models', 'https://proxy.example.com/v1'],
    ],
  );

  // 已带 /v1 时不再重复拼 /v1/v1
  const v1Cands = modelsRequestCandidates('openai-compatible', 'https://proxy.example.com/v1', 'sk-proxy');
  assert.deepEqual(
    v1Cands.map((c) => c.url),
    ['https://proxy.example.com/v1/models'],
  );

  // Anthropic 自定义反代同时生成 x-api-key、/v1 和 Bearer 回退
  const antCands = modelsRequestCandidates('anthropic', 'https://relay.example.com', 'sk-ant');
  assert.ok(antCands.some((c) => c.url === 'https://relay.example.com/v1/models?limit=100' && c.headers['x-api-key'] === 'sk-ant'));
  assert.ok(antCands.some((c) => c.url === 'https://relay.example.com/v1/models' && c.headers.authorization === 'Bearer sk-ant'));

  // 宽松解析顶层数组、字符串数组与 { models } 变体
  assert.deepEqual(parseModelsResponse('openai-compatible', [{ id: 'gpt-4o' }, { model: 'deepseek-chat' }, { id: 'gpt-4o' }]), ['gpt-4o', 'deepseek-chat']);
  assert.deepEqual(parseModelsResponse('openai-compatible', ['auto/deepseek-v4.1-flash', 'claude-sonnet-4-5']), [
    'auto/deepseek-v4.1-flash',
    'claude-sonnet-4-5',
  ]);
  assert.deepEqual(parseModelsResponse('openai-compatible', { models: [{ name: 'models/qwen3:8b' }, { id: 'llama3.3' }] }), ['qwen3:8b', 'llama3.3']);
});

function sseOk(text: string): Response {
  const chunk = JSON.stringify({
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'deepseek-v4.1-flash',
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
  });
  const end = JSON.stringify({
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'deepseek-v4.1-flash',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  });
  return new Response(`data: ${chunk}\n\ndata: ${end}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function jsonOk(text: string): Response {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      created: 1,
      model: 'deepseek-v4.1-flash',
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function missingSession400(): Response {
  return new Response(
    JSON.stringify({
      error: {
        message: 'Request is missing x-opencode-session and cannot be routed efficiently. Please see https://opencode.ai/docs/console/go/#where-can-i-use-it',
      },
    }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  );
}

test('Issue #46：OpenCode Go 端点识别、会话头构造与错误判定', () => {
  assert.equal(isOpenCodeBaseUrl('https://opencode.ai/zen/go/v1'), true);
  assert.equal(isOpenCodeBaseUrl('https://opencode.ai/inference/go/v1'), true);
  assert.equal(isOpenCodeBaseUrl('https://sub.opencode.ai/v1'), true);
  assert.equal(isOpenCodeBaseUrl('https://proxy.example.com/zen/go/v1'), true);
  assert.equal(isOpenCodeBaseUrl('https://proxy.example.com/inference/go/openai/v1'), true);
  assert.equal(isOpenCodeBaseUrl('https://api.openai.com/v1'), false);
  assert.equal(isOpenCodeBaseUrl('https://relay.example.com/v1'), false);
  assert.equal(isOpenCodeBaseUrl('https://evilopencode.ai/v1'), false);
  assert.equal(isOpenCodeBaseUrl('https://proxy.example.com/zen/gold/v1'), false);
  assert.equal(isOpenCodeBaseUrl('not-a-url'), false);

  assert.equal(normalizeSessionId('  abc_123-XYZ!@#  '), 'abc_123-XYZ');
  assert.equal(normalizeSessionId('   !!!  '), undefined);
  assert.equal(normalizeSessionId('ses_'), undefined);
  assert.equal(normalizeSessionId('ses_!!!'), undefined);
  assert.equal(normalizeSessionId('a'.repeat(100))?.length, 64);

  assert.deepEqual(providerRequestHeaders('https://opencode.ai/zen/go/v1', { sessionId: 'chat42' }), {
    'x-opencode-session': 'ses_chat42',
    'user-agent': 'calends/1.0',
  });
  assert.equal(providerRequestHeaders('https://opencode.ai/zen/go/v1', { sessionId: 'ses_already' })?.['x-opencode-session'], 'ses_already');
  assert.equal(providerRequestHeaders('https://api.openai.com/v1', { sessionId: 'chat42' }), undefined);
  assert.deepEqual(providerRequestHeaders('https://relay.example.com/v1', { sessionId: 'chat42', forceOpenCodeSession: true }), {
    'x-opencode-session': 'ses_chat42',
    'user-agent': 'calends/1.0',
  });

  assert.equal(isMissingOpenCodeSessionError({ statusCode: 400, message: 'Request is missing x-opencode-session' }), true);
  assert.equal(isMissingOpenCodeSessionError({ statusCode: 400, responseBody: '{"error":{"message":"missing x-opencode-session"}}' }), true);
  assert.equal(isMissingOpenCodeSessionError({ statusCode: 401, message: 'x-opencode-session' }), false);
  assert.equal(isMissingOpenCodeSessionError({ statusCode: 400, message: 'invalid model' }), false);

  // 前端对话请求把稳定的 chat.id 作为 sessionId 传给服务端
  const ui = readFileSync(new URL('../app/src/views/assistant-chat.ts', import.meta.url), 'utf8');
  assert.match(ui, /transport\(\{[^}]*sessionId:\s*chatId/);
});

test('Issue #46：streamTurn 与 probeProviderModel 为 OpenCode Go 直连和反代携带稳定 x-opencode-session，且不影响其他供应商', async () => {
  const seen: Array<{ url: string; session: string | null; ua: string | null }> = [];
  const capture =
    (res: () => Response): typeof fetch =>
    async (input, init) => {
      const h = new Headers(init?.headers);
      seen.push({ url: String(input), session: h.get('x-opencode-session'), ua: h.get('user-agent') });
      return res();
    };

  // 1) 直连 opencode.ai/zen/go/v1：首次请求即带 x-opencode-session 和 calends/1.0
  const direct = await streamTurn(
    { provider: 'custom-openai', baseUrl: 'https://opencode.ai/zen/go/v1', apiKey: 'sk-go', model: 'deepseek-v4.1-flash' },
    'sys',
    [{ role: 'user', content: 'hi' }],
    undefined,
    () => {},
    new AbortController().signal,
    capture(() => sseOk('hello')),
    0,
    { id: 'conv99' },
  );
  assert.equal(direct.turn.content, 'hello');
  assert.equal(direct.openCodeSession, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].session, 'ses_conv99');
  assert.match(seen[0].ua ?? '', /^calends\/1\.0/);

  // 2) 普通第三方 OpenAI 兼容端点：不发送 x-opencode-session
  seen.length = 0;
  await streamTurn(
    { provider: 'custom-openai', baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-r', model: 'gpt-4o' },
    'sys',
    [{ role: 'user', content: 'hi' }],
    undefined,
    () => {},
    new AbortController().signal,
    capture(() => sseOk('plain')),
    0,
    { id: 'conv99' },
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].session, null);
  assert.doesNotMatch(seen[0].ua ?? '', /^calends\/1\.0/);

  // 3) 隐藏域名的反代转发到 OpenCode Go：首次 400 报缺少 x-opencode-session 时自动补头重试一次并成功
  seen.length = 0;
  let calls = 0;
  const proxied = await streamTurn(
    { provider: 'custom-openai', baseUrl: 'https://my-relay.example.com/v1', apiKey: 'sk-go', model: 'deepseek-v4.1-flash' },
    'sys',
    [{ role: 'user', content: 'hi' }],
    undefined,
    () => {},
    new AbortController().signal,
    capture(() => (++calls === 1 ? missingSession400() : sseOk('recovered'))),
    0,
    { id: 'conv77' },
  );
  assert.equal(proxied.turn.content, 'recovered');
  assert.equal(proxied.openCodeSession, true);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].session, null);
  assert.equal(seen[1].session, 'ses_conv77');
  assert.match(seen[1].ua ?? '', /^calends\/1\.0/);

  // 3b) 已记住 forceOpenCode 时后续轮次一次成功，不重复触发 400
  seen.length = 0;
  await streamTurn(
    { provider: 'custom-openai', baseUrl: 'https://my-relay.example.com/v1', apiKey: 'sk-go', model: 'deepseek-v4.1-flash' },
    'sys',
    [{ role: 'user', content: 'hi' }],
    undefined,
    () => {},
    new AbortController().signal,
    capture(() => sseOk('sticky')),
    0,
    { id: 'conv77', forceOpenCode: true },
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].session, 'ses_conv77');

  // 3c) 持续报缺头时反代最多重试 1 次、直连不重试；无关 400 不触发重试
  seen.length = 0;
  await assert.rejects(
    () =>
      streamTurn(
        { provider: 'custom-openai', baseUrl: 'https://my-relay.example.com/v1', apiKey: 'sk-go', model: 'deepseek-v4.1-flash' },
        'sys',
        [{ role: 'user', content: 'hi' }],
        undefined,
        () => {},
        new AbortController().signal,
        capture(() => missingSession400()),
        0,
        { id: 'conv77' },
      ),
    (err: unknown) => (err as { kind?: string }).kind === 'params',
  );
  assert.equal(seen.length, 2);

  seen.length = 0;
  await assert.rejects(() =>
    streamTurn(
      { provider: 'custom-openai', baseUrl: 'https://opencode.ai/zen/go/v1', apiKey: 'sk-go', model: 'deepseek-v4.1-flash' },
      'sys',
      [{ role: 'user', content: 'hi' }],
      undefined,
      () => {},
      new AbortController().signal,
      capture(() => missingSession400()),
      0,
      { id: 'conv77' },
    ),
  );
  assert.equal(seen.length, 1);

  seen.length = 0;
  await assert.rejects(() =>
    streamTurn(
      { provider: 'custom-openai', baseUrl: 'https://my-relay.example.com/v1', apiKey: 'sk-go', model: 'bad-model' },
      'sys',
      [{ role: 'user', content: 'hi' }],
      undefined,
      () => {},
      new AbortController().signal,
      capture(() => new Response(JSON.stringify({ error: { message: 'unknown model' } }), { status: 400, headers: { 'content-type': 'application/json' } })),
      0,
      { id: 'conv77' },
    ),
  );
  assert.equal(seen.length, 1);

  // 3d) Anthropic 兼容端点经反代转发到 OpenCode Go，OpenAI 风格 400 错误体也能触发补头重试
  seen.length = 0;
  calls = 0;
  const antProxy = await probeProviderModel(
    { provider: 'custom-anthropic', baseUrl: 'https://my-relay.example.com/v1', apiKey: 'sk-go', model: 'claude-sonnet-4-5' },
    capture(() =>
      ++calls === 1
        ? missingSession400()
        : new Response(
            JSON.stringify({
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-4-5',
              content: [{ type: 'text', text: 'OK' }],
              stop_reason: 'end_turn',
              usage: { input_tokens: 4, output_tokens: 1 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
    ),
  );
  assert.equal(antProxy.ok, true);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].session, null);
  assert.match(seen[1].session ?? '', /^ses_[a-f0-9]+$/);
  assert.match(seen[1].ua ?? '', /^calends\/1\.0/);

  // 4) probeProviderModel：直连带头与 calends/1.0 UA、反代缺头时自动补头重试
  seen.length = 0;
  const pDirect = await probeProviderModel(
    { provider: 'custom-openai', baseUrl: 'https://opencode.ai/zen/go/v1', apiKey: 'sk-go', model: 'deepseek-v4.1-flash' },
    capture(() => jsonOk('OK')),
  );
  assert.equal(pDirect.ok, true);
  assert.equal(seen.length, 1);
  assert.match(seen[0].session ?? '', /^ses_[a-f0-9]+$/);
  assert.match(seen[0].ua ?? '', /^calends\/1\.0/);

  seen.length = 0;
  calls = 0;
  const pProxy = await probeProviderModel(
    { provider: 'custom-openai', baseUrl: 'https://my-relay.example.com/v1', apiKey: 'sk-go', model: 'deepseek-v4.1-flash' },
    capture(() => (++calls === 1 ? missingSession400() : jsonOk('OK'))),
  );
  assert.equal(pProxy.ok, true);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].session, null);
  assert.match(seen[1].session ?? '', /^ses_[a-f0-9]+$/);
  assert.match(seen[1].ua ?? '', /^calends\/1\.0/);
});
