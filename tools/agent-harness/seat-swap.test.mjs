import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

import { nextName, readUsage, run, sh } from './seat-swap.mjs';

/** 全部用假的 herdr 與暫存資料夾：這支測試不會開席、不會碰真的分頁 */
const NOW = Date.parse('2026-12-30T16:30:00+08:00');
const OLD = 'labor-20261224-1240-n2';
const NEW = 'labor-20261230-1630-n2';
const PLAN = 'labor-plan-20261227-0106';
const TALK = 'labor-20261224-1238-talk';
const dirs = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true })));

function world({ ctx = '71.0', weekly = '18.0', status = 'done' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'seat-swap-'));
  dirs.push(root);
  const seats = new Map();
  const calls = [];
  const add = (name, n, tokens) => {
    const cwd = join(root, '.worktrees', name);
    mkdirSync(join(cwd, 'apps/api'), { recursive: true });
    mkdirSync(join(cwd, 'tmp/onboard'), { recursive: true });
    writeFileSync(join(cwd, 'apps/api/.dev.vars'), 'x');
    seats.set(name, {
      name,
      agent: 'claude',
      agent_status: status,
      cwd,
      pane_id: `w2:p${n}`,
      tab_id: `w2:t${n}`,
      workspace_id: 'w2',
      tokens,
      agent_session: { value: `s${n}` },
      screen: `Ctx\u00a0Used: ${ctx}%\nWeekly: ${weekly}%`,
    });
  };
  add(OLD, 1);
  add(PLAN, 2, { plan: '計畫' });
  add(TALK, 3, { talk: '討論' });
  mkdirSync(join(root, 'projects'));
  const w = {
    root,
    seats,
    calls,
    now: NOW,
    paneCount: 1,
    failOn: null,
    startErrors: [], // agent start 依序丟的錯；丟完才成功
    alive: false,
    argv: ['claude', '--model', 'opus'],
  };
  const find = (key) =>
    [...seats.values()].find((s) => [s.name, s.pane_id, s.tab_id].includes(key));
  const reply = (args) => {
    const [a, b, key] = args;
    if (`${a} ${b}` === 'agent get') {
      const seat = find(key);
      if (!seat) throw new Error('agent_not_found');
      return { agent: seat };
    }
    if (`${a} ${b}` === 'tab get') return { tab: { ...find(key), pane_count: w.paneCount } };
    if (`${a} ${b}` === 'tab list') return { tabs: [...seats.values()] };
    if (`${a} ${b}` === 'pane list') return { panes: [...seats.values()] };
    if (`${a} ${b}` === 'pane process-info')
      return {
        process_info: { foreground_processes: [{ argv: ['node', 'x'] }, { argv: w.argv }] },
      };
    if (`${a} ${b}` === 'tab create') {
      if (w.tabFails === 'before') throw new Error('herdr tab 超過 60 秒沒有回應，已停掉');
      const name = args[args.indexOf('--label') + 1];
      add(name, 9);
      Object.assign(seats.get(name), { label: name, agent: undefined }); // 只有 shell，claude 還沒起來
      if (w.tabFails === 'after') throw new Error('herdr tab 超過 60 秒沒有回應，已停掉');
      return { root_pane: find(name) };
    }
    throw new Error(`沒料到的 herdr ${args.join(' ')}`);
  };
  w.io = {
    root,
    state: join(root, 'state'),
    projects: join(root, 'projects'),
    self: '/opt/seat-swap.mjs',
    now: () => w.now,
    pid: 42,
    alive: () => w.alive,
    sleep: () => {},
    sh: (cmd, args) => {
      calls.push([cmd, ...args]);
      if (w.failOn === cmd) throw new Error(`${cmd} 壞了`);
      if (args[0] === 'worktree') mkdirSync(join(args[5], 'apps/api'), { recursive: true });
    },
    herdr: (...args) => {
      calls.push(['herdr', ...args]);
      return reply(args);
    },
    herdrText: (...args) => {
      calls.push(['herdr', ...args]);
      if (`${args[0]} ${args[1]}` === 'pane read') return find(args[2]).screen;
      if (`${args[0]} ${args[1]}` === 'agent start') {
        if (w.startErrors.length) throw new Error(w.startErrors.shift());
        if (!w.silent) find(args[2]).agent = 'claude';
      }
      if (`${args[0]} ${args[1]}` === 'agent prompt') find(args[2]).screen += `\n${args[3]}`;
      if (`${args[0]} ${args[1]}` === 'tab close') seats.delete(find(args[2]).name);
      return '';
    },
  };
  w.herdr = (verb) => calls.filter((c) => c[0] === 'herdr' && `${c[1]} ${c[2]}` === verb);
  w.charter = (name = OLD) => {
    const path =
      name === PLAN
        ? join(seats.get(PLAN).cwd, 'tmp/onboard/charter-plan-0106.md')
        : join(root, 'herdr-team', `${name}.md`);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, `# ${name}`);
    utimesSync(path, w.now / 1000, w.now / 1000);
    return path;
  };
  w.sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

  /** 對話紀錄裡多一列；預設是收到的報到訊息 */
  w.report = (to = PLAN, who = NEW, row = (content) => ({ type: 'queue-operation', content })) => {
    const dir = join(root, 'projects', to);
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      join(dir, `${seats.get(to).agent_session.value}.jsonl`),
      `${JSON.stringify(row(`報到：${who}，接 ${OLD}`))}\n`,
    );
  };
  w.log = () =>
    readFileSync(join(w.io.state, 'log.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
  return w;
}
const refused = (result, why) => {
  assert.equal(result.code, 2, result.text);
  assert.match(result.text, why);
};
/** 走完一次 start，回交接檔的 sha */
const started = (w) => {
  const sha = w.sha(w.charter());
  const result = run(['start', OLD], w.io);
  assert.equal(result.code, 0, result.text);
  return sha;
};

test('一換一：開一席、職務與模型照抄，核對後只關舊席那個分頁', () => {
  const w = world();
  const sha = started(w);
  assert.equal(w.herdr('tab create').length, 1);
  assert.deepEqual(w.herdr('agent start')[0].slice(-3), ['--', '--model', 'opus']);
  assert.equal(w.herdr('tab close').length, 0, '還沒核對就不能關');
  w.report();
  const result = run(['finish', OLD, sha], w.io);
  assert.equal(result.code, 0, result.text);
  assert.deepEqual(w.herdr('tab close'), [['herdr', 'tab', 'close', 'w2:t1']]);
  assert.deepEqual([...w.seats.keys()].sort(), [TALK, NEW, PLAN].sort());
  assert.match(
    w.seats.get(PLAN).screen,
    /換手完成：labor-20261230-1630-n2 接 labor-20261224-1240-n2/,
  );
  assert.equal(existsSync(join(w.io.state, 'active.json')), false);
});

test('一換一：前一次還沒完成，不能再開第二個', () => {
  const w = world();
  started(w);
  w.charter(TALK);
  refused(run(['start', OLD], w.io), /還有一次換手沒完成|已經存在/);
  refused(run(['start', TALK], w.io), /還有一次換手沒完成/);
  assert.equal(w.herdr('tab create').length, 1);
});

test('不收多的參數：不能指定模型、數量或別的步驟', () => {
  const w = world();
  w.charter();
  for (const argv of [
    [],
    ['start'],
    ['start', OLD, 'opus'],
    ['start', OLD, TALK],
    ['open', OLD],
    ['finish', OLD],
  ])
    refused(run(argv, w.io), /用法/);
  assert.equal(w.calls.length, 0);
});

test('一天最多 6 次：第 7 次拒絕，隔天重算；拒絕後不卡住', () => {
  const w = world();
  w.charter();
  mkdirSync(w.io.state);
  const row = JSON.stringify({ at: '2026-12-30 09:00', step: 'start' });
  writeFileSync(join(w.io.state, 'log.jsonl'), `${row}\n`.repeat(6));
  refused(run(['start', OLD], w.io), /已經換了 6 次/);
  assert.equal(w.herdr('tab create').length, 0);
  w.now += 86_400_000;
  w.charter();
  assert.equal(run(['start', OLD], w.io).code, 0);
});

const starts = (w) => w.log().filter((r) => r.step === 'start').length;
const worktrees = (w) => w.calls.filter((c) => c[0] === 'git' && c[1] === 'worktree');

test('npm 裝不起來：說清楚留了什麼；再叫一次沿用同一份，不另算一次', () => {
  const w = world();
  w.charter();
  w.failOn = 'npm';
  const failed = run(['start', OLD], w.io);
  assert.equal(failed.code, 1);
  assert.ok(failed.text.includes(join(w.root, '.worktrees', NEW)), failed.text);
  assert.match(failed.text, /會沿用它，不另算一次/);
  assert.equal(w.herdr('tab create').length, 0);
  assert.equal(existsSync(join(w.io.state, 'active.json')), false);

  w.failOn = null;
  w.now += 600_000;
  assert.equal(run(['start', OLD], w.io).code, 0);
  assert.equal(worktrees(w).length, 1);
  assert.equal(w.herdr('agent start')[0][3], NEW);
  assert.equal(starts(w), 1);
  assert.deepEqual(readdirSync(w.io.state).sort(), ['active.json', 'log.jsonl']);
});

test('worktree 沒建好：寫出路徑請人看，再叫一次另建一份，也不另算一次', () => {
  const w = world();
  w.charter();
  w.failOn = 'git';
  const failed = run(['start', OLD], w.io);
  assert.ok(failed.text.includes(join(w.root, '.worktrees', NEW)), failed.text);
  assert.match(failed.text, /請人看過再清.*另建一份/);
  mkdirSync(join(w.root, '.worktrees', NEW), { recursive: true }); // 建到一半的殘留，不能當成好的用
  w.failOn = null;
  w.now += 60_000;
  assert.equal(run(['start', OLD], w.io).code, 0);
  assert.equal(w.herdr('agent start')[0][3], 'labor-20261230-1631-n2');
  assert.equal(starts(w), 1);
});

test('這一席停在開分頁之前，不擋別席；別席換完還是接得回來', () => {
  const w = world();
  w.charter();
  w.failOn = 'npm';
  run(['start', OLD], w.io);
  w.failOn = null;
  const sha = w.sha(w.charter(TALK));
  assert.equal(run(['start', TALK], w.io).code, 0);
  refused(run(['start', OLD], w.io), /還有一次換手沒完成/);
  const talk = 'labor-20261230-1630-talk';
  w.report(PLAN, talk);
  assert.equal(run(['finish', TALK, sha], w.io).code, 0);
  assert.equal(run(['start', OLD], w.io).code, 0);
  assert.equal(worktrees(w).length, 2);
  assert.equal(starts(w), 2);
});

test('開分頁逾時：其實開好了就接回那個分頁，沒開成才再開一次；套件不重裝', () => {
  for (const [tabFails, opened] of [
    ['after', 1],
    ['before', 2],
  ]) {
    const w = world();
    w.charter();
    w.tabFails = tabFails;
    assert.equal(run(['start', OLD], w.io).code, 1);
    w.tabFails = null;
    assert.equal(run(['start', OLD], w.io).code, 0);
    assert.equal(w.herdr('tab create').length, opened);
    assert.equal(w.calls.filter((c) => c[0] === 'npm').length, 2);
    assert.equal(starts(w), 1);
  }
});

test('外部指令掛住：時間到就停掉、當失敗；不理停止訊號的也停得掉', () => {
  const began = Date.now();
  // 忽略 SIGTERM，還留一個子行程佔著輸出；8 秒後自己結束，逾時壞掉時測試是紅、不是掛住
  const hang =
    "process.on('SIGTERM',()=>{});require('child_process').spawn('sleep',['5'],{stdio:'inherit'});setTimeout(()=>{},8e3)";
  assert.throws(() => sh(process.execPath, ['-e', hang], '.', 1), /超過 1 秒沒有回應，已停掉/);
  assert.ok(Date.now() - began < 4000);
  assert.throws(() => sh(process.execPath, ['-e', 'process.exit(3)'], '.', 5), /Command failed/);
});

test('每一支外部指令都有時間上限', () => {
  const source = readFileSync(new URL('./seat-swap.mjs', import.meta.url), 'utf8');
  assert.equal(source.match(/execFileSync\(/g).length, 1);
  const used = new Set([...source.matchAll(/\bsh\('(\w+)'/g)].map((m) => m[1]));
  const limits = source.match(/const TIMEOUT = \{(.*)\}/)[1];
  assert.deepEqual([...used].sort(), ['git', 'herdr', 'npm']);
  for (const cmd of used) assert.match(limits, new RegExp(`${cmd}: \\d+`));
});

test('模型寫成 --model=opus 也認得', () => {
  const w = world();
  w.charter();
  w.argv = ['claude', '--model=opus'];
  assert.equal(run(['start', OLD], w.io).code, 0);
  assert.deepEqual(w.herdr('agent start')[0].slice(-3), ['--', '--model', 'opus']);
});

test('關分頁逾時但其實關了：再叫一次 finish 收得了尾，不關別的', () => {
  const w = world();
  const sha = started(w);
  w.report();
  const text = w.io.herdrText;
  w.io.herdrText = (...args) => {
    const out = text(...args);
    if (args[1] === 'close') throw new Error('herdr tab 超過 60 秒沒有回應，已停掉');
    return out;
  };
  assert.equal(run(['finish', OLD, sha], w.io).code, 1);
  assert.equal(run(['finish', OLD, sha], w.io).code, 0);
  assert.equal(w.herdr('tab close').length, 1);
  assert.equal(existsSync(join(w.io.state, 'active.json')), false);
});

test('不關 w2：最後一個分頁、舊席換了分頁、分頁裡有別人，都不關', () => {
  const cases = [
    [(w) => [PLAN, TALK, NEW].forEach((n) => (w.seats.get(n).hidden = true)), /最後一個分頁/],
    [(w) => (w.seats.get(OLD).tab_id = 'w2:t7'), /跟開始換手時不同/],
    [(w) => (w.paneCount = 2), /還有別的窗格/],
    [(w) => (w.seats.get(OLD).workspace_id = 'w3'), /不在 w2/],
  ];
  for (const [change, why] of cases) {
    const w = world();
    const sha = started(w);
    w.report();
    change(w);
    const herdr = w.io.herdr;
    w.io.herdr = (...args) => {
      const r = herdr(...args);
      return r.tabs ? { tabs: r.tabs.filter((t) => !t.hidden) } : r;
    };
    refused(run(['finish', OLD, sha], w.io), why);
    assert.equal(w.herdr('tab close').length, 0);
  }
});

test('程式裡沒有關 workspace、關 pane、停 server 的指令', () => {
  const source = readFileSync(new URL('./seat-swap.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /'workspace',\s*'|'pane',\s*'close'|'server'/);
  assert.equal(source.match(/'tab', 'close'/g).length, 1);
});

test('用量：不到 70%、超過 90%、讀不到都不換；超過 90% 通知擁有者', () => {
  for (const [usage, why] of [
    [{ ctx: '69.9' }, /還沒到 70%/],
    [{ weekly: '90.1' }, /超過 90%/],
    [{ ctx: '?' }, /讀不到/],
    [{ weekly: '?' }, /讀不到/],
  ]) {
    const w = world(usage);
    w.charter();
    refused(run(['start', OLD], w.io), why);
    assert.equal(w.herdr('tab create').length, 0);
    assert.equal(w.herdr('notification show').length, usage.weekly === '90.1' ? 1 : 0);
  }
  const w = world({ ctx: '70.0', weekly: '90.0' });
  w.charter();
  assert.equal(run(['start', OLD], w.io).code, 0);
});

test('舊席的週用量過時：照別席讀到的最大值算', () => {
  const w = world({ weekly: '16.0' });
  w.charter();
  w.seats.get(TALK).screen = 'Ctx Used: 10%\nWeekly: 95.0%';
  refused(run(['start', OLD], w.io), /週用量 95%/);
});

test('用量取畫面最下面那一次，不被對話裡提到的數字騙', () => {
  assert.deepEqual(readUsage('他說 Ctx Used: 95.0%\n Ctx Used: 40.5%\n Weekly: 18.0%'), {
    ctx: 40.5,
    weekly: 18,
  });
});

test('沒有交接檔、或不是今天寫的，不換', () => {
  const w = world();
  refused(run(['start', OLD], w.io), /還沒有交接檔/);
  const path = w.charter();
  utimesSync(path, w.now / 1000 - 86_400, w.now / 1000 - 86_400);
  refused(run(['start', OLD], w.io), /不是今天寫的/);
});

test('關舊席前：雜湊不符、沒報到、舊席還在做事、換錯人都不關', () => {
  const w = world();
  const sha = started(w);
  refused(run(['finish', OLD, sha], w.io), /讀不到 .* 的對話紀錄/);
  w.report(PLAN, 'labor-20261230-1631-n2');
  // 收件席自己的工具輸出、自己說的話提到，不算收到報到
  w.report(PLAN, NEW, (content) => ({
    type: 'user',
    message: { content: [{ type: 'tool_result', content }] },
  }));
  w.report(PLAN, NEW, (content) => ({ type: 'assistant', message: { content } }));
  refused(run(['finish', OLD, sha], w.io), /還沒收到新席的報到/);
  w.report();
  refused(run(['finish', OLD, 'f'.repeat(64)], w.io), /雜湊不符/);
  refused(run(['finish', TALK, sha], w.io), /進行中的換手是/);
  w.seats.get(OLD).agent_status = 'working';
  refused(run(['finish', OLD, sha], w.io), /還在做事/);
  assert.equal(w.herdr('tab close').length, 0);
});

const BUSY = 'Command failed: herdr agent start\n{"error":{"code":"agent_pane_busy"}}';
const FRESH_PLAN = 'labor-plan-20261230-1630';
/** 新席還沒起來時，標記要還在舊席、報到內容不能送 */
const untouched = (w) => {
  assert.equal(w.herdr('pane report-metadata').length, 0);
  assert.equal(w.herdr('agent prompt').length, 0);
};

test('啟動 claude 遇到 agent_pane_busy：前兩次忙、第三次成功，後面照做', () => {
  const w = world();
  w.charter(PLAN);
  w.startErrors = [BUSY, BUSY];
  assert.equal(run(['start', PLAN], w.io).code, 0);
  assert.equal(w.herdr('agent start').length, 3);
  assert.equal(w.herdr('pane send-keys').length, 3);
  assert.equal(w.herdr('pane report-metadata').length, 2);
  assert.equal(w.herdr('agent prompt').length, 1);
});

test('一直忙：試 5 次就停、說清楚停在哪；再叫一次從那裡接著做，不另開分頁、不另算一次', () => {
  const w = world();
  w.charter(PLAN);
  w.startErrors = Array(5).fill(BUSY);
  const stuck = run(['start', PLAN], w.io);
  assert.equal(stuck.code, 1);
  assert.match(stuck.text, /停在「啟動 claude」：試了 5 次.*沒關.*再叫一次/);
  assert.equal(w.herdr('agent start').length, 5);
  untouched(w);

  w.charter();
  refused(run(['start', OLD], w.io), /還有一次換手沒完成/); // 別席不能插進來
  w.alive = true;
  refused(run(['start', PLAN], w.io), /還有一次換手沒完成/); // 前一次還在跑
  w.alive = false;
  w.now += 600_000; // 續跑用原本的席名，不是現在的時間
  assert.equal(run(['start', PLAN], w.io).code, 0);
  assert.deepEqual(w.herdr('agent start').at(-1).slice(-2), ['--model', 'opus']);
  assert.equal(w.herdr('agent prompt')[0][3], FRESH_PLAN);
  assert.equal(w.herdr('tab create').length, 1);
  assert.equal(w.log().filter((r) => r.step === 'start').length, 1);
  refused(run(['start', PLAN], w.io), /還有一次換手沒完成/); // 已經送出報到內容，等 finish
});

test('別的錯誤不重試；start 說成功但新席不在，也不搬標記', () => {
  for (const [change, why] of [
    [(w) => (w.startErrors = ['別的錯']), /停在「啟動 claude」：別的錯/],
    [(w) => (w.silent = true), /停在「確認新席」/],
  ]) {
    const w = world();
    w.charter(PLAN);
    change(w);
    const result = run(['start', PLAN], w.io);
    assert.equal(result.code, 1);
    assert.match(result.text, why);
    assert.equal(w.herdr('agent start').length, 1);
    untouched(w);
  }
});

test('續跑時新席其實已經起來：不再啟動一次，直接往下做', () => {
  const w = world();
  w.charter();
  w.startErrors = ['timeout'];
  assert.equal(run(['start', OLD], w.io).code, 1);
  w.seats.get(NEW).agent = 'claude';
  assert.equal(run(['start', OLD], w.io).code, 0);
  assert.equal(w.herdr('agent start').length, 1);
});

test('整支程式在開分頁前被砍掉：下一次照樣沿用或重來，不卡住', () => {
  const w = world();
  w.charter();
  mkdirSync(w.io.state);
  writeFileSync(
    join(w.io.state, 'active.json'),
    JSON.stringify({ old: { name: TALK }, name: 'labor-20261230-1620-talk', pid: 1 }),
  );
  assert.equal(run(['start', OLD], w.io).code, 0); // 別席的殘留也不擋
  assert.equal(w.herdr('tab create').length, 1);
});

test('交接檔在主 checkout 或舊席自己的 worktree 都找得到，兩邊都有取較新的', () => {
  const w = world();
  w.charter();
  const own = join(w.seats.get(OLD).cwd, 'herdr-team', `${OLD}.md`);
  mkdirSync(join(own, '..'));
  writeFileSync(own, '# 較新');
  utimesSync(own, w.now / 1000 + 60, w.now / 1000 + 60);
  assert.equal(run(['start', OLD], w.io).code, 0);
  assert.ok(w.herdr('agent prompt')[0][4].includes(own));

  const only = world();
  rmSync(only.charter());
  const mine = join(only.seats.get(OLD).cwd, 'herdr-team', `${OLD}.md`);
  mkdirSync(join(mine, '..'));
  writeFileSync(mine, '# 只有這份');
  utimesSync(mine, only.now / 1000, only.now / 1000);
  assert.equal(run(['start', OLD], only.io).code, 0);
});

test('換計畫席：交接檔在它自己的 worktree、向討論席報到、標記移到新席、回報給新計畫席', () => {
  const w = world();
  const sha = w.sha(w.charter(PLAN));
  assert.equal(run(['start', PLAN], w.io).code, 0);
  const fresh = 'labor-plan-20261230-1630';
  const marks = w.herdr('pane report-metadata').map((c) => [c[3], ...c.slice(-2)]);
  assert.deepEqual(marks, [
    ['w2:p9', '--token', 'plan=計畫'],
    ['w2:p2', '--clear-token', 'plan'],
  ]);
  assert.ok(existsSync(join(w.root, '.worktrees', fresh, 'tmp/onboard/charter-plan-0106.md')));
  w.report(TALK, fresh);
  assert.equal(run(['finish', PLAN, sha], w.io).code, 0);
  assert.match(w.seats.get(fresh).screen, /換手完成.*「計畫」標記已掛/);
});

test('新席名只換時間戳；沒有時間戳就拒絕', () => {
  assert.equal(nextName(OLD, NOW), NEW);
  assert.equal(nextName('labor-reviewer2-20261225-0921', NOW), 'labor-reviewer2-20261230-1630');
  assert.throws(() => nextName('labor-1', NOW), /沒有時間戳/);
});
