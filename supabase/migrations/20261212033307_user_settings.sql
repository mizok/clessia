-- 個人設定（頭像選單 →「個人設定」頁）：一人一列，內容是 jsonb。
-- 形狀由 API 的 zod 決定（routes/me-settings.ts）：慣用手、預設分校、預設孩子……之後加欄位不必改 schema。
-- 只**引用** ba_user(id)，不寫它（c2）。
-- 純加表：沒有任何既有程式碼讀它，「套完才部署」與「部署完才套」都安全。
CREATE TABLE public.user_settings (
  user_id    text PRIMARY KEY REFERENCES public.ba_user(id) ON DELETE CASCADE,
  settings   jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(settings) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- fail-closed 後盾（AGENTS.md）：API 用 service role，沒有任何 policy
ALTER TABLE public.user_settings ENABLE ROW LEVEL SECURITY;
