import type { DialogService } from 'primeng/dynamicdialog';
import { EMPTY, filter, map, type Observable } from 'rxjs';

import { shortDate } from '@shared/utils/schedule-effective.util';
import {
  WithdrawDialogComponent,
  type WithdrawResult,
  type WithdrawTarget,
} from './withdraw-dialog.component';

const SUMMARY: Record<WithdrawResult['kind'], string> = {
  withdrawn: '已退班',
  scheduled: '已預定退班',
  cancelled: '已取消預定退班',
};

/** 存成之後還要記得做的事 */
function nextSteps(result: WithdrawResult, name: string): string[] {
  if (result.kind === 'withdrawn') {
    const { due, refund } = result;
    return [
      due > 0 ? `還要收 ${due.toLocaleString('en-US')} 元` : '',
      refund > 0 ? `可以退 ${refund.toLocaleString('en-US')} 元，請到帳單記退費` : '',
    ].filter(Boolean);
  }
  return [
    result.kind === 'scheduled' ? `上到 ${shortDate(result.lastDay)}，帳單先不動` : '',
    ...result.shortBilled.map(({ periodLabel: p, billedTo }) =>
      billedTo
        ? `${p}學費只算到 ${shortDate(billedTo)}，請到帳單補收`
        : `${p}的帳單沒有開到${name}。請到「開帳」選${/^\d/.test(p) ? ` ${p}` : p}再開一次，已經開過的人不會重複。`,
    ),
  ].filter(Boolean);
}

/** 開退班視窗（#3300）。退成了才發一次、帶要給人看的那句；重抓與放哪裡由各畫面決定 */
export function openWithdrawal(
  deps: {
    readonly dialogs: DialogService;
    readonly container: HTMLElement | null;
    /** 先填好的退班原因，可以改 */
    readonly reason?: string;
  },
  enrollment: WithdrawTarget,
): Observable<{ severity: 'success'; summary: string; detail: string }> {
  const ref = deps.dialogs.open(WithdrawDialogComponent, {
    header: '退班',
    width: 'var(--dlg-w-md)',
    showHeader: false,
    modal: true,
    appendTo: deps.container || 'body',
    data: { enrollment, reason: deps.reason },
  });
  return (ref?.onClose ?? EMPTY).pipe(
    filter((result: WithdrawResult | undefined) => result !== undefined),
    map((result) => ({
      severity: 'success' as const,
      summary: SUMMARY[result.kind],
      detail: [
        `${enrollment.studentName}・${enrollment.className}`,
        ...nextSteps(result, enrollment.studentName),
      ]
        .join('。')
        .replaceAll('。。', '。'),
    })),
  );
}
