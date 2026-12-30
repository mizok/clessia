#!/usr/bin/env node
/**
 * 席位換手（#3657）：同職務新席接舊席，一次只換一席。
 *
 *   seat-swap.mjs start  <舊席名>            計畫席叫：檢查 → 開新席 → 請它讀交接檔、報到
 *   seat-swap.mjs finish <舊席名> <sha256>   新席叫：核對交接檔與報到 → 關舊席自己的分頁
 *
 * start 要跑好幾分鐘（裝兩次套件、等新席起來）：用背景跑，或把逾時拉到 10 分鐘。
 * 停在哪一步都可以再叫一次同樣的 start：沿用已經建好的 worktree 與分頁，不另算一次。
 * 只有 worktree 建到一半就壞的那一份不沿用（訊息會寫出路徑），要人看過再清。
 *
 * 只收這兩種寫法，沒有別的參數：新席的職務、模型、角色標記都從舊席抄。
 * 自成一檔、不 import repo 裡的東西 —— 可以單獨裝到 repo 外面。
 * 席位不得修改這支檔案，也不得自己改權限設定；設定由擁有者本人貼。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKSPACE = 'w2';
const CTX_MIN = 70;
const WEEKLY_MAX = 90;
const DAILY_MAX = 6;
const START_TRIES = 5;
/** 外部指令最多等幾秒：斷網掛住的話會一直佔著「進行中」，後面每一席都換不了 */
const TIMEOUT = { git: 120, herdr: 60, npm: 600 };

/** 職務 → 交接檔位置、換手時向誰報到。鍵是 pane 上的角色標記；沒有標記的是生產席 */
const ROLES = {
  plan: { label: '計畫', handoff: planCharter, reportTo: 'talk' },
  review: { label: '審核', handoff: teamCharter, reportTo: 'plan' },
  talk: { label: '討論', handoff: teamCharter, reportTo: 'plan' },
  critic: { label: '反方', handoff: teamCharter, reportTo: 'plan' },
  labor: { label: '生產', handoff: teamCharter, reportTo: 'plan' },
};

const newest = (paths) =>
  paths.filter((p) => existsSync(p)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
/** 多半寫在主 checkout；要走 PR 的會寫在自己的 worktree。兩邊都有就取較新的 */
function teamCharter(io, seat) {
  return newest([io.root, seat.cwd].map((dir) => join(dir, 'herdr-team', `${seat.name}.md`)));
}
/** 計畫席的交接檔在它自己的 worktree，檔名每次不同：取最新的一份 */
function planCharter(io, seat) {
  const dir = join(seat.cwd, 'tmp', 'onboard');
  const files = existsSync(dir)
    ? readdirSync(dir).filter((f) => /^charter-plan-.+\.md$/.test(f))
    : [];
  return newest(files.map((f) => join(dir, f)));
}

class Refused extends Error {}
const refuse = (why) => {
  throw new Refused(why);
};
const need = (ok, why) => ok || refuse(why);

const taipei = (ms) =>
  new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Taipei',
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(ms); // 2026-12-30 16:05
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

/** 狀態列「Ctx Used: 71.0%」「Weekly: 18.0%」；讀不到是 null。取最後一次出現的，上面可能是對話裡提到的字 */
export function readUsage(text) {
  const last = (re) => {
    const all = [...text.matchAll(re)];
    return all.length ? Number(all.at(-1)[1]) : null;
  };
  return { ctx: last(/Ctx\s+Used:\s*([\d.]+)%/g), weekly: last(/Weekly:\s*([\d.]+)%/g) };
}

/** 換下一席的名字：時間戳換成現在，其他照抄 */
export function nextName(old, ms) {
  const [day, time] = taipei(ms).split(' ');
  const stamp = `${day.replaceAll('-', '')}-${time.replace(':', '')}`;
  need(/\d{8}-\d{4}/.test(old), `席名 ${old} 沒有時間戳，不知道新席要叫什麼`);
  return old.replace(/\d{8}-\d{4}/, stamp);
}

const files = (io) => ({
  log: join(io.state, 'log.jsonl'),
  active: join(io.state, 'active.json'),
});
/** 開分頁之前就停下的那一次：每席一個檔，不擋別席 */
const parkedFile = (io, name) => join(io.state, `parked-${name}.json`);
const readJson = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null);

const readLog = (io) =>
  existsSync(files(io).log)
    ? readFileSync(files(io).log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
const append = (io, row) =>
  appendFileSync(files(io).log, `${JSON.stringify({ at: taipei(io.now()), ...row })}\n`);

/** 舊席現在的樣子；不在 w2、分頁裡還有別人都拒絕 */
function inspect(io, name) {
  need(/^labor-[A-Za-z0-9-]+$/.test(name ?? ''), '席名不對');
  const { agent } = io.herdr('agent', 'get', name);
  need(agent.name === name && agent.agent === 'claude', `找不到席位 ${name}`);
  const { tab } = io.herdr('tab', 'get', agent.tab_id);
  need(
    agent.workspace_id === WORKSPACE && tab.workspace_id === WORKSPACE,
    `${name} 不在 ${WORKSPACE}`,
  );
  need(tab.pane_count === 1, `${name} 的分頁裡還有別的窗格`);
  return {
    name,
    pane: agent.pane_id,
    tab: agent.tab_id,
    cwd: agent.cwd,
    status: agent.agent_status,
  };
}

function panes(io) {
  return io.herdr('pane', 'list').panes.filter((p) => p.workspace_id === WORKSPACE);
}
function roleOf(pane) {
  const keys = Object.keys(pane?.tokens ?? {}).filter((k) => ROLES[k]);
  need(keys.length <= 1, '舊席掛了兩種角色標記，不知道是哪個職務');
  return keys[0] ?? 'labor';
}
/** 舊席開席時指定的模型；沒指定就跟它一樣不指定 */
function modelOf(io, pane) {
  const list = io.herdr('pane', 'process-info', '--pane', pane).process_info.foreground_processes;
  const claude = list.find((p) => basename(p.argv?.[0] ?? '') === 'claude');
  need(claude, '讀不到舊席用的模型');
  const at = claude.argv.findIndex((arg) => arg === '--model' || arg.startsWith('--model='));
  if (at < 0) return [];
  const model = claude.argv[at].split('=')[1] ?? claude.argv[at + 1];
  need(/^[\w.[\]-]+$/.test(model ?? ''), '舊席的模型名稱不對');
  return ['--model', model];
}

function brief(io, a) {
  return [
    `/rename ${a.name}`,
    `你是 Clessia ${ROLES[a.role].label}席 ${a.name}，接替 ${a.old.name}，職務不變。worktree 是 ${a.cwd}，分支同名、基於最新 main，套件已裝。只用繁體中文。`,
    `1. 先把交接檔整份讀完：${a.handoff}。現況以它為準，再讀 AGENTS.md。`,
    `2. 向 ${a.reportTo} 報到：herdr agent prompt ${a.reportTo} "報到：${a.name}，接 ${a.old.name}"，後面接你從交接檔讀到的手上工作。`,
    `3. 有不清楚的直接問 ${a.old.name}，問完再做下一步。`,
    `4. 算交接檔的雜湊（shasum -a 256），然後跑：${io.self} finish ${a.old.name} <雜湊>。它會關掉舊席的分頁。被拒絕就把原因告訴 ${a.reportTo}，不要用別的方法關。`,
    '5. 接著做交接檔列的下一件。',
  ].join('\n');
}

/** 某一席收到過的訊息（讀它的對話紀錄）。不看畫面：席位畫面只留幾十行，報到很快就捲掉 */
function received(io, seat) {
  const id = io.herdr('agent', 'get', seat).agent.agent_session?.value;
  need(/^[\w-]+$/.test(id ?? ''), `讀不到 ${seat} 的對話紀錄`);
  const file = readdirSync(io.projects)
    .map((dir) => join(io.projects, dir, `${id}.jsonl`))
    .find((path) => existsSync(path));
  need(file, `讀不到 ${seat} 的對話紀錄`);
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.includes('報到：'))
    .flatMap((line) => {
      const row = JSON.parse(line);
      if (row.type === 'queue-operation') return [row.content];
      if (row.type !== 'user') return [];
      const content = row.message?.content; // 工具結果也是 user 列，不算收到的訊息
      return typeof content === 'string'
        ? [content]
        : (content ?? []).filter((part) => part.type === 'text').map((part) => part.text);
    })
    .filter((text) => typeof text === 'string');
}

/** 上次替新席開的分頁裡的那個窗格；連開到一半逾時、沒記到代號的也用席名找回來 */
function openedPane(io, a) {
  const all = panes(io);
  const known = all.find((p) => p.pane_id === a.pane);
  if (known) return known;
  const { tabs } = io.herdr('tab', 'list', '--workspace', WORKSPACE);
  const tab = tabs.find((t) => t.label === a.name);
  return tab && all.find((p) => p.tab_id === tab.tab_id);
}

/** 放掉「進行中」，但記住建了什麼，同一席再叫一次時沿用 */
function park(io, a) {
  writeFileSync(parkedFile(io, a.old.name), JSON.stringify(a));
  rmSync(files(io).active, { force: true });
}

/** 這一席上次沒做完的那一次；沒有就是 null。別席的分頁已經開了、或還在跑就拒絕 */
function leftover(io, name) {
  const a = readJson(files(io).active);
  if (a) {
    need(!a.sent && !io.alive(a.pid), '還有一次換手沒完成');
    if (openedPane(io, a)) {
      need(a.old.name === name, `還有一次換手沒完成：先再叫一次 start ${a.old.name}`);
      return a;
    }
    park(io, a); // 分頁沒開成，或已經被人關掉
  }
  return readJson(parkedFile(io, name));
}

/** 分頁開好之後的事：啟動 claude → 確認新席在 → 搬標記 → 送報到內容。可以從頭再跑一次 */
function launch(io, a) {
  const save = (more) =>
    writeFileSync(files(io).active, JSON.stringify({ ...a, pid: io.pid, ...more }));
  const up = () => panes(io).some((p) => p.pane_id === a.pane && p.agent === 'claude');
  const herdr = io.herdrText;
  save();
  rmSync(parkedFile(io, a.old.name), { force: true });
  let step = '啟動 claude';
  try {
    for (let tries = 1; !up(); tries += 1) {
      io.sleep(30);
      if (up()) break;
      herdr('pane', 'send-keys', a.pane, 'Enter');
      io.sleep(10);
      if (up()) break;
      try {
        herdr('agent', 'start', a.name, '--kind', 'claude', '--pane', a.pane, '--', ...a.model);
        break;
      } catch (error) {
        if (!error.message.includes('agent_pane_busy')) throw error;
        if (tries === START_TRIES) throw new Error(`試了 ${tries} 次都是 agent_pane_busy`);
      }
    }
    io.sleep(15);
    step = '確認新席';
    if (!up()) throw new Error('新席沒有起來');
    herdr('agent', 'rename', a.pane, a.name);
    if (a.role !== 'labor') {
      step = '搬角色標記';
      const mark = ['--source', 'user:seat-role'];
      const token = `${a.role}=${ROLES[a.role].label}`;
      herdr('pane', 'report-metadata', a.pane, ...mark, '--token', token);
      herdr('pane', 'report-metadata', a.old.pane, ...mark, '--clear-token', a.role);
    }
    step = '送報到內容';
    herdr('agent', 'prompt', a.name, brief(io, a));
    save({ sent: true });
  } catch (error) {
    throw new Error(
      `停在「${step}」：${error.message}。分頁 ${a.name}（${a.pane}）已開，舊席 ${a.old.name} 沒關；再叫一次同樣的 start 會從這裡接著做，接完之前不能換別席。`,
    );
  }
  return `已開 ${a.name} 接 ${a.old.name}，等它核對交接檔。`;
}

function start(io, name) {
  const left = leftover(io, name);
  const opened = left && openedPane(io, left);
  if (opened) return launch(io, { ...left, pane: opened.pane_id, tab: opened.tab_id });

  const old = inspect(io, name);
  const all = panes(io);
  const role = roleOf(all.find((p) => p.pane_id === old.pane));
  need(old.cwd.startsWith(join(io.root, '.worktrees') + '/'), '舊席不在專案的 worktree 裡');

  const read = (pane) => readUsage(io.herdrText('pane', 'read', pane, '--source', 'visible'));
  const usage = read(old.pane);
  need(usage.ctx !== null && usage.weekly !== null, '讀不到 Ctx 或週用量，不換');
  // 閒置的席位狀態列不會更新：週用量是全部席位共用的，取各席讀到的最大值
  const others = all.filter((p) => p.agent === 'claude').map((p) => read(p.pane_id).weekly ?? 0);
  usage.weekly = Math.max(usage.weekly, ...others);
  if (usage.weekly > WEEKLY_MAX) {
    const why = `週用量 ${usage.weekly}%，超過 ${WEEKLY_MAX}%，沒有換 ${name}`;
    io.herdrText('notification', 'show', '席位沒有自動換手', '--body', why, '--sound', 'request');
    refuse(why);
  }
  need(usage.ctx >= CTX_MIN, `Ctx ${usage.ctx}%，還沒到 ${CTX_MIN}%`);

  const handoff = ROLES[role].handoff(io, old);
  need(handoff, '還沒有交接檔');
  const today = taipei(io.now()).slice(0, 10);
  need(taipei(statSync(handoff).mtimeMs).startsWith(today), `交接檔不是今天寫的：${handoff}`);

  const receivers = all.filter((p) => p.tokens?.[ROLES[role].reportTo] && p.pane_id !== old.pane);
  need(receivers.length === 1, `找不到唯一的${ROLES[ROLES[role].reportTo].label}席可以報到`);
  const reportTo = io.herdr('agent', 'get', receivers[0].pane_id).agent.name;
  need(reportTo, '要報到的那一席沒有名字');
  const model = modelOf(io, old.pane);
  const reuse = Boolean(left?.made && existsSync(left.cwd));
  const fresh = reuse ? left.name : nextName(name, io.now());
  const cwd = join(io.root, '.worktrees', fresh);
  need(reuse || (fresh !== name && !existsSync(cwd)), `${fresh} 已經存在`);

  // 一次一換：wx＝已經有檔就失敗，兩邊同時叫也只有一個過
  mkdirSync(io.state, { recursive: true });
  const a = { old, role, name: fresh, cwd, handoff, reportTo, model, pid: io.pid };
  Object.assign(a, { made: reuse, ready: reuse && left.ready });
  const save = (more) => writeFileSync(files(io).active, JSON.stringify(Object.assign(a, more)));
  try {
    writeFileSync(files(io).active, JSON.stringify(a), { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    refuse('還有一次換手沒完成');
  }
  if (!left) {
    const used = readLog(io).filter((r) => r.step === 'start' && r.at.startsWith(today)).length;
    if (used >= DAILY_MAX) {
      rmSync(files(io).active);
      refuse(`今天已經換了 ${used} 次，上限 ${DAILY_MAX} 次`);
    }
    append(io, { step: 'start', old: name, name: fresh, ...usage }); // 先記再做：失敗也算一次
  }

  let made;
  try {
    if (!a.made) {
      io.sh('git', ['fetch', '-q', 'origin', 'main'], io.root);
      io.sh('git', ['worktree', 'add', '--no-track', '-b', fresh, cwd, 'origin/main'], io.root);
      save({ made: true });
    }
    if (!a.ready) {
      cpSync(join(old.cwd, 'apps/api/.dev.vars'), join(cwd, 'apps/api/.dev.vars'));
      if (role === 'plan')
        cpSync(join(old.cwd, 'tmp/onboard'), join(cwd, 'tmp/onboard'), { recursive: true });
      io.sh('npm', ['ci', '--silent'], cwd);
      io.sh('npm', ['ci', '--silent'], join(cwd, 'apps/api'));
      save({ ready: true });
    }
    const where = ['--workspace', WORKSPACE, '--cwd', cwd];
    made = io.herdr('tab', 'create', ...where, '--label', fresh, '--no-focus').root_pane;
  } catch (error) {
    park(io, a);
    const kept = a.made
      ? `留下 worktree ${cwd}（分支 ${fresh}），再叫一次同樣的 start 會沿用它`
      : `worktree 沒建好，可能留下 ${cwd} 與分支 ${fresh}，請人看過再清；再叫一次會另建一份`;
    throw new Error(
      `分頁還沒開好就停了：${error.message}。${kept}，不另算一次。舊席 ${name} 沒關。`,
    );
  }
  // 從這裡起分頁已經開了：中途失敗就留著「進行中」，不會再開第二個
  return launch(io, { ...a, pane: made.pane_id, tab: made.tab_id });
}

function finish(io, name, sha) {
  need(existsSync(files(io).active), '沒有進行中的換手');
  const a = JSON.parse(readFileSync(files(io).active, 'utf8'));
  need(a.old.name === name, `進行中的換手是 ${a.old.name}，不是 ${name}`);
  need(a.tab && a.tab !== a.old.tab, '新席的分頁還沒開好');
  need(sha === sha256(a.handoff), '交接檔的雜湊不符：可能沒讀，或讀完之後又改過');

  const { agent } = io.herdr('agent', 'get', a.name);
  need(agent.name === a.name && agent.tab_id === a.tab, '新席不在');
  const inbox = received(io, a.reportTo);
  need(
    inbox.some((text) => text.includes(`報到：${a.name}`)),
    `${a.reportTo} 還沒收到新席的報到`,
  );

  // 上次關到一半逾時、其實已經關掉的：舊席的窗格與分頁都不在了，直接收尾
  // 要看全部 workspace：被移到別處的不算關掉
  const anywhere = io.herdr('pane', 'list').panes;
  if (anywhere.some((p) => p.pane_id === a.old.pane || p.tab_id === a.old.tab)) {
    const old = inspect(io, name);
    need(old.tab === a.old.tab && old.pane === a.old.pane, '舊席的分頁跟開始換手時不同');
    need(old.status !== 'working', '舊席還在做事');
    need(/^w2:t\w+$/.test(old.tab), '舊席的分頁代號不對');
    need(
      io.herdr('tab', 'list', '--workspace', WORKSPACE).tabs.length > 1,
      `那是 ${WORKSPACE} 最後一個分頁`,
    );
    io.herdrText('tab', 'close', old.tab);
  }
  append(io, { step: 'finish', old: name, name: a.name });
  rmSync(files(io).active);
  const line = `換手完成：${a.name} 接 ${name}，舊席分頁已關${a.role === 'labor' ? '' : `，「${ROLES[a.role].label}」標記已掛`}。`;
  try {
    io.herdrText('agent', 'prompt', a.role === 'plan' ? a.name : a.reportTo, line);
  } catch {
    return `${line}（這行沒送到 ${a.role === 'plan' ? a.name : a.reportTo}，請自己轉告）`;
  }
  return line;
}

export function run(argv, io) {
  const [step, ...rest] = argv;
  try {
    if (step === 'start' && rest.length === 1) return { code: 0, text: start(io, rest[0]) };
    if (step === 'finish' && rest.length === 2) return { code: 0, text: finish(io, ...rest) };
    refuse('用法：start <舊席名>，或 finish <舊席名> <交接檔 sha256>');
  } catch (error) {
    const known = error instanceof Refused;
    return { code: known ? 2 : 1, text: `${known ? '不換' : '中途失敗'}：${error.message}` };
  }
}

/** 跑外部指令；超過時間就強制停掉、當失敗（有的指令不理一般的停止訊號） */
export function sh(cmd, args, cwd, seconds = TIMEOUT[cmd]) {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 1 << 26,
      timeout: seconds * 1000,
      killSignal: 'SIGKILL',
    });
  } catch (error) {
    if (error.code !== 'ETIMEDOUT') throw error;
    throw new Error(`${cmd} ${args[0]} 超過 ${seconds} 秒沒有回應，已停掉`);
  }
}

function realIo() {
  const { homedir } = userInfo(); // 不看 $HOME
  const root = join(homedir, 'Desktop/Workspace/clessia');
  const herdrText = (...args) => sh('herdr', args, root);
  return {
    root,
    state: join(homedir, '.cache/clessia-seat-swap'),
    projects: join(homedir, '.claude/projects'),
    self: fileURLToPath(import.meta.url),
    now: () => Date.now(),
    pid: process.pid,
    alive: (pid) => {
      try {
        process.kill(pid, 0); // 只問在不在，不送訊號
        return true;
      } catch (error) {
        return error.code !== 'ESRCH';
      }
    },
    sleep: (s) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s * 1000),
    sh,
    herdrText,
    herdr: (...args) => JSON.parse(herdrText(...args)).result,
  };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, text } = run(process.argv.slice(2), realIo());
  console.log(text);
  process.exitCode = code;
}
