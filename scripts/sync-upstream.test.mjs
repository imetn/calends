import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW_PATH = join(ROOT, '.github/workflows/sync-upstream.yml');
const WORKFLOW = readFileSync(WORKFLOW_PATH, 'utf8');

function extractRunScript(yaml) {
  const match = yaml.match(/\n([ \t]+)run: \|\n([\s\S]+)$/);
  assert.ok(match, 'sync-upstream.yml 应包含多行 run 脚本');
  const indent = match[1].length + 2;
  const lines = [];
  for (const line of match[2].split('\n')) {
    if (line.trim() === '') {
      lines.push('');
      continue;
    }
    if (line.length < indent || /\S/.test(line.slice(0, indent))) break;
    lines.push(line.slice(indent));
  }
  return lines.join('\n').trimEnd() + '\n';
}

const SYNC_SCRIPT = extractRunScript(WORKFLOW);

function gitEnv(globalConfig, extra = {}) {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_AUTHOR_NAME: 'Calends Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Calends Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    ...extra,
  };
}

function git(cwd, args, globalConfig) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: gitEnv(globalConfig),
  }).trim();
}

function setupFixture({ defaultBranch = 'main' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'calends-sync-upstream-'));
  try {
    const emptyConfig = join(dir, 'gitconfig');
    writeFileSync(emptyConfig, '');
    const upstream = join(dir, 'upstream.git');
    const upstreamWork = join(dir, 'upstream-work');
    const origin = join(dir, 'origin.git');
    const checkout = join(dir, 'checkout');

    git(dir, ['init', '--bare', upstream], emptyConfig);
    git(dir, ['init', upstreamWork], emptyConfig);
    git(upstreamWork, ['checkout', '-b', 'main'], emptyConfig);
    writeFileSync(join(upstreamWork, 'app.txt'), 'v1\n');
    git(upstreamWork, ['add', 'app.txt'], emptyConfig);
    git(upstreamWork, ['commit', '-m', 'initial'], emptyConfig);
    git(upstreamWork, ['remote', 'add', 'origin', upstream], emptyConfig);
    git(upstreamWork, ['push', 'origin', 'main'], emptyConfig);

    git(dir, ['clone', '--bare', upstream, origin], emptyConfig);
    if (defaultBranch !== 'main') {
      const headSha = git(origin, ['rev-parse', 'refs/heads/main'], emptyConfig);
      git(origin, ['update-ref', `refs/heads/${defaultBranch}`, headSha], emptyConfig);
      git(origin, ['symbolic-ref', 'HEAD', `refs/heads/${defaultBranch}`], emptyConfig);
      git(origin, ['update-ref', '-d', 'refs/heads/main'], emptyConfig);
    }
    git(dir, ['clone', '--branch', defaultBranch, origin, checkout], emptyConfig);

    return {
      dir,
      upstream,
      upstreamWork,
      origin,
      checkout,
      git(cwd, args) {
        return git(cwd, args, emptyConfig);
      },
      commitUpstream(file, content, msg, tag, { lightweight = false } = {}) {
        const full = join(upstreamWork, file);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
        git(upstreamWork, ['add', file], emptyConfig);
        git(upstreamWork, ['commit', '-m', msg], emptyConfig);
        const sha = git(upstreamWork, ['rev-parse', 'HEAD'], emptyConfig);
        if (tag) {
          git(upstreamWork, lightweight ? ['tag', tag] : ['tag', '-a', tag, '-m', `release ${tag}`], emptyConfig);
          git(upstreamWork, ['push', 'origin', 'main', tag], emptyConfig);
        } else {
          git(upstreamWork, ['push', 'origin', 'main'], emptyConfig);
        }
        return sha;
      },
      runSync(env = {}) {
        return spawnSync('bash', ['-c', SYNC_SCRIPT], {
          cwd: checkout,
          encoding: 'utf8',
          env: gitEnv(emptyConfig, {
            UPSTREAM_URL: upstream,
            TARGET_REF: 'main',
            TARGET_BRANCH: defaultBranch,
            HAS_CUSTOM_TOKEN: 'false',
            ...env,
          }),
        });
      },
      runSyncAsync(env = {}) {
        return new Promise((resolvePromise, reject) => {
          const child = spawn('bash', ['-c', SYNC_SCRIPT], {
            cwd: checkout,
            env: gitEnv(emptyConfig, {
              UPSTREAM_URL: upstream,
              TARGET_REF: 'main',
              TARGET_BRANCH: defaultBranch,
              HAS_CUSTOM_TOKEN: 'false',
              ...env,
            }),
          });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (chunk) => {
            stdout += chunk;
          });
          child.stderr.on('data', (chunk) => {
            stderr += chunk;
          });
          child.on('error', reject);
          child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
        });
      },
      cleanup() {
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

test('workflow 配置跳过上游自身、定时同步默认关闭（需显式开启 CALENDS_AUTO_SYNC）、最小权限且无表达式注入', () => {
  assert.match(WORKFLOW, /^on:\n  workflow_dispatch:/m);
  assert.match(WORKFLOW, /^\s*schedule:\n[\s\S]*cron:\s*'15 \*\/6 \* \* \*'/m);
  assert.doesNotMatch(WORKFLOW, /^\s*(push|pull_request):/m);
  assert.match(WORKFLOW, /github\.repository != 'imetn\/calends'/);
  assert.match(WORKFLOW, /vars\.CALENDS_AUTO_SYNC == 'true'/);
  assert.match(WORKFLOW, /^permissions:\s*\{\}/m);
  assert.match(WORKFLOW, /contents:\s*write/);
  assert.match(WORKFLOW, /cancel-in-progress:\s*false/);
  assert.match(WORKFLOW, /fetch-depth:\s*0/);
  assert.match(WORKFLOW, /token:\s*\$\{\{\s*secrets\.UPSTREAM_SYNC_TOKEN \|\| github\.token\s*\}\}/);
  assert.match(SYNC_SCRIPT, /git -c http\.https:\/\/github\.com\/\.extraheader= fetch --no-tags --/);
  assert.doesNotMatch(SYNC_SCRIPT, /\$\{\{/, 'run 脚本内不得直接插值 GitHub Actions 表达式');
});

test('可快进同步上游 main、带注释/轻量 tag 及 detached HEAD，已最新时幂等退出', () => {
  const fx = setupFixture();
  try {
    const v12 = fx.commitUpstream('app.txt', 'v1.2.0\n', 'release 1.2.0', 'v1.2.0');
    const v121 = fx.commitUpstream('app.txt', 'v1.2.1\n', 'release 1.2.1', 'v1.2.1', { lightweight: true });
    const latest = fx.commitUpstream('app.txt', 'v1.3.0-dev\n', 'next commit');

    // 先同步到带前后空格的带注释 release tag
    const resTag = fx.runSync({ TARGET_REF: ' v1.2.0 ' });
    assert.equal(resTag.status, 0, resTag.stderr);
    assert.equal(fx.git(fx.origin, ['rev-parse', 'refs/heads/main']), v12);

    // 再次同步同一 tag 时直接返回已是最新
    const resSame = fx.runSync({ TARGET_REF: 'v1.2.0' });
    assert.equal(resSame.status, 0, resSame.stderr);
    assert.match(resSame.stdout, /Already up to date/);

    // detached HEAD 同步到轻量 tag
    fx.git(fx.checkout, ['checkout', '--detach', 'HEAD']);
    const resLightTag = fx.runSync({ TARGET_REF: 'v1.2.1' });
    assert.equal(resLightTag.status, 0, resLightTag.stderr);
    assert.equal(fx.git(fx.origin, ['rev-parse', 'refs/heads/main']), v121);

    // 纯空白 TARGET_REF 回退到 main
    const resMain = fx.runSync({ TARGET_REF: '   ' });
    assert.equal(resMain.status, 0, resMain.stderr);
    assert.equal(fx.git(fx.origin, ['rev-parse', 'refs/heads/main']), latest);

    // HEAD 领先旧 tag 时不降级、不报错
    const resOlder = fx.runSync({ TARGET_REF: 'v1.2.0' });
    assert.equal(resOlder.status, 0, resOlder.stderr);
    assert.match(resOlder.stdout, /Already up to date/);
    assert.equal(fx.git(fx.origin, ['rev-parse', 'refs/heads/main']), latest);

    // 不存在的上游 ref 清晰报错
    const resMissing = fx.runSync({ TARGET_REF: 'v9.9.9' });
    assert.notEqual(resMissing.status, 0);
  } finally {
    fx.cleanup();
  }
});

test('支持非 main 的默认分支名快进推送', () => {
  const fx = setupFixture({ defaultBranch: 'master' });
  try {
    const latest = fx.commitUpstream('app.txt', 'v2\n', 'upstream update');
    const res = fx.runSync();
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fx.git(fx.origin, ['rev-parse', 'refs/heads/master']), latest);
  } finally {
    fx.cleanup();
  }
});

test('本地存在分叉提交或不相关历史时安全失败且不覆盖远端分支', () => {
  const fx = setupFixture();
  try {
    fx.commitUpstream('app.txt', 'upstream\n', 'upstream commit');
    writeFileSync(join(fx.checkout, 'wrangler.jsonc'), '{"name":"my-calends"}\n');
    fx.git(fx.checkout, ['add', 'wrangler.jsonc']);
    fx.git(fx.checkout, ['commit', '-m', 'local custom config']);
    fx.git(fx.checkout, ['push', 'origin', 'main']);
    const before = fx.git(fx.origin, ['rev-parse', 'refs/heads/main']);

    const res = fx.runSync();
    assert.notEqual(res.status, 0);
    assert.match(res.stdout + res.stderr, /Cannot fast-forward/);
    assert.equal(fx.git(fx.origin, ['rev-parse', 'refs/heads/main']), before);

    // 不相关历史（例如重新初始化的单提交副本）同样安全拒绝
    fx.git(fx.checkout, ['checkout', '--orphan', 'orphan-main']);
    fx.git(fx.checkout, ['commit', '-m', 'squashed copy']);
    fx.git(fx.checkout, ['branch', '-M', 'main']);
    const orphanRes = fx.runSync();
    assert.notEqual(orphanRes.status, 0);
    assert.match(orphanRes.stdout + orphanRes.stderr, /Cannot fast-forward/);
  } finally {
    fx.cleanup();
  }
});

test('拒绝非法或危险的 ref / branch 输入，并清洗错误输出中的换行', () => {
  const fx = setupFixture();
  try {
    for (const bad of ['--upload-pack=evil', 'main:other', '../main', 'main..HEAD', 'main;echo pwned', 'foo@{0}', 'main\n::notice::injected']) {
      const res = fx.runSync({ TARGET_REF: bad });
      assert.notEqual(res.status, 0, `应拒绝非法 ref: ${bad}`);
      assert.match(res.stdout + res.stderr, /Invalid upstream ref/);
      assert.doesNotMatch(res.stdout, /\n::notice::injected/);
    }
    const badBranch = fx.runSync({ TARGET_BRANCH: 'main:other' });
    assert.notEqual(badBranch.status, 0);
    assert.match(badBranch.stdout + badBranch.stderr, /Invalid target branch/);
  } finally {
    fx.cleanup();
  }
});

test('推送失败时仅在默认 token 且推送范围涉及 workflows 时提示配置 UPSTREAM_SYNC_TOKEN', () => {
  const fx = setupFixture();
  try {
    const hookPath = join(fx.origin, 'hooks', 'pre-receive');
    writeFileSync(hookPath, '#!/bin/sh\necho "rejected by hook" >&2\nexit 1\n');
    chmodSync(hookPath, 0o755);

    // 仅普通文件改动且推送失败（例如分支保护）：不应误报 workflow 权限提示
    fx.commitUpstream('app.txt', 'v2\n', 'normal change');
    const ordinaryFailure = fx.runSync({ HAS_CUSTOM_TOKEN: 'false' });
    assert.notEqual(ordinaryFailure.status, 0);
    assert.doesNotMatch(ordinaryFailure.stdout + ordinaryFailure.stderr, /UPSTREAM_SYNC_TOKEN/);

    // 重置回旧 HEAD，上游新增再删除 workflow（中间提交触及 .github/workflows/）：默认 token 失败时应提示
    fx.git(fx.checkout, ['reset', '--hard', 'origin/main']);
    fx.commitUpstream('.github/workflows/temp.yml', 'name: Temp\n', 'add temp workflow');
    rmSync(join(fx.upstreamWork, '.github/workflows/temp.yml'));
    fx.git(fx.upstreamWork, ['add', '-A']);
    fx.git(fx.upstreamWork, ['commit', '-m', 'remove temp workflow']);
    fx.git(fx.upstreamWork, ['push', 'origin', 'main']);

    const withDefaultToken = fx.runSync({ HAS_CUSTOM_TOKEN: 'false' });
    assert.notEqual(withDefaultToken.status, 0);
    assert.match(withDefaultToken.stdout + withDefaultToken.stderr, /UPSTREAM_SYNC_TOKEN/);

    // 改用自定义 token 失败时不再重复提示配置 UPSTREAM_SYNC_TOKEN
    fx.git(fx.checkout, ['reset', '--hard', 'origin/main']);
    const withCustomToken = fx.runSync({ HAS_CUSTOM_TOKEN: 'true' });
    assert.notEqual(withCustomToken.status, 0);
    assert.doesNotMatch(withCustomToken.stdout + withCustomToken.stderr, /UPSTREAM_SYNC_TOKEN/);
  } finally {
    fx.cleanup();
  }
});

test('TARGET_REF=latest 通过公开跳转解析最新稳定版标签并拒绝非法标签', async () => {
  const fx = setupFixture();
  let mode = 'valid';
  const server = createServer((req, res) => {
    if (req.url === '/releases/latest') {
      if (mode === 'valid') {
        res.writeHead(302, { Location: '/releases/tag/v1.2.0' });
        res.end();
        return;
      }
      if (mode === 'bad-tag') {
        res.writeHead(302, { Location: '/releases/tag/v1.2.0-rc1' });
        res.end();
        return;
      }
      res.writeHead(503);
      res.end('unavailable');
      return;
    }
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const latestUrl = `http://127.0.0.1:${port}/releases/latest`;
  try {
    const v12 = fx.commitUpstream('app.txt', 'v1.2.0\n', 'release 1.2.0', 'v1.2.0');
    fx.commitUpstream('app.txt', 'v1.3.0-dev\n', 'unreleased commit');

    // 先测试非法标签（预发布 tag）被拒绝且不修改远端
    mode = 'bad-tag';
    const before = fx.git(fx.origin, ['rev-parse', 'refs/heads/main']);
    const resBad = await fx.runSyncAsync({ TARGET_REF: 'latest', UPSTREAM_LATEST_URL: latestUrl });
    assert.notEqual(resBad.status, 0);
    assert.match(resBad.stdout + resBad.stderr, /Could not resolve latest stable release tag/);
    assert.equal(fx.git(fx.origin, ['rev-parse', 'refs/heads/main']), before);

    // 正常跳转到稳定版 v1.2.0 时只同步到 v1.2.0（不提前拉未发布的 main）
    mode = 'valid';
    const resOk = await fx.runSyncAsync({ TARGET_REF: 'latest', UPSTREAM_LATEST_URL: latestUrl });
    assert.equal(resOk.status, 0, resOk.stderr);
    assert.match(resOk.stdout, /Resolved latest stable release tag: v1\.2\.0/);
    assert.equal(fx.git(fx.origin, ['rev-parse', 'refs/heads/main']), v12);
  } finally {
    await new Promise((r) => server.close(r));
    fx.cleanup();
  }
});
