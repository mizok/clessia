-- ============================================================
-- 停權起訖與「繳費前」（擁有者 R47，#3402）：這兩段時間裡的課不算缺席、不扣堂。
--
-- enrollment_pauses：一段一列，停權幾次就幾列。
--   suspended＝停權：started_at 起，恢復時寫 ended_at；一直沒恢復（含直接退班）就留空，那之後都算停著。
--   unpaid＝繳費前：started_at 留空（從報名開始就算），ended_at 是離開待繳費的時刻；一直沒繳就退班的留空。
--     還在待繳費的沒有這列，看報名狀態。待繳費離開的去向：轉正式、停權、退班都記；作廢（含移除報名）不記，整筆不算數。
-- 一堂課在不在裡面看**下課時刻**：started_at < 下課 <= ended_at，留空的那頭不設限。
--
-- 用觸發器而不是在各支路由補一句：改報名狀態的寫入分散在停權、恢復、退班、自動退班、收款與 0 元單轉正式，
-- 觸發器跟著那句 UPDATE 在同一筆交易，漏不掉下一個新增的寫入點。誰辦的在 audit_logs，這裡不重複記。
--
-- resolution：恢復時這一段選了什麼（#3455 的視窗寫），只當紀錄，不拿來算錢；退多少由財務填（#3245）。
--   空＝還沒決定（還停著，或恢復了還沒選）。resolution_note：選不退時的原因。
--
-- 時刻：status_changed_at 是今天就記現在；是更早的日子（補資料、展示資料）就記那天零點。
--
-- 純加表＋觸發器；api 讀新表 → 套完才部署。RLS 啟用、不加 policy（fail-closed 後盾）。產品未上線，不 backfill。
-- ============================================================
CREATE TYPE public.enrollment_pause_kind AS ENUM ('suspended', 'unpaid');

CREATE TYPE public.enrollment_pause_resolution AS ENUM ('refund', 'reduce', 'no_refund', 'no_reduce');

CREATE TABLE public.enrollment_pauses (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  enrollment_id uuid NOT NULL REFERENCES public.enrollments(id) ON DELETE CASCADE,
  kind          public.enrollment_pause_kind NOT NULL,
  started_at    timestamptz NULL,
  ended_at      timestamptz NULL,
  reason        text NULL,
  resolution    public.enrollment_pause_resolution NULL,
  resolution_note text NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT enrollment_pauses_bounds CHECK (kind = 'unpaid' OR started_at IS NOT NULL),
  CONSTRAINT enrollment_pauses_order CHECK (ended_at >= started_at),
  -- 恢復了的停權才有得決定
  CONSTRAINT enrollment_pauses_resolution CHECK (
    resolution IS NULL OR (kind = 'suspended' AND ended_at IS NOT NULL))
);

CREATE UNIQUE INDEX enrollment_pauses_one_open
  ON public.enrollment_pauses (enrollment_id) WHERE ended_at IS NULL;
CREATE INDEX enrollment_pauses_enrollment_idx ON public.enrollment_pauses (enrollment_id);

ALTER TABLE public.enrollment_pauses ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION public.record_enrollment_pause()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  -- 往前讓 5 分鐘：剛好跨過午夜的那一筆，不要被記成前一天零點
  v_at timestamptz := CASE
    WHEN NEW.status_changed_at < ((now() - interval '5 minutes') AT TIME ZONE 'Asia/Taipei')::date
    THEN NEW.status_changed_at::timestamp AT TIME ZONE 'Asia/Taipei'
    ELSE now() END;
  -- 還沒結束的那一段是哪一種；沒有是 NULL
  v_open public.enrollment_pause_kind := (
    SELECT kind FROM public.enrollment_pauses WHERE enrollment_id = NEW.id AND ended_at IS NULL);
BEGIN
  IF v_open IS NOT NULL AND (NEW.status = 'active' OR (NEW.status = 'suspended' AND v_open = 'unpaid')) THEN
    -- 不看是從哪個狀態回來的：停權中退班、沒繳就退班的那段還開著，復班要關；
    -- 沒繳就退班的那段改成停權也要關，下面另開一段停權
    UPDATE public.enrollment_pauses SET ended_at = GREATEST(started_at, v_at)
     WHERE enrollment_id = NEW.id AND ended_at IS NULL;
  END IF;
  -- 只排除作廢，不逐一列狀態：之後多一種狀態也不會漏記。
  -- 原本就有一段開著的（退班後又回到待繳費）：退班不再新增，不能因為記起訖讓退班失敗；
  -- 轉正式、停權那種有結束時刻，照樣記。開著的就是繳費前那段的，上面已經結束它，不重複
  IF TG_OP = 'UPDATE' AND OLD.status = 'pending_payment' AND NEW.status <> 'void'
     AND (v_open IS NULL OR (v_open = 'suspended' AND NEW.status <> 'withdrawal')) THEN
    INSERT INTO public.enrollment_pauses (org_id, enrollment_id, kind, ended_at)
    VALUES (NEW.org_id, NEW.id, 'unpaid', CASE WHEN NEW.status = 'withdrawal' THEN NULL ELSE v_at END);
  END IF;
  -- 停權中退班、又改回停權（收掉的班重開）：中間沒回來上過課，還是同一段，起點與原因不動
  IF NEW.status = 'suspended' AND v_open IS DISTINCT FROM 'suspended' THEN
    INSERT INTO public.enrollment_pauses (org_id, enrollment_id, kind, started_at, reason)
    VALUES (NEW.org_id, NEW.id, 'suspended', v_at, NEW.status_reason);
  END IF;
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION public.record_enrollment_pause() IS
  '報名改狀態時記停權起訖與繳費前那段（R47，#3402）';

CREATE TRIGGER enrollments_record_pause_insert
  AFTER INSERT ON public.enrollments
  FOR EACH ROW WHEN (NEW.status = 'suspended')
  EXECUTE FUNCTION public.record_enrollment_pause();
CREATE TRIGGER enrollments_record_pause_update
  AFTER UPDATE OF status ON public.enrollments
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.record_enrollment_pause();
