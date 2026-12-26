import type { DialogService } from 'primeng/dynamicdialog';
import { EMPTY, filter, map, type Observable } from 'rxjs';

import {
  WithdrawDialogComponent,
  type WithdrawResult,
  type WithdrawTarget,
} from './withdraw-dialog.component';

/** 開退班視窗（#3300）。退成了才發一次、帶要給人看的那句；重抓與放哪裡由各畫面決定 */
export function openWithdrawal(
  deps: {
    readonly dialogs: DialogService;
    readonly container: HTMLElement | null;
  },
  enrollment: WithdrawTarget,
): Observable<{ severity: 'success'; summary: string; detail: string }> {
  const ref = deps.dialogs.open(WithdrawDialogComponent, {
    header: '退班',
    width: 'var(--dlg-w-md)',
    showHeader: false,
    modal: true,
    appendTo: deps.container || 'body',
    data: { enrollment },
  });
  return (ref?.onClose ?? EMPTY).pipe(
    filter((result: WithdrawResult | undefined) => result !== undefined),
    map(({ due, refund }) => {
      const next = [
        due > 0 ? `還要收 ${due.toLocaleString('en-US')} 元` : '',
        refund > 0 ? `可以退 ${refund.toLocaleString('en-US')} 元，請到帳單記退費` : '',
      ].filter(Boolean);
      return {
        severity: 'success' as const,
        summary: '已退班',
        detail: [`${enrollment.studentName}・${enrollment.className}`, ...next].join('。'),
      };
    }),
  );
}
