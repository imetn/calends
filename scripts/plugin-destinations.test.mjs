// 权限里的「发往」：用户自己填地址的提醒渠道也要写出来，不能显示「无」。全部使用虚构地址。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { sendDestinations } from '../app/src/plugins/destinations.ts';
import { validatePluginManifest } from '../shared/plugin-contract.ts';

test('回归：Bark 权限写明发往用户填写的地址，填好后显示实际网址', () => {
  const bundle = JSON.parse(readFileSync(new URL('../examples/plugins/bark-webhook/bundle.json', import.meta.url), 'utf8'));
  const { value: manifest } = validatePluginManifest(bundle.manifest);
  const to = (config) => sendDestinations(manifest.capabilities.egress, manifest.contributes.webhooks, config);
  assert.deepEqual(to(undefined), [null]);
  assert.deepEqual(to({ url: '' }), [null]);
  assert.deepEqual(to({ url: 'not a url' }), [null]);
  assert.deepEqual(to({ url: 'https://bark.example.com/push' }), ['https://bark.example.com']);
});

test('清单声明的主机照常列出，同一地址只列一次；不外发的插件仍然没有', () => {
  const own = [{ url: '{{config.url}}' }, { url: '{{ config.backup }}' }];
  assert.deepEqual(sendDestinations([], []), []);
  assert.deepEqual(sendDestinations(['https://a.example.com'], [{ url: 'https://a.example.com/hook' }]), ['https://a.example.com']);
  assert.deepEqual(sendDestinations(['https://a.example.com'], own, { url: 'https://a.example.com/x' }), ['https://a.example.com', null]);
  assert.deepEqual(sendDestinations([], own), [null]);
});
