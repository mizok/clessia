-- ============================================================
-- 課務異動的家長通知：記下實際通知到幾位、失敗留狀態（#2759）
--
-- notify-schedule 發完家長通知後寫回這兩欄（以班為單位：該列課堂所屬班、這次異動的家長數）。
-- notified_count null＝還沒寫回（背景還在跑，或這個功能之前的舊列）；notify_error 非 null＝
-- 最後一次發送失敗，畫面寫「通知沒發出去」＋〔重發〕。重發成功會把 notify_error 清回 null。
-- 已讀數不存在這裡，讀取時從 notifications 依去重鍵聚合（家長讀了會變）。
--
-- 純加欄位（可 null），不依賴資料，「套完才部署」或「部署完才套」都安全。既有資料不補（未上線）。
-- ============================================================
ALTER TABLE public.schedule_changes
  ADD COLUMN IF NOT EXISTS notified_count int,
  ADD COLUMN IF NOT EXISTS notify_error text;

COMMENT ON COLUMN public.schedule_changes.notified_count IS
  '這次異動通知到的家長數（該列課堂所屬班）；null＝尚未寫回（#2759）';
COMMENT ON COLUMN public.schedule_changes.notify_error IS
  '最後一次發家長通知的錯誤；null＝沒有失敗（#2759）';

-- 已讀數依去重鍵聚合（`schedule_change:parent:<事件>:<班>`）：UNIQUE(user_id, dedupe_key) 的索引
-- 以 user_id 開頭，只用 dedupe_key 查用不到它
CREATE INDEX IF NOT EXISTS notifications_org_dedupe_key_idx
  ON public.notifications (org_id, dedupe_key);
