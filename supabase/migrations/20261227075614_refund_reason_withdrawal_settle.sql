-- 退班時每張帳單怎麼處理（#3477 PR1，計畫席 12-27 定甲）：退班視窗每張填少收或全部照收，
-- 各記一筆 refund_actions（金額 0、note＝照收／少收原因，家長看不到）；少收的負明細與 session_waivers 帶這筆的 id。
-- 'withdrawn' 是「退班後退多繳的」，不借用。退班時記的這筆在退費視窗不能撤回。
ALTER TYPE public.refund_reason ADD VALUE IF NOT EXISTS 'withdrawal_settle';
