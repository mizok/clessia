-- 退班選「不上了」、但今天已經上過這班的課（#3277）：生效日是今天，今天剩下的那幾堂不算。
-- 「會上完再走」的生效日也是今天，只看 effective_to 分不出來，所以多記一個時刻：
-- effective_to 那天只算這個時刻**之前開始**的課；NULL＝那天整天都算。
alter table public.enrollments add column last_day_until time;
comment on column public.enrollments.last_day_until is
  'effective_to 那天只算這個時刻之前開始的課（#3277）；NULL＝整天都算';
alter table public.enrollments
  add constraint enrollments_last_day_until_needs_effective_to
  check (last_day_until is null or effective_to is not null);
