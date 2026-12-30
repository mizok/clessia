-- 班結束名單（R49，#3404）：財務對每張帳單的決定（少收或照收）各記一筆 refund_actions，amount 一律 0（不是退出去的錢）。
-- 不跟 withdrawal_settle 共用：帳單與 #3469 要分得出是退班還是班結束。
ALTER TYPE public.refund_reason ADD VALUE IF NOT EXISTS 'class_end_settle';
