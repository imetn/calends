// 概览独立区块改由登记表给出后，页面结构、顺序与各区块拿到的属性保持不变。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parsers } from 'prettier/plugins/typescript';
import { transformSync } from 'oxc-transform-react';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const source = readFileSync(new URL('../app/src/views/Overview.tsx', import.meta.url), 'utf8');
const ast = await parsers.typescript.parse(source);
/** 顶层声明（含 export）按名字取源码 */
const declaration = (name) => {
  const node = ast.body.map((n) => n.declaration ?? n).find((n) => (n.id?.name ?? n.declarations?.[0]?.id?.name) === name);
  return node && source.slice(...node.range);
};

const stub = (tag) =>
  function Stub(props) {
    return React.createElement(`x-${tag}`, { 'data-props': Object.keys(props).sort().join(' ') });
  };

function overview() {
  const stubs = {
    React,
    Fragment: React.Fragment,
    t: (key) => key,
    Toolbar: ({ children }) => React.createElement('header', null, children),
    Icon: () => null,
    EmptyState: stub('empty'),
    Statement: stub('statement'),
    ChargeTimeline: stub('charges'),
    Spending: stub('spending'),
    DueSoon: stub('due'),
    WalletBrief: stub('wallet'),
    Tips: stub('tips'),
    PluginSlot: stub('cards'),
  };
  const parts = ['DueAndWallet', 'OVERVIEW_SECTIONS', 'Overview'].map(declaration).filter(Boolean);
  const code = transformSync('Overview.tsx', parts.join('\n'), { lang: 'tsx', jsx: { runtime: 'classic' }, reactCompiler: false }).code;
  return new Function(
    ...Object.keys(stubs),
    `${code}; return { Overview, sections: typeof OVERVIEW_SECTIONS === 'undefined' ? undefined : OVERVIEW_SECTIONS };`,
  )(...Object.values(stubs));
}

const render = (state) => {
  const { Overview, sections } = overview();
  const props = { state, today: '2026-10-23', onOpen() {}, onAdd() {}, ...(sections && { sections }) };
  return renderToStaticMarkup(React.createElement(Overview, props));
};
const header = '<header><button class="btn primary d-only page-add"> overview.add</button></header>';

test('概览区块的结构、顺序与属性', () => {
  const html = render({ subscriptions: [{ id: 's' }], methods: [] });
  assert.equal(
    html,
    `${header}<div class="page fade-in stack" style="gap:20px">` +
      '<x-statement data-props="onOpen state today"></x-statement>' +
      '<x-charges data-props="onOpen state today"></x-charges>' +
      '<x-spending data-props="onOpen state today"></x-spending>' +
      '<div class="grid g-2"><x-due data-props="onOpen state today"></x-due><x-wallet data-props="state today"></x-wallet></div>' +
      '<x-tips data-props="onOpen state today"></x-tips>' +
      '<x-cards data-props="slot state today"></x-cards>' +
      '</div>',
  );
});

test('空账本只画空状态', () => {
  assert.equal(render({ subscriptions: [], methods: [] }), `${header}<div class="page fade-in"><x-empty data-props="kind size title"></x-empty></div>`);
});
