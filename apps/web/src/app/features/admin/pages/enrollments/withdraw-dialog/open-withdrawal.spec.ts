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

  it('退班讓同一張帳單付清、別班轉正式：繳費前有來上課的列出來（#3490）', async () => {
    const rows = [{ enrollmentId: 'e2', toConfirm: [{ sessionId: 's1' }] }];
    const open = vi.fn((..._args: unknown[]) => ({
      onClose: of({ kind: 'withdrawn', due: 0, refund: 0, arrivalsToMark: rows }),
    }));
    await firstValueFrom(
      openWithdrawal({ dialogs: { open } as never, container: null }, { id: 'e1' } as never),
    );
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[1]![1]).toMatchObject({ data: { rows } });
  });

  it('退班寫還要收、可以退；預定寫上到哪天；少開的學費提醒補收（#3405）', async () => {
    expect(await said({ kind: 'withdrawn', due: 1500, refund: 0 })).toBe(
      '已退班：小華・數學。還要收 1,500 元',
    );
    expect(await said({ kind: 'scheduled', lastDay: '2027-01-31', shortBilledTo: null })).toBe(
      '已預定退班：小華・數學。上到 1/31，帳單先不動',
    );
    expect(await said({ kind: 'cancelled', shortBilledTo: '2027-01-31' })).toBe(
      '已取消預定退班：小華・數學。預定期間開的學費只算到 1/31，請到帳單補收',
    );
  });
});
