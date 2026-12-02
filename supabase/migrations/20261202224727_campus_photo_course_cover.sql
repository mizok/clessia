-- #2695：分校照片與課程封面。
--
-- 欄位存 Storage 物件路徑（不是網址）：`<org_id>/campuses/<campus_id>/<uuid>.<ext>`、
-- `<org_id>/courses/<course_id>/<uuid>.<ext>`。網址由 API 用 SUPABASE_URL 組（web 不知道 bucket）。
-- NULL ＝ 沒圖，顯示面整塊不渲染。
--
-- bucket `media` 是 public：照片與封面給未登入的公開報名頁看，沒有個資（計畫席 12-02 裁）。
-- 型別與大小限制放在 bucket 本身 —— API 也擋，但這一層是 Storage 自己拒，不靠呼叫端記得。
-- c12：Storage 是自架 Supabase 的一部分，不是供應商專屬服務。

ALTER TABLE public.campuses ADD COLUMN photo_path text;
ALTER TABLE public.courses ADD COLUMN cover_path text;

COMMENT ON COLUMN public.campuses.photo_path IS
  '分校門口照的 Storage 路徑（bucket media，#2695）。NULL＝沒圖';
COMMENT ON COLUMN public.courses.cover_path IS
  '課程封面的 Storage 路徑（bucket media，#2695）。NULL＝沒圖';

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('media', 'media', true, 5242880, ARRAY['image/png', 'image/jpeg']);
