-- 轉班折抵（#3299）：同分校轉班，舊班這次可以退的錢直接付新班當場開的第一張。沒有錢經手，
-- 兩筆收付都用這個方式，不取收據號。現有的 'transfer' 是銀行轉帳，不能混用。
-- 單獨一支：同一個交易裡 ADD VALUE 之後不能馬上用新值（下一支的 CHECK 與 trigger 要用）
ALTER TYPE public.payment_method ADD VALUE IF NOT EXISTS 'class_transfer';
