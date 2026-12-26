-- ============================================================
-- 班級提前結束的紀錄與報名原值（#3365／#3459，計畫席 12-26）
--
--   class_end_runs           每次「提前結束／停用」一列。batch_id 可以是 null：重開與舊資料的列（n1 #3469）
--                            也寫在這裡，不設會擋 null 的 unique
--   enrollment_end_snapshots 被收班截掉的報名，改之前的原值（一筆報名一列；同一班再提早一次只更新狀態，原本的結束日不蓋）。
--                            開帳（R26）、重開還原（#3469）、財務處理名單（#3404，settled_at）都讀它
--   meal_records.cancelled_batch_id  哪一批取消的餐（收班＝run 的 batch_id；停課／調課＝那次的 batch_id）。
--                            訂回或手動改訂清成 null；行政自己取消的維持 null。不設 FK：來源有兩種
--   classes.sessions_through 課已經排到哪一天＝產生課堂那段期間裡，固定課表有涵蓋到的最後一天（不是行政選的
--                            結束日）。那天以前沒有的課＝刻意不上（例如排除的假日）；只往後推
--   sessions.class_end_run_id  收班時補建、本來還沒排的課（直接是取消的）是哪次收班補的；復課就清掉
--
-- 新表＋可 null 新欄，舊程式碼不讀不寫，「套完才部署」安全。業務表照慣例開 RLS、不設 policy（fail-closed）。
-- ============================================================
create table public.class_end_runs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  class_id uuid not null references public.classes(id) on delete cascade,
  batch_id uuid,
  class_end_date_before date,
  end_date date not null,
  deactivated boolean not null default false,
  created_by text,
  created_at timestamptz not null default now(),
  -- 重開（#3469，n1）：重開那次寫回這兩欄；直接延長沒有收班批次的，補一列 batch_id 空、同時寫這兩欄
  reopened_at timestamptz,
  reopened_to date
);
create index class_end_runs_class_idx on public.class_end_runs (org_id, class_id, created_at);
create index class_end_runs_batch_idx on public.class_end_runs (batch_id) where batch_id is not null;
alter table public.class_end_runs enable row level security;

create table public.enrollment_end_snapshots (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  enrollment_id uuid not null unique references public.enrollments(id) on delete cascade,
  run_id uuid not null references public.class_end_runs(id) on delete cascade,
  status public.enrollment_status not null,
  effective_to date,
  status_changed_at date,
  status_reason text,
  last_day_until time,
  settled_at timestamptz,
  settled_by text,
  created_at timestamptz not null default now()
);
create index enrollment_end_snapshots_run_idx on public.enrollment_end_snapshots (run_id);
alter table public.enrollment_end_snapshots enable row level security;

alter table public.meal_records add column cancelled_batch_id uuid;

alter table public.classes add column sessions_through date;

alter table public.sessions
  add column class_end_run_id uuid references public.class_end_runs(id) on delete set null;
create index sessions_class_end_run_idx on public.sessions (class_end_run_id)
  where class_end_run_id is not null;

-- 復課的路有好幾條（單堂、批次、重開），在這裡清一次：復課後就是一般的課，之後再停要算停課
create function public.clear_session_class_end_run() returns trigger
  language plpgsql set search_path = '' as $$
begin
  new.class_end_run_id := null;
  return new;
end;
$$;
create trigger sessions_clear_class_end_run
  before update of status on public.sessions
  for each row when (old.status = 'cancelled' and new.status <> 'cancelled')
  execute function public.clear_session_class_end_run();
