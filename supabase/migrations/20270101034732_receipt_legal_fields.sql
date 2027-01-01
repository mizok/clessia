-- 收據要載明立案名稱與立案證號（《短期補習班設立及管理準則》第 23 條，#3506）。
-- 立案證書是一個名稱配一個班址，所以放分校、不放機構。都可空：沒填照樣能印，紙上名稱退回機構名稱、證號那行不出現。
-- 退費規定整間機構一份：每改一次留一版，最新一列就是現在的；補印收據印收款當時那版（討論席定案 issuecomment-8226912686）。
-- 只新增，舊程式不受影響；要在部署前套（新程式會讀這兩欄與這張表）。
ALTER TABLE public.campuses
  ADD COLUMN legal_name text,
  ADD COLUMN license_no text;

COMMENT ON COLUMN public.campuses.legal_name IS
  '立案名稱（立案證書上的全名），印在收據與退費證明的抬頭；NULL = 印 organizations.name（#3506）';
COMMENT ON COLUMN public.campuses.license_no IS
  '立案證號，自由文字（各縣市格式不同）；NULL = 沒填，紙上不印那一行（#3506）';

CREATE TABLE public.refund_terms_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  terms text,
  created_by text REFERENCES public.ba_user(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refund_terms_versions_org_idx
  ON public.refund_terms_versions (org_id, created_at DESC);
ALTER TABLE public.refund_terms_versions ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE public.refund_terms_versions IS
  '收據上的退費規定，只新增不修改。一列都沒有或 terms 是 NULL ＝ 印內建的準則文字（apps/api/src/lib/refund-terms.ts，#3506）';
