-- 擁有者 2026-12-27（#3519，改 R25 的退費那一條）：退費要通知家長
--   refund_recorded 退到錢 → 家長：有一筆退費，請點開看金額（通知不寫金額）
--   refund_revoked  撤回後這張帳單還要繳的變多 → 家長：退費已撤回，還有錢要繳
-- 只有少收（沒退到錢）、撤回後欠款沒變多不發；作廢、現場繳費照舊不發。家長可在設定頁關（PUSH_MATRIX）。
ALTER TYPE public.notification_kind ADD VALUE IF NOT EXISTS 'refund_recorded';
ALTER TYPE public.notification_kind ADD VALUE IF NOT EXISTS 'refund_revoked';
