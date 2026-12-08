-- 擁有者 12-08：課程封面整套拆掉（上傳端點、管理端上傳欄、公開／家長目錄都不再用）。
-- 分校照片（campuses.photo_path）與 bucket `media` 照舊。
-- 未上線（launch-status launched=false）：欄位裡的路徑是 demo 資料，不做搬移；
-- Storage 裡已傳的 `<org>/courses/...` 物件留著當孤兒檔，不影響任何畫面。
ALTER TABLE public.courses DROP COLUMN cover_path;
