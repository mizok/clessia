/**
 * 跟著班結束的人，`date` 那天還認不認補課名單（#3471、#3473）。單元測試（JS 版）與契約（SQL 版）用同一組，
 * 兩版才不會走鐘。快照狀態都是在籍、班在 1/30 收掉；`own`＝收班前他自己的結束日，`classBefore`＝班原本的結束日
 */
export const CLASS_END_CASES: ReadonlyArray<{
  readonly name: string;
  readonly own: string | null;
  readonly classBefore: string | null;
  readonly date: string;
  readonly counts: boolean;
}> = [
  { name: '結束日沒填', own: null, classBefore: '2026-01-30', date: '2026-02-03', counts: true },
  {
    name: '結束日跟班同一天',
    own: '2026-01-30',
    classBefore: '2026-01-30',
    date: '2026-02-03',
    counts: true,
  },
  {
    name: '結束日比班早、也比那天早（小華）',
    own: '2026-01-20',
    classBefore: '2026-01-30',
    date: '2026-01-25',
    counts: false,
  },
  // 提早收班：原本 3/31 結束、他原本 2/28 到期，2/3 本來還在
  {
    name: '提早收班，那天本來還沒到期',
    own: '2026-02-28',
    classBefore: '2026-03-31',
    date: '2026-02-03',
    counts: true,
  },
  {
    name: '提早收班，那天本來就到期了',
    own: '2026-02-28',
    classBefore: '2026-03-31',
    date: '2026-03-05',
    counts: false,
  },
  {
    name: '班原本沒有結束日，他早就排定離開',
    own: '2026-01-20',
    classBefore: null,
    date: '2026-01-25',
    counts: false,
  },
];

/** 收班後他的結束日：自己的更早就留自己的 */
export const endAfterClose = (own: string | null) =>
  own !== null && own < '2026-01-30' ? own : '2026-01-30';
