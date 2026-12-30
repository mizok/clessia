-- 轉班（#3299）
--
-- 1. 新報名指回舊報名：列表寫「已轉到／由…轉入」、待退清單不寫「已退班」都靠它。
--    轉班不換退費原因（照寫 withdrawal_settle，撤回、補收、待退清單都只認它），所以不能靠原因分。
-- 2. 轉班折抵兩筆一對：新帳單那筆收款指回舊帳單那筆退款；舊帳單有好幾張就好幾對。
--
-- 兩個 FK 都用預設的 NO ACTION、不用 RESTRICT：RESTRICT 立刻檢查，同一句 DELETE 一起刪到一對也擋——
-- seed-demo 的清場（delete … where org_id）與契約收尾刪機構（cascade）都會一次刪到一對，
-- seed-demo 一拋錯就是整批 rollback、空庫。NO ACTION 到句尾才檢查：一起刪放行，
-- 只刪被指到的那列（撤回退費「還沒給」會刪收付紀錄）照樣擋。
ALTER TABLE public.enrollments
  ADD COLUMN transferred_from_enrollment_id uuid REFERENCES public.enrollments(id);
-- 一筆舊報名只會轉出一次（轉出就離開那班了）
CREATE UNIQUE INDEX enrollments_transferred_from_key
  ON public.enrollments (transferred_from_enrollment_id)
  WHERE transferred_from_enrollment_id IS NOT NULL;

ALTER TABLE public.payment_records
  ADD COLUMN offsets_payment_id uuid REFERENCES public.payment_records(id);
CREATE UNIQUE INDEX payment_records_offsets_key
  ON public.payment_records (offsets_payment_id)
  WHERE offsets_payment_id IS NOT NULL;
-- 指回去的只能是折抵收款；折抵不取收據號。「指到的那筆是同學生的 class_transfer 退款」跨列，CHECK 做不到，
-- 由 API 寫、契約釘
ALTER TABLE public.payment_records
  ADD CONSTRAINT payment_records_offsets_is_class_transfer
    CHECK (offsets_payment_id IS NULL OR (method = 'class_transfer' AND kind = 'payment')),
  ADD CONSTRAINT payment_records_class_transfer_no_receipt
    CHECK (method <> 'class_transfer' OR receipt_no IS NULL);

-- 收據號：轉班折抵沒有錢經手，不取號（不然一次轉班跳兩號）。其餘照 20260829120000
CREATE OR REPLACE FUNCTION public.assign_receipt_no() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  -- 明確指定號碼時不覆寫（資料搬遷用）；轉班折抵不取號（#3299）
  IF NEW.receipt_no IS NOT NULL OR NEW.method = 'class_transfer' THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.receipt_counters (org_id, next_no)
  VALUES (NEW.org_id, 1)
  ON CONFLICT (org_id) DO NOTHING;

  UPDATE public.receipt_counters
     SET next_no = next_no + 1
   WHERE org_id = NEW.org_id
  RETURNING next_no - 1 INTO NEW.receipt_no;

  RETURN NEW;
END;
$$;
