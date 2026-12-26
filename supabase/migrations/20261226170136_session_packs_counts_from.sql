-- 改過計費方式的人又排定改走時，還在用的那包不能把更早用別的方式上的課算成扣過堂（#3503）。
-- 起算日原本只記在 enrollments.billing_from，排定改走那一刻就被新方式的日期蓋掉。

ALTER TABLE public.session_packs
  ADD COLUMN counts_from date,
  ADD CONSTRAINT session_packs_counts_from CHECK (counts_from IS NULL OR closed_on IS NOT NULL);

COMMENT ON COLUMN public.session_packs.counts_from IS
  '收掉（closed_on）那一刻記下這包原本從哪天起扣堂；null＝從報名開始扣，或還沒收掉（看 enrollments.billing_from）。讀的時候走 lib/session-pack-sql.ts 的 packSince';
