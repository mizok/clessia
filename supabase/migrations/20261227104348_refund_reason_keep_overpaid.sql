-- 待退清單（#3477 PR2，計畫席 12-27 定甲）：多繳（已繳 > 應繳）的帳單財務選「不退」並寫原因時記一筆 refund_actions，
-- amount＝當時多繳的金額、不是退出去的錢（不進已退、退費證明、營收／退費報表）；note＝原因（家長看不到）。
-- 多繳金額變了就回到清單；可在退費視窗撤回。
-- 不印退費證明、收據，不發通知（R25）。
ALTER TYPE public.refund_reason ADD VALUE IF NOT EXISTS 'keep_overpaid';
