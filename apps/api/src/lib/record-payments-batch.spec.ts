import { describe, expect, it } from 'vitest';

import { allocateOldestFirst } from './record-payments-batch';

/** #2651 N-9：一次收多張的沖銷順序。交易與 SQL 在 contract/record-payments-batch.contract.ts */
describe('allocateOldestFirst', () => {
  const inv = (id: string, dueDate: string | null, outstanding: number) => ({
    id,
    dueDate,
    outstanding,
  });

  it('早到期的先繳清，最後一張部分繳；沒分到錢的不列', () => {
    expect(
      allocateOldestFirst(
        [inv('c', '2026-09-01', 3000), inv('a', '2026-07-01', 3000), inv('b', '2026-08-01', 3000)],
        5000,
      ),
    ).toEqual([
      { invoiceId: 'a', amount: 3000 },
      { invoiceId: 'b', amount: 2000 },
    ]);
  });

  it('沒有到期日的排最後；同到期日依 id；尚欠 0 的跳過', () => {
    expect(
      allocateOldestFirst(
        [
          inv('z', null, 1000),
          inv('y', '2026-07-01', 1000),
          inv('x', '2026-07-01', 1000),
          inv('w', '2026-06-01', 0),
        ],
        3000,
      ),
    ).toEqual([
      { invoiceId: 'x', amount: 1000 },
      { invoiceId: 'y', amount: 1000 },
      { invoiceId: 'z', amount: 1000 },
    ]);
  });

  it('剛好繳清全部', () => {
    expect(
      allocateOldestFirst([inv('a', '2026-07-01', 1200), inv('b', '2026-08-01', 800)], 2000),
    ).toEqual([
      { invoiceId: 'a', amount: 1200 },
      { invoiceId: 'b', amount: 800 },
    ]);
  });
});
