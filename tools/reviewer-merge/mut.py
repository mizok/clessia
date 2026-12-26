#!/usr/bin/env python3
"""突變工具：逐支 替換 → 跑測試 → 還原。本機與 CI（mutation.yml）用同一支。

  mut.py <worktree> <contract|api|web> <spec1,spec2,…> <muts.json> [結果.json]

- web 的 spec 相對 repo 根，api／contract 相對 apps/api
- muts.json：[{name,f,o,n,k?,s?} | {name,s?,and:[{f,o,n,k?},…]}]，f 相對 repo 根
  o 必須在檔裡只出現一次；出現多次時用 k 指第幾次（從 1 起算）。s＝只跑這幾支 spec。and＝幾處一起改
- 結果：抓到（有測試紅）／存活（全綠）／無效（編譯、收集失敗、逾時、連線斷掉，沒有真的測到）
- 契約給了 MUT_DB_CONTAINER（本機 supabase 的 db 容器名）時：每支突變前比對資料庫跟一開始是否一樣，不一樣就用開跑時的
  快照還原，並確認 REST 真的查得到；全部跑完再驗一次基準。**會清空那個庫的資料再灌回**，只給 CI 用
- 基準紅（開跑或收尾）→ 整輪都算無效。基準紅、錨點錯、有無效 → exit 1。有存活是 exit 0：可能是等價突變，由審核席判讀
"""
import json, os, re, signal, subprocess as sp, sys, time, urllib.request

LIMIT = {'contract': 600, 'api': 300, 'web': 900}  # 一次測試最多幾秒

# 每張表的內容摘要；序號與 migration 紀錄不比
DB_PRINT = r"""
select table_schema || '.' || table_name || ' ' || (xpath('//h/text()', query_to_xml(format(
  'select md5(coalesce(string_agg(t::text, chr(10) order by t::text), '''')) as h from %I.%I t',
  table_schema, table_name), false, true, '')))[1]::text
from information_schema.tables
where table_type = 'BASE TABLE' and table_schema in ('public', 'storage') order by 1"""


# 不重建資料庫：`supabase db reset` 會重啟 Postgres，PostgREST 手上的連線全斷、角色設定也沒重讀，
# 下一支突變就因為連線錯誤「被抓到」（#3451 驗收時 A6、P6 兩支假陽性）
RESTORE = r"""
begin;
set local session_replication_role = replica;
set local lock_timeout = '30s';
do $$ begin execute (
  select 'truncate ' || string_agg(format('%I.%I', table_schema, table_name), ', ') from information_schema.tables
  where table_type = 'BASE TABLE' and table_schema in ('public', 'storage')); end $$;
{dump}
commit;
"""

# 環境壞掉的錯誤，不是測試抓到突變
INFRA = re.compile(r'terminating connection|Database client error|ECONNREFUSED|ECONNRESET|Connection terminated|PGRST00[0-3]|'
                   r'the database system is (?:starting up|shutting down)|upstream server')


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


def judge_run(summary, out, code, base_out=''):
    """judge 之外再擋掉環境錯誤；基準（綠的那次）本來就會印的字樣不算"""
    r, why = judge(summary, code)
    hit = next((h for h in INFRA.findall(out) if h not in base_out), None) if r == '抓到' else None
    return ('無效', f'環境錯誤：{hit}') if hit else (r, why)


def in_db(cmd, text=None):
    p = sp.run(['docker', 'exec', '-i', os.environ['MUT_DB_CONTAINER'], *cmd], input=text, capture_output=True, text=True)
    if p.returncode:
        raise RuntimeError(p.stderr[-1500:])
    return p.stdout


def wait_rest(times=5, limit=60):
    """連續幾次都查得到才算好；用聚合查詢，連 PostgREST 的角色設定有沒有讀到一起驗"""
    key, ok, end = os.environ['SUPABASE_SERVICE_ROLE_KEY'], 0, time.time() + limit
    req = urllib.request.Request(os.environ['SUPABASE_URL'] + '/rest/v1/organizations?select=count()',
                                 headers={'apikey': key, 'Authorization': f'Bearer {key}'})
    while ok < times:
        if time.time() > end:
            raise RuntimeError(f'{limit} 秒內 REST 都查不到')
        try:
            urllib.request.urlopen(req, timeout=5).read()
            ok += 1
        except OSError:
            ok = 0
            time.sleep(1)


def db_print():
    return sp.run(['psql', os.environ['DATABASE_URL'], '-XAtqc', DB_PRINT], check=True, capture_output=True, text=True).stdout


def main(wt, kind, specs, mut_file, out_file=None):
    specs, muts = specs.split(','), json.load(open(mut_file))
    snap = kind == 'contract' and os.environ.get('MUT_DB_CONTAINER')
    if snap:
        fresh = db_print()
        dump = in_db(['pg_dump', '-U', 'supabase_admin', '-d', 'postgres', '--data-only', '--schema=public', '--schema=storage'])

    def restore_db():
        if not snap or db_print() == fresh:
            return
        in_db(['psql', '-U', 'supabase_admin', '-d', 'postgres', '-Xq', '-v', 'ON_ERROR_STOP=1'], RESTORE.replace('{dump}', dump))
        if db_print() != fresh:
            raise RuntimeError('還原之後跟開跑時不一樣')
        wait_rest()
        print('  資料庫已還原', flush=True)

    def baseline(label):
        nonlocal base_out
        summary, out, code = run_tests(wt, kind, specs)
        print(f'{label}：', ' | '.join(summary) or '沒有摘要', flush=True)
        if code != 0 or not summary:
            print(out[-3000:])
            return False
        base_out = out
        return True

    base_out, res, broken = '', [], ''
    if not baseline('基準'):
        broken = '基準不綠'
    for m in muts if not broken else []:
        undo, summary, out = [], [], ''
        try:
            restore_db()
            for x in parts(m):
                path = os.path.join(wt, x['f'])
                src = open(path).read()
                changed = swap(src, x)
                undo.append((path, src))
                open(path, 'w').write(changed)
            summary, out, code = run_tests(wt, kind, m.get('s') or specs)
            r, why = judge_run(summary, out, code, base_out)
        except ValueError as e:
            r, why = '無效', f'錨點錯：{e}'
        except (RuntimeError, sp.CalledProcessError) as e:
            broken = f'資料庫還原失敗：{e}'
            break
        finally:
            for path, src in reversed(undo):
                open(path, 'w').write(src)
        mark = f'**{r}**' if r != '抓到' else r
        print(f"{m['name']}：{mark}{why and f'（{why}）'}  " + ' | '.join(summary), flush=True)
        if r != '存活':
            print('---- 輸出尾 ----\n' + out[-4000:] + '\n----', flush=True)
        res.append({'name': m['name'], 'result': r, 'why': why})
    if snap and not broken:
        try:
            restore_db()
            if not baseline('收尾基準'):
                broken = '收尾基準不綠'
            restore_db()  # 後面的「全部契約」從乾淨的資料開始
        except (RuntimeError, sp.CalledProcessError) as e:
            broken = f'資料庫還原失敗：{e}'
    if broken:  # 環境中途壞掉，前面跑出來的也不可信
        print(broken)
        res = [{'name': m['name'], 'result': '無效', 'why': broken.split('：')[0]} for m in muts]
    print('\n== 總結 ==')
    for x in res:
        print(f"{x['result']}\t{x['name']}")
    if out_file:
        json.dump({'kind': kind, 'baseline': not broken, 'results': res}, open(out_file, 'w'), ensure_ascii=False)
    print(sp.run(['git', 'status', '--short'], cwd=wt, capture_output=True, text=True).stdout or 'git status 乾淨')
    if broken:
        sys.exit('整輪不算數')
    if any(x['result'] == '無效' for x in res):
        sys.exit('有無效的突變，請修清單')


if __name__ == '__main__':
    main(*sys.argv[1:])
