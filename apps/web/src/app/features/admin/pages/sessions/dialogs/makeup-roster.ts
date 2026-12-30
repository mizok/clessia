import { type Signal, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, catchError, map, of, startWith, switchMap } from 'rxjs';

import {
  type MakeupAttendee,
  type MakeupAttendeesQuery,
  SessionsService,
} from '@core/sessions.service';

interface Target {
  /** 停課的那堂 */
  readonly cancelledId: string;
  readonly query: MakeupAttendeesQuery;
}

export interface MakeupRoster {
  /** 換一堂停課、換時間就重讀；`null`＝還沒選好 */
  readonly load: (target: Target | null) => void;
  /** 要送出的學生；還沒讀到、讀不到都是空的 */
  readonly attendeeIds: Signal<string[]>;
  /** 視窗上那一行；還沒選好、讀取中是 `null` */
  readonly summary: Signal<string | null>;
}

/**
 * 加開補課、指定補課共用：這堂補課預設排誰（#3471）。
 * 在元件的欄位初始化時呼叫。誰預設排由後端判，這裡不再篩。
 */
export function makeupRoster(): MakeupRoster {
  const sessions = inject(SessionsService);
  const target$ = new Subject<Target | null>();
  const people = signal<readonly MakeupAttendee[] | 'failed' | null>(null);
  target$
    .pipe(
      switchMap((t) =>
        t
          ? sessions.listMakeupAttendees(t.cancelledId, t.query).pipe(
              map((res) => res.data),
              catchError(() => of('failed' as const)),
              startWith(null),
            )
          : of(null),
      ),
      takeUntilDestroyed(),
    )
    .subscribe((v) => people.set(v));

  const attendeeIds = computed(() => {
    const list = people();
    return Array.isArray(list) ? list.filter((p) => p.checked).map((p) => p.studentId) : [];
  });
  const summary = computed(() => {
    const list = people();
    if (list === null) return null;
    if (list === 'failed') return '讀不到要排哪些學生，請關閉後重試。';
    const listed = attendeeIds().length;
    if (listed === 0) return '這堂補課沒有學生可以排。';
    const rest = list.length - listed;
    return rest > 0
      ? `這堂補課會排 ${listed} 位，另外 ${rest} 位不用來。`
      : `這堂補課會排 ${listed} 位。`;
  });
  return { load: (t) => target$.next(t), attendeeIds, summary };
}
