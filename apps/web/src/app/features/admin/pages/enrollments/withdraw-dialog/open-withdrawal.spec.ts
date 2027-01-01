import { firstValueFrom, of } from 'rxjs';
import { vi } from 'vitest';

import { openWithdrawal } from './open-withdrawal';
import type { WithdrawResult } from './withdraw-dialog.component';

describe('openWithdrawal：存成之後的提示', () => {
  const said = async (result: WithdrawResult) => {
    const dialogs = { open: () => ({ onClose: of(result) }) };
    const { summary, detail } = await firstValueFrom(
      openWithdrawal({ dialogs: dialogs as never, container: null }, {
        id: 'e1',
        studentName: '小華',
        className: '數學',
      } as never),
    );
    return `${summary}：${detail}`;
  };

  it('先填好的原因帶進視窗（#3488）', () => {
    const open = vi.fn(() => ({ onClose: of(undefined) }));
    openWithdrawal({ dialogs: { open } as never, container: null, reason: '他不報了' }, {
      id: 'e1',
    } as never);
    expect(open).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ data: { enrollment: { id: 'e1' }, reason: '他不報了' } }),
    );
  });

  it('退班寫還要收、可以退；預定寫上到哪天；少開的學費提醒補收（#3405）', async () => {
    expect(await said({ kind: 'withdrawn', due: 1500, refund: 0 })).toBe(
      '已退班：小華・數學。還要收 1,500 元',
    );
    expect(await said({ kind: 'scheduled', lastDay: '2027-01-31', shortBilled: [] })).toBe(
      '已預定退班：小華・數學。上到 1/31，帳單先不動',
    );
    expect(
      await said({
        kind: 'cancelled',
        shortBilled: [
          { periodLabel: '1 月', billedTo: '2027-01-31' },
          { periodLabel: '2 月', billedTo: null },
        ],
      }),
    ).toBe(
      '已取消預定退班：小華・數學。1 月學費只算到 1/31，請到帳單補收。2 月的帳單沒有開到小華。請到「開帳」選 2 月再開一次，已經開過的人不會重複。',
    );
  });
});
