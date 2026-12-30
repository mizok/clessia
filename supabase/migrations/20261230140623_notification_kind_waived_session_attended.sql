-- R22（#3475）：不收的堂後來記成有來 → 帳單所在分校有 manage_finance 的管理員。帳單不動，要不要收由他決定。
ALTER TYPE public.notification_kind ADD VALUE IF NOT EXISTS 'waived_session_attended';
