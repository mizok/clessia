#!/usr/bin/env python3
"""突變工具：逐支 替換 → 跑測試 → 還原。本機與 CI（mutation.yml）用同一支。

  mut.py <worktree> <contract|api|web> <spec1,spec2,…> <muts.json> [結果.json]

- web 的 spec 相對 repo 根，api／contract 相對 apps/api
- muts.json：[{name,f,o,n,k?,s?} | {name,s?,and:[{f,o,n,k?},…]}]，f 相對 repo 根
  o 必須在檔裡只出現一次；出現多次時用 k 指第幾次（從 1 起算）。s＝只跑這幾支 spec。and＝幾處一起改
- 結果：抓到（有測試紅）／存活（全綠）／無效（編譯、收集失敗或逾時，沒有真的測到）
- 契約給了 MUT_RESET_DB 時：每支突變前比對資料庫跟一開始是否一樣，不一樣就跑它重建；全部跑完再驗一次基準
- 基準紅、錨點錯、有無效 → exit 1。有存活是 exit 0：可能是等價突變，由審核席判讀
"""
import json, os, re, shlex, signal, subprocess as sp, sys

LIMIT = {'contract': 600, 'api': 300, 'web': 900}  # 一次測試最多幾秒

# 每張表的內容摘要；序號與 migration 紀錄不比
DB_PRINT = r"""
select table_schema || '.' || table_name || ' ' || (xpath('//h/text()', query_to_xml(format(
  'select md5(coalesce(string_agg(t::text, chr(10) order by t::text), '''')) as h from %I.%I t',
  table_schema, table_name), false, true, '')))[1]::text
from information_schema.tables
where table_type = 'BASE TABLE' and table_schema in ('public', 'storage') order by 1"""


def parts(m):
    return m.get('and', [m])


def locate(src, x):
    """錨點在 src 的位置；找不到或不唯一就拋 ValueError"""
    n, k = src.count(x['o']), x.get('k')
    if (k is None and n != 1) or (k is not None and not 1 <= k <= n):
        raise ValueError(f"{x['f']}：錨點出現 {n} 次")
    i = -1
    for _ in range(k or 1):
        i = src.index(x['o'], i + 1)
    return i


def swap(src, x):
    i = locate(src, x)
    return src[:i] + x['n'] + src[i + len(x['o']):]


def run_tests(wt, kind, specs):
    """回傳 (摘要行, 輸出, 結束碼)；逾時的結束碼是 None"""
    if kind == 'web':
        cmd, cwd = ['npx', 'nx', 'test', 'web', '--skip-nx-cache', *[f'--include={s}' for s in specs]], wt
    else:
        conf = ['--config', 'vitest.contract.config.mts'] if kind == 'contract' else []
        cmd, cwd = ['npx', 'vitest', 'run', *conf, *specs], os.path.join(wt, 'apps/api')
    p = sp.Popen(cmd, cwd=cwd, stdout=sp.PIPE, stderr=sp.STDOUT, text=True, start_new_session=True,
                 env={**os.environ, 'NX_DAEMON': 'false', 'CI': '1'})
    try:
        out, code = p.communicate(timeout=LIMIT[kind])[0], p.returncode
    except sp.TimeoutExpired:
        os.killpg(p.pid, signal.SIGKILL)  # 連 vitest 的 worker 一起收
        out, code = p.communicate()[0], None
    out = re.sub(r'\x1b\[[0-9;]*m', '', out)
    return [l.strip() for l in out.split('\n') if re.match(r'\s*(Test Files|Tests|Errors)\s+\d', l)], out, code


def judge(summary, code):
    if code is None:
        return '無效', '逾時'
    if any(re.match(r'Tests\s.*\d+ failed', l) for l in summary):
        return '抓到', ''
    if code == 0 and summary:
        return '存活', ''
    # 測試全過但有沒接住的錯誤，CI 一樣是紅的（#3030）
    if any(re.match(r'Errors\s', l) for l in summary) and any(re.match(r'Tests\s.*passed', l) for l in summary) \
            and not any(re.match(r'Test Files\s.*failed', l) for l in summary):
        return '抓到', '沒接住的錯誤'
    return '無效', '編譯或收集失敗，沒有測試真的跑到'


def db_print():
    return sp.run(['psql', os.environ['DATABASE_URL'], '-XAtqc', DB_PRINT], check=True, capture_output=True, text=True).stdout


def main(wt, kind, specs, mut_file, out_file=None):
    specs, muts = specs.split(','), json.load(open(mut_file))
    reset = shlex.split(os.environ.get('MUT_RESET_DB', '')) if kind == 'contract' else []
    fresh = db_print() if reset else None

    def restore_db():
        nonlocal fresh
        if not reset or db_print() == fresh:
            return
        print('  資料庫跟一開始不一樣，重建', flush=True)
        sp.run(reset, cwd=wt, check=True, stdout=sp.DEVNULL)
        fresh = db_print()  # 種子資料有時間與隨機 id，重建後以新的這份為準

    def baseline(label):
        summary, out, code = run_tests(wt, kind, specs)
        print(f'{label}：', ' | '.join(summary) or '沒有摘要', flush=True)
        if code != 0 or not summary:
            print(out[-3000:])
            return False
        return True

    res, ok = [], baseline('基準')
    for m in muts if ok else []:
        undo, summary, out = [], [], ''
        restore_db()
        try:
            for x in parts(m):
                path = os.path.join(wt, x['f'])
                src = open(path).read()
                changed = swap(src, x)
                undo.append((path, src))
                open(path, 'w').write(changed)
            summary, out, code = run_tests(wt, kind, m.get('s') or specs)
            r, why = judge(summary, code)
        except ValueError as e:
            r, why = '無效', f'錨點錯：{e}'
        finally:
            for path, src in reversed(undo):
                open(path, 'w').write(src)
        mark = f'**{r}**' if r != '抓到' else r
        print(f"{m['name']}：{mark}{why and f'（{why}）'}  " + ' | '.join(summary), flush=True)
        if r != '存活':
            print('---- 輸出尾 ----\n' + out[-4000:] + '\n----', flush=True)
        res.append({'name': m['name'], 'result': r, 'why': why})
    if ok:
        restore_db()
        if reset:
            ok = baseline('收尾基準')  # 中途環境壞掉的話，前面的「抓到」都不可信
    print('\n== 總結 ==')
    for x in res:
        print(f"{x['result']}\t{x['name']}")
    if out_file:
        json.dump({'kind': kind, 'baseline': ok, 'results': res}, open(out_file, 'w'), ensure_ascii=False)
    print(sp.run(['git', 'status', '--short'], cwd=wt, capture_output=True, text=True).stdout or 'git status 乾淨')
    if not ok:
        sys.exit('基準不綠，整批不算數')
    if any(x['result'] == '無效' for x in res):
        sys.exit('有無效的突變，請修清單')


if __name__ == '__main__':
    main(*sys.argv[1:])
