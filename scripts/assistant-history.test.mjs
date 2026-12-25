import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transformSync } from 'oxc-transform-react';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { duplicateCreation } from '../shared/assistant-result.ts';
import { extractUiFunction } from './ui-test-source.ts';

test('historical assistant errors show no retry while current errors remain actionable', () => {
  const source = extractUiFunction(new URL('../app/src/views/Assistant.tsx', import.meta.url), 'ErrorCard');
  const code = transformSync('ErrorCard.tsx', source, { lang: 'tsx', jsx: { runtime: 'classic' }, reactCompiler: false }).code.replace(/export /g, '');
  const ErrorCard = new Function('React', 'CircleAlert', 'RotateCcw', 't', code + ';return ErrorCard;')(
    React,
    () => null,
    () => null,
    (k) => k,
  );
  const error = { kind: 'network', message: 'Fictional interruption' };
  const render = (onRetry) => renderToStaticMarkup(React.createElement(ErrorCard, { error, onRetry, onSetup() {} }));
  assert.ok(!render(undefined).includes('assistant.retry'));
  assert.ok(render(() => {}).includes('assistant.retry'));
});

test('a discarded blank attempt never joins the next reasoning block or erases earlier completed steps', () => {
  const source = extractUiFunction(new URL('../app/src/views/Assistant.tsx', import.meta.url), 'reduce');
  const code = transformSync('assistant-chat.ts', source, { lang: 'ts' }).code.replace(/export /g, '');
  const reduce = new Function(code + ';return reduce;')();
  const initial = { id: 'test', role: 'assistant', status: 'streaming', parts: [] };
  const turn = [
    { type: 'reasoning', delta: 'first' },
    { type: 'step' },
    { type: 'reasoning', delta: 'discard me' },
    { type: 'step', discardReasoning: true },
    { type: 'reasoning', delta: 'second' },
    { type: 'text', delta: 'ready' },
    { type: 'done', messages: [] },
  ].reduce(reduce, initial);
  assert.deepEqual(
    turn.parts.map((p) => p.text),
    ['first', 'second', 'ready'],
  );
  assert.ok(turn.parts.filter((p) => p.kind === 'reasoning').every((p) => p.ms != null));
});

test('batch confirmation requires a finished turn, including after interruption or provider failure', () => {
  const source = extractUiFunction(new URL('../app/src/views/Assistant.tsx', import.meta.url), 'canApplyAll');
  const code = transformSync('assistant-chat.ts', source, { lang: 'ts' }).code.replace(/export /g, '');
  const allowed = new Function('duplicateCreation', code + ';return canApplyAll;')(duplicateCreation);
  const ready = { status: 'done', parts: [{ kind: 'proposal', state: 'pending' }] };
  const cards = ['2025', '2026'].map((year) => ({ ...ready.parts[0], tool: 'create_subscription', args: { name: 'Demo', start: year + '-11-16' } }));
  assert.ok(!allowed({ ...ready, parts: cards }));
  const historical = { ...ready.parts[0], tool: 'batch_update_subscriptions', args: { confirm_history: [{ id: 's', phase: '2026-01-01', previous: null }] } };
  assert.ok(!allowed({ ...ready, parts: [historical, cards[0]] }));
  assert.ok(allowed({ ...ready, parts: [{ ...historical, state: 'applied' }, cards[0]] }));
  assert.ok(allowed({ ...ready, parts: [cards[0], { ...cards[1], state: 'dismissed' }] }));
  assert.ok(allowed(ready), 'completed legacy turn without outcome');
  assert.ok(allowed({ ...ready, outcome: { status: 'complete' } }));
  for (const status of ['error', 'stopped', 'streaming']) assert.ok(!allowed({ ...ready, status }));
  for (const status of ['partial', 'limit']) assert.ok(!allowed({ ...ready, outcome: { status } }));
  assert.ok(!allowed({ ...ready, parts: [{ kind: 'proposal', state: 'unverified' }] }));
});
