-- 擁有者 2026-12-27（#3519，改 R25 的退費那一條）：退費要通知家長；條件依 #3519 討論席定案（12-27）
--   refund_recorded 退到錢 → 家長：有一筆退費，請點開看金額（通知不寫金額）；只有少收、沒退到錢不發
--   refund_revoked  帳單又要繳 → 家長（不寫金額）：
--     撤回：欠得更多，而且（這筆退過錢，或撤回前沒欠）才發——退過錢寫「退費已撤回」、沒退過錢寫「帳單有更正」
--     補收：補收前沒欠、補收後變欠才發「帳單有更正」
-- 作廢、現場繳費照舊不發。家長可在設定頁關（PUSH_MATRIX）。
ALTER TYPE public.notification_kind ADD VALUE IF NOT EXISTS 'refund_recorded';
ALTER TYPE public.notification_kind ADD VALUE IF NOT EXISTS 'refund_revoked';
