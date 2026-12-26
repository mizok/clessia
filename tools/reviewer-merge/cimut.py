#!/usr/bin/env python3
"""把突變＋契約丟到 CI 跑（.github/workflows/mutation.yml），等結果、印總表。

  tools/reviewer-merge/cimut.py <PR> <40 碼 SHA> [CON=a,b] [API=a,b] [WEB=a,b] [MA=x.json] [MC=y.json] [MW=z.json]

- 清單格式見 mut.py。CON 沒給 MC 就用 MA：同一支突變兩邊都跑，任一邊抓到就算抓到
- 什麼清單都不給：只在「併最新 main」之後跑全部契約
- 送出前先在本機試併 main、逐支檢查錨點，寫錯的不浪費一輪

unpack、report 兩個子指令給 workflow 用。
"""
sys_note = None
import base64, gzip, json, os, re, subprocess as sp, sys, time, uuid

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mut import locate, parts, swap

REPO = 'mizok/clessia'
KINDS = {'contract': '契約', 'api': 'api', 'web': 'web'}
SPEC = re.compile(r'[\w][\w./@-]*\.(spec|contract)\.ts')


def check(plan):
    """清單來自參數，路徑只准是 repo 裡的檔；同名的突變會在總表合併，內容必須一樣"""
    seen = {}
    if not isinstance(plan, dict) or set(plan) - set(KINDS):
        raise ValueError(f'只接受 {"、".join(KINDS)}')
    for kind, p in plan.items():
        if not p['specs'] or not p['muts']:
            raise ValueError(f'{kind}：spec 與清單要一起給')
        names = [m['name'] for m in p['muts']]
        if len(names) != len(set(names)):
            raise ValueError(f'{kind}：有同名的突變')
        for s in p['specs'] + [s for m in p['muts'] for s in m.get('s') or []]:
            if not SPEC.fullmatch(s) or '..' in s:
                raise ValueError(f'spec 路徑不對：{s}')
        for m in p['muts']:
            if seen.setdefault(m['name'], m) != m:
                raise ValueError(f"「{m['name']}」在兩份清單裡內容不同，請改名")
            for x in parts(m):
                if not re.fullmatch(r'(apps|packages|supabase)/[\w./@-]+', x['f']) or '..' in x['f']:
                    raise ValueError(f"只能改 apps、packages、supabase 底下的檔：{x['f']}")
                if not x['o'] or x['o'] == x['n']:
                    raise ValueError(f"「{m['name']}」沒有改到東西")
    return plan


def pack(plan):
    return base64.b64encode(gzip.compress(json.dumps(plan, ensure_ascii=False).encode(), mtime=0)).decode()


def unpack(text):
    return check(json.loads(gzip.decompress(base64.b64decode(text, validate=True)))) if text else {}


def merge(results):
    """[{kind,baseline,results}] → [(突變名, {kind: 結果}, 結論)]：任一邊抓到就算抓到"""
    rows = {}
    for r in results:
        for x in r['results']:
            # 結果檔出自跑 PR 程式的 job，不能信：只認三種結果
            x = {**x, 'result': x['result'] if x['result'] in ('抓到', '存活', '無效') and r['baseline'] is True else '無效'}
            rows.setdefault(x['name'], {})[r['kind']] = x
    out = []
    for name, by in rows.items():
        got = {x['result'] for x in by.values()}
        out.append((name, by, '抓到' if '抓到' in got else '無效' if '無效' in got else '存活'))
    return out


def safe(s):
    """放進留言的文字：不破壞表格、不 @ 到人、不帶圖片或連結"""
    s = re.sub(r'\s+', ' ', str(s)).replace('://', '：//')
    return s.translate(str.maketrans('|@<`[]', "｜＠＜'［］"))[:120]


def report(info, results, full):
    kinds = [k for k in KINDS if any(r['kind'] == k for r in results)]
    rows = merge(results)
    bad = [KINDS[k] for k in info['expected'] if k not in kinds] + [KINDS[r['kind']] for r in results if r['baseline'] is not True]
    n = lambda v: sum(1 for *_, x in rows if x == v)
    lines = [f"### CI 突變＋契約：#{info['pr']}", '',
             f"- head `{info['sha']}`，併了 main `{info['main'][:9]}`",
             f"- 併 main 後的全部契約：{full or '沒有結果'}"]
    if rows:
        lines.append(f"- 突變 {len(rows)} 支：抓到 {n('抓到')}、存活 {n('存活')}、無效 {n('無效')}")
    if bad:
        lines.append(f"- ⚠️ **{'、'.join(dict.fromkeys(bad))} 的基準不綠或沒跑完，那一類整輪算無效**")
    lines += [f"- [明細]({info['url']})", '', '這則是機器貼的，不代替二讀；存活的要審核席判讀是不是等價突變。', '']
    if rows:
        lines += ['| 突變 | ' + ' | '.join(KINDS[k] for k in kinds) + ' | 結論 |', '| --- ' * (len(kinds) + 2) + '|']
        for name, by, verdict in sorted(rows, key=lambda r: ['存活', '無效', '抓到'].index(r[2])):
            cells = [by[k]['result'] + (f"（{safe(by[k]['why'])}）" if by[k]['why'] else '') if k in by else '—' for k in kinds]
            lines.append(f"| {safe(name)} | {' | '.join(cells)} | {verdict if verdict == '抓到' else f'**{verdict}**'} |")
    return '\n'.join(lines)[:60000] + '\n'


def sh(*cmd):
    return sp.run(cmd, check=True, capture_output=True, text=True).stdout.strip()


def send(argv):
    if len(argv) < 2 or not argv[0].isdigit() or not re.fullmatch(r'[0-9a-f]{40}', argv[1]):
        sys.exit(__doc__)
    pr, sha, opt = argv[0], argv[1], dict(a.split('=', 1) for a in argv[2:])
    if set(opt) - {'CON', 'API', 'WEB', 'MA', 'MC', 'MW'}:
        sys.exit(__doc__)
    plan = {}
    for kind, spec, muts in [('contract', 'CON', opt.get('MC') or opt.get('MA')), ('api', 'API', opt.get('MA')), ('web', 'WEB', opt.get('MW'))]:
        if opt.get(spec):
            if not muts:
                sys.exit(f'{spec} 給了 spec，沒給清單')
            plan[kind] = {'specs': opt[spec].split(','), 'muts': json.load(open(muts))}
    check(plan)
    sh('git', 'fetch', '-q', 'origin', 'main', f'refs/pull/{pr}/head')
    t = sp.run(['git', 'merge-tree', '--write-tree', sha, 'origin/main'], capture_output=True, text=True)
    if t.returncode:
        sys.exit('跟最新 main 有衝突，請作者先併 main')
    tree, bad = t.stdout.split()[0], []
    show = lambda path: sp.run(['git', 'show', f'{tree}:{path}'], check=True, capture_output=True, text=True).stdout
    for kind, p in plan.items():
        for s in p['specs']:
            path = s if kind == 'web' else f'apps/api/{s}'
            if sp.run(['git', 'cat-file', '-e', f'{tree}:{path}'], capture_output=True).returncode:
                bad.append(f'沒有這支 spec：{path}')
        for m in p['muts']:
            files = {}
            for x in parts(m):
                try:
                    files[x['f']] = swap(files.get(x['f']) or show(x['f']), x)
                except (ValueError, sp.CalledProcessError) as e:
                    bad.append(f"「{m['name']}」{e if isinstance(e, ValueError) else '沒有這個檔：' + x['f']}")
    if bad:
        sys.exit('清單要修：\n' + '\n'.join(dict.fromkeys(bad)))
    tag = uuid.uuid4().hex[:8]
    ref = os.environ.get('CIMUT_REF', 'main')
    sh('gh', 'workflow', 'run', 'mutation.yml', '-R', REPO, '--ref', ref, '-f', f'pr={pr}', '-f', f'sha={sha}', '-f', f'tag={tag}', '-f', f'plan={pack(plan)}')
    for _ in range(24):
        time.sleep(5)
        runs = json.loads(sh('gh', 'run', 'list', '-R', REPO, '--workflow', 'mutation.yml', '-L', '20', '--json', 'databaseId,displayTitle,url'))
        hit = next((r for r in runs if r['displayTitle'].endswith(tag)), None)
        if hit:
            break
    else:
        sys.exit('送出了，但兩分鐘內找不到那次 run，請到 Actions 頁看')
    print(hit['url'], flush=True)
    code = sp.run(['gh', 'run', 'watch', str(hit['databaseId']), '-R', REPO, '--exit-status', '--interval', '30'], stdout=sp.DEVNULL).returncode
    d = f"/tmp/cimut-{tag}" if not os.path.isdir('tmp') else f'tmp/cimut-{tag}'
    sp.run(['gh', 'run', 'download', str(hit['databaseId']), '-R', REPO, '-n', 'report', '-D', d])
    if os.path.exists(f'{d}/report.md'):
        print(open(f'{d}/report.md').read())
    sys.exit(code)


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else ''
    if cmd == 'unpack':  # PLAN 環境變數 → 每類一份 <kind>.json＋<kind>.specs，stdout 印有哪幾類
        plan = unpack(os.environ.get('PLAN', ''))
        for kind, p in plan.items():
            json.dump(p['muts'], open(f'{sys.argv[2]}/{kind}.json', 'w'), ensure_ascii=False)
            open(f'{sys.argv[2]}/{kind}.specs', 'w').write(','.join(p['specs']))
        print(json.dumps(list(plan)))
    elif cmd == 'report':  # report <放結果的目錄>
        d = sys.argv[2]
        results = [{**json.load(open(f'{d}/{k}.result.json')), 'kind': k} for k in KINDS if os.path.exists(f'{d}/{k}.result.json')]
        full = open(f'{d}/full.txt').read().strip() if os.path.exists(f'{d}/full.txt') else ''
        e = os.environ
        print(report({'pr': e['PR'], 'sha': e['SHA'], 'main': e['MAIN_SHA'], 'url': e['RUN_URL'], 'expected': json.loads(e['EXPECTED'])}, results, safe(full)), end='')
    else:
        send(sys.argv[1:])


if __name__ == '__main__':
    main()
