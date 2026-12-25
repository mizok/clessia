// stop-verify.sh 的「工作樹非空才跑完整閘門」（#2253）：只改 .claude/ 底下（例：db-reset 席刻意保留的
// settings.json）不算 —— 那不是產品碼，改它弄不壞測試；每輪跑全套 affected 只會跟持鎖席搶資源、隨機假紅。
//
// 做法：把真的 stop-verify.sh 放進一個暫存 repo，check-harness.mjs、npx、test-gate.mjs 都換成只留記號的替身，
// 看閘門有沒有被叫到。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'stop-verify-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  const write = (rel, body) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  };
  mkdirSync(join(root, 'tools/agent-harness/hooks'), { recursive: true });
  copyFileSync(
    join(here, 'hooks/stop-verify.sh'),
    join(root, 'tools/agent-harness/hooks/stop-verify.sh'),
  );
  // 閘門的三段都換成只留記號的替身
  const mark = join(root, 'gate-ran');
  write(
    'tools/agent-harness/check-harness.mjs',
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(mark)}, 'x');`,
  );
  write('tools/agent-harness/test-gate.mjs', '');
  // npx 替身：記下參數與 NX_DAEMON；`nx show projects --affected` 回一個 project（STUB_NO_AFFECTED 時回空）
  const calls = join(root, 'npx-calls');
  write(
    'bin/npx',
    `#!/bin/sh\necho "NX_DAEMON=$NX_DAEMON $*" >> ${JSON.stringify(calls)}\n` +
      `case "$*" in *"show projects"*) [ -n "$STUB_NO_AFFECTED" ] || echo web ;; esac\nexit 0\n`,
  );
  chmodSync(join(root, 'bin/npx'), 0o755);
  write('.claude/settings.json', '{}\n');
  write('apps/web/a.ts', 'export {};\n');
  write('.gitignore', 'gate-ran\nnpx-calls\nbin/\n');
  const lock = join(mkdtempSync(join(tmpdir(), 'stop-verify-lock-')), 'fulltest.lock');
  git('add', '-A');
  git('commit', '-qm', 'init');
  const last = { stderr: '' };
  const run = (env = {}) => {
    const r = spawnSync('bash', [join(root, 'tools/agent-harness/hooks/stop-verify.sh')], {
      input: '{}',
      env: {
        ...process.env,
        PATH: `${join(root, 'bin')}:${process.env.PATH}`,
        CLESSIA_STOP_GATE: '1',
        CLESSIA_FULLTEST_LOCK: lock,
        ...env,
      },
    });
    last.stderr = String(r.stderr);
    return { code: r.status, gateRan: existsSync(mark) };
  };
  const npxCalls = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []);
  return { write, run, lock, last, npxCalls };
}

test('只改 .claude/settings.json：不跑閘門（#2253）', () => {
  const r = makeRepo();
  r.write('.claude/settings.json', '{"permissions":{}}\n');
  assert.deepEqual(r.run(), { code: 0, gateRan: false });
});

test('.claude/ 底下多一個未追蹤檔：也不跑', () => {
  const r = makeRepo();
  r.write('.claude/settings.local.json', '{}\n');
  assert.deepEqual(r.run(), { code: 0, gateRan: false });
});

test('改了產品檔：照跑（就算 .claude/ 也有改）', () => {
  const r = makeRepo();
  r.write('.claude/settings.json', '{"permissions":{}}\n');
  r.write('apps/web/a.ts', 'export const x = 1;\n');
  assert.deepEqual(r.run(), { code: 0, gateRan: true });
});

test('工作樹乾淨：不跑', () => {
  assert.deepEqual(makeRepo().run(), { code: 0, gateRan: false });
});

// #3264：七席同時在線時，每席每回合各跑一次 affected 測試（不拿鎖、多 worker、叫起 daemon）是 swap 爆的隱形來源
test('全套鎖被別人持有：整段不跑（harness／typecheck／test），印出持有者（#3264）', () => {
  const r = makeRepo();
  r.write('apps/web/a.ts', 'export const x = 1;\n');
  mkdirSync(r.lock);
  writeFileSync(join(r.lock, 'who'), 'labor-x #9999 全套');
  assert.deepEqual(r.run(), { code: 0, gateRan: false });
  assert.match(r.last.stderr, /全套鎖被 labor-x #9999 全套 持有/);
  assert.equal(r.npxCalls().filter((c) => / affected /.test(c)).length, 0);
  assert.ok(existsSync(r.lock), '別人的鎖不能動');
});

test('鎖空：拿鎖跑，typecheck／test 都 --parallel=1、不叫起 daemon，跑完放鎖（#3264）', () => {
  const r = makeRepo();
  r.write('apps/web/a.ts', 'export const x = 1;\n');
  assert.equal(r.run().code, 0);
  const affected = r.npxCalls().filter((c) => / affected /.test(c));
  assert.equal(affected.length, 2);
  for (const c of affected) {
    assert.match(c, /--parallel=1/);
    assert.match(c, /^NX_DAEMON=false /);
  }
  assert.ok(!existsSync(r.lock), '跑完要放鎖');
});

test('沒有 project 受影響（純文件）：不拿鎖、不跑 typecheck／test（#3264）', () => {
  const r = makeRepo();
  r.write('kb/x.md', '# x\n');
  assert.equal(r.run({ STUB_NO_AFFECTED: '1' }).code, 0);
  assert.equal(r.npxCalls().filter((c) => / affected /.test(c)).length, 0);
  assert.ok(!existsSync(r.lock));
});
