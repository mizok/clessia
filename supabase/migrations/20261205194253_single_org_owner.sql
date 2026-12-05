-- 機構擁有者：每個機構最多一位（擁有者 2026-12-05 裁定）。
--
-- 擁有者＝`user_roles` 裡 role = 'admin' 且 permissions 含 '*' 的那一列；只有開站腳本
-- （apps/api/src/scripts/bootstrap-org.util.ts）寫得出 '*'，API 一律拒收（400）。
-- 這支 migration 是 DB 這一層的保證：第二筆 '*' 寫不進去，不管它從哪條路來。
--
-- 為什麼是 trigger、不是 partial unique index：
--   `user_roles` 沒有機構欄 —— 機構在 `ba_user."orgId"`。partial unique index 只能看同一張表，
--   要用它就得在 `user_roles` 加 org_id 並回填，然後**每一條寫 user_roles 的路徑**（建人員、
--   家長、掃碼機台、開站、seed、契約測試）都要多帶一欄、還要跟 ba_user 保持同步。
--   trigger 只「讀」ba_user（c2 只禁寫），一個地方守住全部寫入路徑。
--   同機構的並發寫入用 advisory lock 排隊，兩筆同時進來不會都看到「還沒有擁有者」。
--
-- ponytail: 只守 user_roles 這一側。把某人的 ba_user."orgId" 改到一個已有擁有者的機構
--   不會被擋 —— 現在沒有任何路徑會改 orgId（Better Auth 只讀它、開站腳本建帳號當下寫一次）；
--   哪天有了「搬機構」，在那條路徑上補檢查。
-- ponytail: 沒有機構（orgId 為 null）的帳號不受限 —— 它不屬於任何機構，也就沒有「同機構第二位」。

-- 套上前先抓：正式站若已有機構不只一位，整支 migration 失敗並列出機構，交給人處理，不替它挑。
DO $$
DECLARE
  v_dupes TEXT;
BEGIN
  SELECT string_agg(format('%s（%s 位）', org_id, n), '、')
    INTO v_dupes
    FROM (
      SELECT u."orgId" AS org_id, count(*) AS n
        FROM public.user_roles r
        JOIN public.ba_user u ON u.id = r.user_id
       WHERE r.role = 'admin' AND r.permissions ? '*' AND u."orgId" IS NOT NULL
       GROUP BY u."orgId"
      HAVING count(*) > 1
    ) d;
  IF v_dupes IS NOT NULL THEN
    RAISE EXCEPTION '以下機構不只一位擁有者（admin 且權限含 *），請先決定留誰再套：%', v_dupes;
  END IF;
END $$;

CREATE FUNCTION public.enforce_single_org_owner() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_org UUID;
BEGIN
  IF NEW.role <> 'admin' OR NOT coalesce(NEW.permissions ? '*', false) THEN
    RETURN NEW;
  END IF;

  SELECT "orgId" INTO v_org FROM public.ba_user WHERE id = NEW.user_id;
  IF v_org IS NULL THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('org_owner:' || v_org::text, 0));

  IF EXISTS (
    SELECT 1
      FROM public.user_roles r
      JOIN public.ba_user u ON u.id = r.user_id
     WHERE u."orgId" = v_org
       AND r.role = 'admin'
       AND r.permissions ? '*'
       AND r.user_id <> NEW.user_id
  ) THEN
    RAISE EXCEPTION '機構 % 已經有擁有者，不能再給第二位全部權限', v_org
      USING ERRCODE = 'unique_violation';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER user_roles_single_org_owner
  BEFORE INSERT OR UPDATE OF user_id, role, permissions ON public.user_roles
  FOR EACH ROW EXECUTE FUNCTION public.enforce_single_org_owner();
