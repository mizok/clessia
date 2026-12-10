-- 插班／退班折算依據的預設改成「按堂數」（擁有者 12-10 裁，#2961）。
-- 只改欄位預設值：新建的機構是 sessions；既有機構的值不動（未上線，demo 由 seed 重建時吃新預設）。
-- 按堂＝該班那段期間沒停課的課堂（補課算）；那段期間一堂都沒排時程式退回按天、note 寫明。
ALTER TABLE public.organizations ALTER COLUMN proration_basis SET DEFAULT 'sessions';
