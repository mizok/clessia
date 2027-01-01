import { type Signal, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, catchError, of, startWith, switchMap } from 'rxjs';

import {
  type MakeupAttendee,
  type MakeupAttendees,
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
  /** 換一堂停課、換時間就重讀；`null`＝還沒選好。同一堂停課重讀時，行政加的、拿掉的留著 */
  readonly load: (target: Target | null) => void;
  /** 名單已經讀到了（改現在的名單），直接用 */
  readonly show: (list: MakeupAttendees) => void;
  /** 這班的學生，在不在名單上都有；還沒選好、讀不到、還沒點名是空的 */
  readonly people: Signal<readonly MakeupAttendee[]>;
  /** 補課那天停權的人（姓名） */
  readonly suspended: Signal<readonly string[]>;
  /** 要送出的學生；讀取中、讀不到都是空的 */
  readonly attendeeIds: Signal<string[]>;
  readonly isOn: (person: MakeupAttendee) => boolean;
  /** 加進來／拿掉 */
  readonly toggle: (person: MakeupAttendee) => void;
  /** 讀不到、還沒點名、班上沒有人時的那一行 */
  readonly problem: Signal<string | null>;
  readonly loading: Signal<boolean>;
}

/**
 * 加開補課、指定補課、改名單共用：這堂補課誰要來（#3471）。
 * 在元件的欄位初始化時呼叫。誰預設排由後端判，這裡只記行政加的、拿掉的。
 */
export function makeupRoster(): MakeupRoster {
  const sessions = inject(SessionsService);
  const target$ = new Subject<Target | null>();
  const answer = signal<MakeupAttendees | 'failed' | null>(null);
  const loading = signal(false);
  /** 哪一份名單；換了就忘掉改過的 */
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

  const list = computed(() => {
    const v = answer();
    return v === 'failed' ? null : v;
  });
  const unmarked = computed(() => (list()?.data ?? []).filter((p) => p.unmarked));
  const people = computed(() => (unmarked().length > 0 ? [] : (list()?.data ?? [])));
  const isOn = (p: MakeupAttendee) => p.attended || (changed().get(p.studentId) ?? p.checked);

  return {
    load: (t) => {
      // 時間還沒填好（null）不算換一堂，改過的留著
      if (t) switchTo(t.cancelledId);
      target$.next(t);
    },
    show: (saved) => {
      switchTo('current');
      target$.next(null);
      answer.set(saved);
    },
    people,
    suspended: computed(() => list()?.suspended ?? []),
    attendeeIds: computed(() => (loading() ? [] : people().filter(isOn)).map((p) => p.studentId)),
    isOn,
    toggle: (p) => changed.update((m) => new Map(m).set(p.studentId, !isOn(p))),
    problem: computed(() => {
      if (answer() === 'failed') return '讀不到可以排哪些學生，請關閉後重試。';
      if (list()?.data.length === 0) return '沒有學生需要補這堂課。';
      const waiting = unmarked();
      if (waiting.length === 0) return null;
      return waiting.length === list()!.data.length
        ? '這堂課還沒有點名。請先點名，再指定成補課。'
        : `${names(waiting)}還沒有點名。請先點完，再指定成補課。`;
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

const names = (people: readonly MakeupAttendee[]) => people.map((p) => p.name).join('、');

const who = (people: readonly MakeupAttendee[], all: boolean) =>
  !all && people.length > 3 ? `${names(people.slice(0, 2))}等 ${people.length} 位` : names(people);

export interface WhyNot {
  readonly text: string;
  /** 這一行可以直接把他加進來 */
  readonly person: MakeupAttendee | null;
}

/**
 * 不在名單上的人為什麼不在（#3471，擁有者 1/1）。退錢、停課後報名、停權的同一種寫一行；
 * 堂數用完、上完沒來的一人一行，旁邊可以加進來。`afterClass`＝上完才第一次指定
 */
export function whyNot(
  off: readonly MakeupAttendee[],
  suspended: readonly string[],
  afterClass: boolean,
): WhyNot[] {
  const reason = (p: MakeupAttendee) =>
    (['refunded', 'not_listed_then', 'not_enrolled_then', 'suspended_then'] as const).find((n) =>
      p.notes.includes(n),
    ) ?? (afterClass ? 'absent' : p.notes.includes('no_sessions_left') ? 'no_sessions_left' : null);
  const of = (r: ReturnType<typeof reason>) => off.filter((p) => reason(p) === r);
  const one = (list: readonly string[], text: string): WhyNot[] =>
    list.length > 0 ? [{ text: `${list.join('、')}${text}`, person: null }] : [];
  const named = (r: ReturnType<typeof reason>) => of(r).map((p) => p.name);
  return [
    ...of('absent').map((p) => ({
      text: `${p.name}沒有來，所以還沒有補到課。之後請到「停課沒補課」處理。`,
      person: p,
    })),
    ...of('no_sessions_left').map((p) => ({
      text: `${p.name}的堂數用完了，這次沒有排進來。要來補課的話，請他先續買，再按「加進來」。`,
      person: p,
    })),
    ...one(named('refunded'), '不用補，這堂已經退錢了。'),
    ...one(named('not_enrolled_then'), '不用補，停課以後才報名。'),
    ...one(named('not_listed_then'), '不用補，停掉的那堂本來就沒有排他。'),
    ...one([...named('suspended_then'), ...suspended], '那天停權中，這次沒有排進來。'),
  ];
}

const wasOn = (c: RosterChange, p: MakeupAttendee) =>
  c.before === null || c.before.has(p.studentId);

/** 該收到通知、但家長沒有帳號的人：請行政打電話，寫明要說什麼。存檔前後同字 */
export function callLines(c: RosterChange): string[] {
  const silent = c.people.filter((p) => !p.parentReachable);
  const come = silent.filter((p) => c.isOn(p) && (c.kind !== 'edit' || !wasOn(c, p)));
  // 新加的一堂，不在名單上的人沒聽過這堂；上完的也不發「不用來」
  const away = c.kind === 'add' || c.ended ? [] : silent.filter((p) => !c.isOn(p) && wasOn(c, p));
  const line = (people: readonly MakeupAttendee[], say: string) =>
    people.length > 0
      ? [`${names(people)}的家長沒有帳號，收不到通知，請打電話告訴家長，${say}。`]
      : [];
  return [
    ...line(come, c.ended ? '這堂算補課' : `${names(come)}要來補課`),
    ...line(away, `${names(away)}不用來了`),
  ];
}

/** 存檔前告訴行政：誰的家長會收到什麼、餐怎麼辦（#3471，反方席 12-27 第 5、6 點） */
export function rosterEffects(c: RosterChange): string[] {
  const on = c.people.filter(c.isOn);
  const off = c.people.filter((p) => !c.isOn(p));
  const joined = c.kind === 'edit' ? on.filter((p) => !wasOn(c, p)) : on;
  const told = (people: readonly MakeupAttendee[]) => people.filter((p) => p.parentReachable);
  const lines: string[] = [];
  /** `all`＝名字全列：餐不會取消的，行政要知道去退誰的 */
  const say = (people: readonly MakeupAttendee[], text: string, all = false) => {
    if (people.length > 0) lines.push(`${who(people, all)}${text}`);
  };

  if (c.swap) {
    const twice = on.filter((p) => p.refundTwice);
    const from = shortDate(c.swap.from);
    const to = shortDate(c.swap.to);
    lines.push(`換過去後，${from} 變回沒有補課，會回到「停課沒補課」。`);
    const keep = `換過去後，${from} 會回到「停課沒補課」，那堂請選「不退」，不然`;
    const refunded = (p: MakeupAttendee) => p.notes.includes('refunded');
    say(twice.filter(refunded), ` ${to} 已經退過錢。${keep}會退兩堂。`, true);
    say(
      twice.filter((p) => !refunded(p)),
      ` ${to} 那堂沒收過錢。${keep}等於兩堂都沒收。`,
      true,
    );
  }
  const notice = c.ended ? '會收到通知，知道這堂算補課，不用再來一次。' : '會收到補課通知。';
  if (c.kind === 'edit') {
    say(told(joined), `的家長${notice}`);
    if (c.date >= c.today && !c.ended) say(joined, '那天要吃飯的話，餐要另外訂。');
  } else if (told(on).length > 0) {
    lines.push(`名單上有 ${told(on).length} 位的家長${notice}`);
  }
  if (c.kind !== 'add') {
    const removed = off.filter((p) => wasOn(c, p));
    const day = shortDate(c.date);
    if (!c.ended) say(told(removed), '的家長會收到「不用來」的通知。');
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
  lines.push(...callLines(c));
  say(
    joined.filter((p) => p.decision === 'keep'),
    `這堂原本決定不退。排進補課以後，這個決定會取消${c.ended ? '' : '；之後請假的話，會再問一次要不要退'}。`,
    true,
  );
  if (on.length === 0 && c.kind === 'edit') lines.push('沒有人要來的話，請把這堂停課。');
  return lines;
}
