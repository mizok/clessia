import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// #3456：判讀與總表是審核席合不合的依據，這裡守住判法；真的跑測試那段由 workflow 自己驗
const py = (code) => {
  const r = spawnSync(
    'python3',
    [
      '-B',
      '-c',
      `import sys, json\nsys.path.insert(0, 'tools/reviewer-merge')\nimport mut, cimut\n${code}`,
    ],
    {
      encoding: 'utf8',
    },
  );
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};

test('判讀：有測試紅才算抓到；編譯失敗、收集失敗、逾時是無效', () => {
  const cases = [
    [['Test Files  1 failed | 2 passed (3)', 'Tests  1 failed | 33 passed (34)'], 1, '抓到'],
    [['Test Files  3 passed (3)', 'Tests  34 passed (34)'], 0, '存活'],
    [[], 1, '無效'], // web 編譯失敗：沒有摘要（#3293 BW3）
    [['Test Files  1 failed (1)'], 1, '無效'], // 收集失敗
    [['Test Files  1 failed | 2 passed (3)', 'Tests  20 passed (20)'], 1, '無效'],
    [['Test Files  3 passed (3)', 'Tests  34 passed (34)', 'Errors  1 error'], 1, '抓到'], // #3030
    [['Tests  1 failed (1)'], null, '無效'], // 逾時
  ];
  const got = py(
    `print(json.dumps([mut.judge(s, c)[0] for s, c, _ in json.loads(${JSON.stringify(JSON.stringify(cases))})]))`,
  );
  assert.deepEqual(
    got,
    cases.map((c) => c[2]),
  );
});

test('判讀：連線斷掉的紅不算抓到；基準本來就會印的字樣不誤判（#3451 的 A6、P6）', () => {
  const got = py(`
red = ['Test Files  3 failed (3)', 'Tests  9 failed | 21 passed (39)']
pg = 'terminating connection due to unexpected postmaster exit'
print(json.dumps([
  mut.judge_run(red, pg, 1)[0],
  mut.judge_run(red, 'Error: Database client error. Retrying the connection.', 1)[0],
  mut.judge_run(red, 'AssertionError: expected 1 to be 2', 1)[0],
  mut.judge_run(red, 'connect ECONNREFUSED', 1, 'connect ECONNREFUSED')[0],
  mut.judge_run(['Tests  3 passed (3)'], pg, 0)[0]]))`);
  assert.deepEqual(got, ['無效', '無效', '抓到', '抓到', '存活']);
});

test('錨點：要唯一；k 指第幾次', () => {
  const got = py(`
def t(k, src='a b a'):
    try: return mut.swap(src, {'f': 'x', 'o': 'a', 'n': 'Z', **({'k': k} if k is not None else {})})
    except ValueError: return 'err'
print(json.dumps([t(None), t(1), t(2), t(3), t(0), t(None, 'a b')]))`);
  assert.deepEqual(got, ['err', 'Z b a', 'a b Z', 'err', 'err', 'Z b']);
});

test('總表：依名稱合併，任一邊抓到就算抓到；全部沒抓到才是存活', () => {
  const got = py(`
r = lambda kind, **by: {'kind': kind, 'baseline': True, 'results': [{'name': n, 'result': v, 'why': ''} for n, v in by.items()]}
print(json.dumps([[n, v] for n, _, v in cimut.merge([r('contract', A='抓到', B='存活', C='無效'), r('api', A='存活', B='存活', C='存活'), r('web', D='存活')])]))`);
  assert.deepEqual(got, [
    ['A', '抓到'],
    ['B', '存活'],
    ['C', '無效'],
    ['D', '存活'],
  ]);
});

test('總表：基準紅或整個 job 沒結果，要寫明不算數；名稱不會弄壞表格或 @ 到人', () => {
  const got = py(`
info = {'pr': '1', 'sha': 'a' * 40, 'main': 'b' * 40, 'url': 'u', 'expected': ['contract', 'api']}
print(json.dumps(cimut.report(info, [{'kind': 'api', 'baseline': False, 'results': [{'name': 'x|y @foo\\n', 'result': '存活', 'why': ''}]}], '')))`);
  assert.match(got, /契約、api 的基準不綠或沒跑完/);
  assert.match(got, /不代替二讀/);
  assert.match(got, /\| x｜y ＠foo {1,2}\| 無效 \| \*\*無效\*\* \|/);
});

test('總表：那一類基準紅，整輪算無效；別類抓到的仍算數', () => {
  const got = py(`
r = lambda kind, ok, **by: {'kind': kind, 'baseline': ok, 'results': [{'name': n, 'result': v, 'why': ''} for n, v in by.items()]}
print(json.dumps([[n, v] for n, _, v in cimut.merge([r('contract', False, A='抓到', B='存活'), r('api', True, A='存活', B='抓到')])]))`);
  assert.deepEqual(got, [
    ['A', '無效'],
    ['B', '抓到'],
  ]);
});

test('總表：結果檔不可信——結果只認三種，名稱、原因、契約摘要都不能帶 @、圖片、連結', () => {
  const evil = '@someone ![i](http://e/x.png) <img src=x> www.e.com';
  const got = py(`
evil = ${JSON.stringify(evil)}
info = {'pr': '1', 'sha': 'a' * 40, 'main': 'b' * 40, 'url': 'u', 'expected': ['api']}
rows = [{'name': 'A', 'result': evil, 'why': ''}, {'name': evil, 'result': '存活', 'why': evil}]
print(json.dumps(cimut.report(info, [{'kind': 'api', 'baseline': True, 'results': rows}], cimut.safe(evil))))`);
  assert.match(got, /\| A \| 無效 \| \*\*無效\*\* \|/);
  assert.doesNotMatch(got, /@|!\[|<img|http:/);
});

test('清單：來回一樣；路徑跳出 repo、帶選項、同名不同內容都擋下', () => {
  const m = { name: 'A', f: 'apps/api/src/a.ts', o: '1', n: '2' };
  const plan = (over = {}, specs = ['src/a.spec.ts']) => ({
    api: { specs, muts: [{ ...m, ...over }] },
  });
  const cases = [
    plan(),
    plan({ f: 'apps/../../x' }),
    plan({ f: '.github/workflows/verify.yml' }),
    plan({ n: '1' }),
    plan({}, ['--config=x.spec.ts']),
    plan({}, ['../../x.spec.ts']),
    { ...plan(), web: { specs: ['apps/web/a.spec.ts'], muts: [{ ...m, n: '3' }] } },
    { nope: {} },
  ];
  const got = py(`
def t(p):
    try: return cimut.unpack(cimut.pack(p)) == p
    except ValueError: return False
print(json.dumps([t(p) for p in json.loads(${JSON.stringify(JSON.stringify(cases))})]))`);
  assert.deepEqual(got, [true, ...Array(cases.length - 1).fill(false)]);
});

test('workflow：輸入不寫進 run 的字串；跑 PR 程式的 job 唯讀；只有手動觸發', () => {
  const yml = readFileSync('.github/workflows/mutation.yml', 'utf8');
  for (const line of yml.split('\n').filter((l) => l.includes('inputs.'))) {
    assert.match(line, /^(run-name| {2}group| +(PR|SHA|PLAN|ref)): /, line);
  }
  const on = yml.slice(yml.indexOf('\non:'), yml.indexOf('\nrun-name:'));
  assert.doesNotMatch(on, /\n {2}(push|pull_request)/);
  const job = (name, next) =>
    yml.slice(yml.indexOf(`\n  ${name}:\n`), next ? yml.indexOf(`\n  ${next}:\n`) : undefined);
  const run = job('run', 'report');
  assert.doesNotMatch(run, /: write|secrets\.|github\.token|cache:/);
  assert.doesNotMatch(job('comment'), /checkout|contents:/);
  assert.equal(
    yml.match(/uses: actions\/checkout/g).length,
    yml.match(/persist-credentials: false/g).length,
  );
});
