import { type Signal, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, catchError, map, of, startWith, switchMap } from 'rxjs';

import {
  type MakeupAttendee,
  type MakeupAttendeesQuery,
  SessionsService,
} from '@core/sessions.service';
import { shortDate } from '@shared/utils/schedule-effective.util';

interface Target {
  /** 停課的那堂 */
  readonly cancelledId: string;
  readonly query: MakeupAttendeesQuery;
}

export interface MakeupRoster {
  /** 換一堂停課、換時間就重讀；`null`＝還沒選好。同一堂停課重讀時，行政改過的勾留著 */
  readonly load: (target: Target | null) => void;
  /** 名單已經讀到了（改現在的名單），直接用 */
  readonly show: (people: readonly MakeupAttendee[]) => void;
  /** 可以勾的學生；還沒選好、讀不到是空的 */
  readonly people: Signal<readonly MakeupAttendee[]>;
  /** 要送出的學生；讀取中、讀不到都是空的 */
  readonly attendeeIds: Signal<string[]>;
  readonly isOn: (person: MakeupAttendee) => boolean;
  readonly toggle: (person: MakeupAttendee) => void;
  /** 全選／全部取消；已出席的不動 */
  readonly setAll: (on: boolean) => void;
  /** 讀不到、沒有人可以排時的那一行 */
  readonly problem: Signal<string | null>;
  readonly loading: Signal<boolean>;
}

/**
 * 加開補課、指定補課、改名單共用：這堂補課誰要來（#3471）。
 * 在元件的欄位初始化時呼叫。誰預設排由後端判，這裡只記行政改過的。
 */
export function makeupRoster(): MakeupRoster {
  const sessions = inject(SessionsService);
  const target$ = new Subject<Target | null>();
  const answer = signal<readonly MakeupAttendee[] | 'failed' | null>(null);
  const loading = signal(false);
  /** 哪一份名單；換了就忘掉改過的勾 */
  let source: string | null = null;
  const changed = signal<ReadonlyMap<string, boolean>>(new Map());
  const switchTo = (next: string | null) => {
    if (next === source) return;
    source = next;
    changed.set(new Map());
    answer.set(null);
  };

  target$
    .pipe(
      switchMap((t) =>
        t
          ? sessions.listMakeupAttendees(t.cancelledId, t.query).pipe(
              map((res) => res.data),
              catchError(() => of('failed' as const)),
              startWith('loading' as const),
            )
          : of(null),
      ),
      takeUntilDestroyed(),
    )
    .subscribe((v) => {
      loading.set(v === 'loading');
      if (v !== 'loading') answer.set(v);
    });

  const people = computed(() => {
    const v = answer();
    return v === null || v === 'failed' ? [] : v;
  });
  const isOn = (p: MakeupAttendee) => p.attended || (changed().get(p.studentId) ?? p.checked);

  return {
    load: (t) => {
      // 時間還沒填好（null）不算換一堂，改過的勾留著
      if (t) switchTo(t.cancelledId);
      target$.next(t);
    },
    show: (list) => {
      switchTo('current');
      target$.next(null);
      answer.set(list);
    },
    people,
    attendeeIds: computed(() => (loading() ? [] : people().filter(isOn)).map((p) => p.studentId)),
    isOn,
    toggle: (p) => changed.update((m) => new Map(m).set(p.studentId, !isOn(p))),
    setAll: (on) => changed.set(new Map(people().map((p) => [p.studentId, on]))),
    problem: computed(() => {
      const v = answer();
      if (v === 'failed') return '讀不到可以排哪些學生，請關閉後重試。';
      return v?.length === 0 ? '這堂補課沒有學生可以排。' : null;
    }),
    loading,
  };
}

export interface RosterChange {
  readonly people: readonly MakeupAttendee[];
  readonly isOn: (person: MakeupAttendee) => boolean;
  /** `add`＝新加一堂；`assign`＝已經加開的課改成補課；`edit`＝改現在的名單 */
  readonly kind: 'add' | 'assign' | 'edit';
  /** 現在的名單；`null`＝還沒有名單，全班都收過加開通知 */
  readonly before: ReadonlySet<string> | null;
  readonly date: string;
  readonly today: string;
  /** 已經上完 */
  readonly ended: boolean;
  /** 換補另一堂：原本補哪天、換成補哪天 */
  readonly swap: { readonly from: string; readonly to: string } | null;
}

const who = (people: readonly MakeupAttendee[], all: boolean) => {
  const names = people.map((p) => p.name);
  return !all && names.length > 3
    ? `${names.slice(0, 2).join('、')}等 ${names.length} 位`
    : names.join('、');
};

/** 存檔前告訴行政：誰的家長會收到什麼、餐怎麼辦（#3471，反方席 12-27 第 5、6 點） */
export function rosterEffects(c: RosterChange): string[] {
  const on = c.people.filter(c.isOn);
  const off = c.people.filter((p) => !c.isOn(p));
  const wasOn = (p: MakeupAttendee) => c.before === null || c.before.has(p.studentId);
  const lines: string[] = [];
  /** `all`＝名字全列：餐不會取消的，行政要知道去退誰的 */
  const say = (people: readonly MakeupAttendee[], text: string, all = false) => {
    if (people.length > 0) lines.push(`${who(people, all)}${text}`);
  };

  const twice = c.swap ? on.filter((p) => p.refundTwice) : [];
  if (c.swap) {
    const from = shortDate(c.swap.from);
    const to = shortDate(c.swap.to);
    lines.push(`換過去後，${from} 變回沒有補課，會回到停課清單。`);
    const keep = `換過去後，${from} 會回到停課清單，那堂請選「不退」，不然`;
    const refunded = (p: MakeupAttendee) => p.notes.includes('refunded');
    say(twice.filter(refunded), ` ${to} 已經退過錢。${keep}會退兩堂。`, true);
    say(
      twice.filter((p) => !refunded(p)),
      ` ${to} 那堂沒收過錢。${keep}等於兩堂都沒收。`,
      true,
    );
  }
  if (c.kind === 'edit') {
    const added = on.filter((p) => !wasOn(p));
    say(added, '的家長會收到補課通知。');
    if (c.date >= c.today && !c.ended) say(added, '那天要吃飯的話，餐要另外訂。');
  } else if (on.length > 0) {
    lines.push(`勾的 ${on.length} 位，家長會收到補課通知。`);
  }
  // 新加的一堂，沒勾的人沒聽過這堂，不用告訴他
  if (c.kind !== 'add') {
    const removed = off.filter(wasOn);
    const day = shortDate(c.date);
    if (!c.ended) say(removed, '的家長會收到「不用來」的通知。');
    say(
      removed.filter((p) => p.meal === 'cancel'),
      ` ${day} 的餐會取消。`,
    );
    say(
      removed.filter((p) => p.meal === 'today'),
      '今天的餐照收。',
      true,
    );
    // 帳單的退餐費只能退明天以後的
    say(
      removed.filter((p) => p.meal === 'billed'),
      c.date > c.today
        ? ` ${day} 的餐已經開進帳單，不會取消；要退請到帳單按「退費」。`
        : '今天的餐已經開進帳單，照收。',
      true,
    );
  }
  say(
    on.filter((p) => p.notes.includes('refunded') && !twice.includes(p)),
    '已經退過錢，來補課不會自動收回。',
  );
  return lines;
}
