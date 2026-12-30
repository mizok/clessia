import {
  DestroyRef,
  Injectable,
  type Signal,
  computed,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { ReferenceDataService } from './reference-data.service';

/** 人的頁面各分校人數（API `summary.campusCounts`，判準在後端 `lib/campus-scope.ts` 的 `campusChipCounts`） */
export interface CampusCounts {
  /** 範圍內的人（不受限者含沒分校的人） */
  total: number;
  /** 沒有任何分校的人。受限管理員看不到 → `null` */
  unassigned: number | null;
  /** 各分校人數，只有範圍內的分校；跨校的人兩邊各算 */
  byCampus: Record<string, number>;
}

/** 色面副行的用詞，各頁不同 */
export interface CampusScopeWording {
  /** 「人員」「家長」 */
  noun: string;
  /** 沒分校的那句：n → 「2 位還沒指派分校」 */
  unassignedSentence: (n: number) => string;
}

/**
 * 人的頁面在頂欄「全部分校」時的色面副行（#3108：人的頁面跟頂欄走、可選全部分校）。
 *
 * - 不受限：「全部分校 · 文山 11、景美 9，2 位還沒指派分校。」
 * - 受限（`unassigned === null`）：「只顯示 文山、景美 的人員」
 *
 * 頂欄選了一間時各頁寫自己的分布（學生各年級、人員各職務），不走這支。
 */
export function campusScopeText(
  campuses: readonly { id: string; name: string }[],
  counts: CampusCounts | null,
  w: CampusScopeWording,
): string | null {
  if (!counts || campuses.length === 0) return null;
  if (counts.unassigned === null)
    return `只顯示 ${campuses.map((c) => c.name).join('、')} 的${w.noun}`;
  const per = campuses.map((c) => `${c.name} ${counts.byCampus[c.id] ?? 0}`).join('、');
  const tail = counts.unassigned ? `，${w.unassignedSentence(counts.unassigned)}` : '';
  return `全部分校 · ${per}${tail}。`;
}

/** 最後一次的選擇（沒有 key＝全部分校） */
const STORAGE_KEY = 'clessia.campusContext';
/** 最後一次選的**單一**分校（#1607）：報表選了全部之後，日常頁靠它回到原本那間 */
const SINGLE_KEY = 'clessia.campusContext.single';

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, id: string | null): void {
  try {
    if (id) localStorage.setItem(key, id);
    else localStorage.removeItem(key);
  } catch {
    // 便利而已：存不了就只在這次瀏覽有效
  }
}

/**
 * 「這一頁要看哪一間分校」—— 頂欄分校下拉寫它、已接上的頁面讀它（#1138 H2，計畫席裁 Q1 A）。
 *
 * **這是偏好，不是權限**：分校範圍由後端 `getCampusScope` 決定（c1），選項清單來自
 * `ReferenceDataService.campuses()`（已是授權過的）。`null`＝全部分校。
 * 記在 localStorage 只是便利（讀寫都包 try/catch）。
 *
 * **「全部分校」只有報表頁有**（#1607，使用者 10-15 裁定）：日常頁（名冊、課表、帳單…）一次只看
 * 一間；營收報表、人員管理宣告 `use({ allowAll: true })` 保留全部（儀表板 #2259 起是日常頁）。日常頁遇到 `null`
 * 不改掉它（回報表還是全部），而是顯示 {@link fallback}。
 *
 * 頂欄**只在有頁面接上時**才出現下拉 —— 不然使用者會看到「頂欄選了 A、這頁還是 B」。
 */
@Injectable({ providedIn: 'root' })
export class CampusContextService {
  private readonly refData = inject(ReferenceDataService);
  private readonly selected = signal<string | null>(read(STORAGE_KEY));
  // 舊使用者只有 STORAGE_KEY：那就是他最後選的單一分校
  private readonly lastSingle = signal<string | null>(read(SINGLE_KEY) ?? read(STORAGE_KEY));
  /**
   * 這次打開先看哪一間（個人設定的預設分校，由 AuthService 填，#3665）。優先於上次選的；**不寫 localStorage**，
   * 所以不在清單裡（權限拿掉、分校停用）時退回上次選的那間。自己選了一間（`select`）就讓開
   */
  private readonly preferred = signal<string | null>(null);
  private readonly dailyUsers = signal(0);
  private readonly allowAllUsers = signal(0);
  /**
   * 自己被指派的分校（`/api/me` 的 `assignedCampusIds`，由 AuthService 讀到後填進來）。
   * 反過來由這裡 inject AuthService 會讓每個接上的頁一建構就打 `/api/me`。
   */
  private readonly assigned = signal<readonly string[]>([]);

  /** 授權過的分校清單（頂欄下拉的選項） */
  readonly campuses = computed(() => this.refData.campuses());
  /** 現在這一頁有沒有接上（頂欄要不要出下拉） */
  readonly inUse = computed(() => this.dailyUsers() + this.allowAllUsers() > 0);
  /** 這一頁能不能選「全部分校」。換頁瞬間兩種頁並存時算日常頁（寧可少一項，不給日常頁看全部） */
  readonly allowAll = computed(() => this.allowAllUsers() > 0 && this.dailyUsers() === 0);

  /**
   * 清單還沒載到時先相信存著的值（不然一進頁先查全部、載到再查一次）；
   * 載到之後不在清單裡（換了帳號、分校被停用）就當作沒選。
   */
  private valid(id: string | null): string | null {
    const list = this.campuses();
    if (id === null || list.length === 0) return id;
    return list.some((c) => c.id === id) ? id : null;
  }

  /**
   * 日常頁沒選分校時看哪一間（#1607）：上次選過的單一分校 → 自己被指派的（依清單順序）→
   * 清單第一間。清單是空的就沒有預設（後端本來就什麼都不給）。**只算不寫**，使用者自己選了才記。
   */
  private readonly fallback = computed(() => {
    const last = this.valid(this.lastSingle());
    if (last) return last;
    const list = this.campuses();
    const assigned = this.assigned();
    return (list.find((c) => assigned.includes(c.id)) ?? list[0])?.id ?? null;
  });

  /** 目前這一頁的分校 id；`null` 只會出現在報表頁（全部分校），或日常頁還沒有任何分校可選時 */
  readonly id = computed(() => {
    const s = this.valid(this.preferred()) ?? this.valid(this.selected());
    return this.allowAll() ? s : (s ?? this.fallback());
  });
  readonly name = computed(() => this.campuses().find((c) => c.id === this.id())?.name ?? null);

  setAssigned(ids: readonly string[]): void {
    this.assigned.set(ids);
  }

  prefer(id: string | null): void {
    this.preferred.set(id);
  }

  select(id: string | null): void {
    // 看著預設那間時選「全部分校」：先記下它，回日常頁才會是剛才看的那間，不是更早看的
    const single = id ?? this.valid(this.preferred());
    this.preferred.set(null);
    this.selected.set(id);
    write(STORAGE_KEY, id);
    if (single) {
      this.lastSingle.set(single);
      write(SINGLE_KEY, single);
    }
  }

  /**
   * 接上的頁面在建構時呼叫（要在 injection context 裡）；頁面銷毀時自動放掉。
   * 報表頁傳 `{ allowAll: true }` 保留「全部分校」，其餘一律是日常頁。
   *
   * 回傳的 `pause`／`resume` 給底部列常駐的頁（#3192）：頁被收進快取時不會銷毀，計數不放的話頂欄分校
   * 下拉會一直在、別頁的「全部分校」也會被算成日常頁拿掉。兩個都可以重複呼叫（只算一次）。
   *
   * 常駐頁的分校訂閱要讀回傳的 `id`，不要讀 `this.id`：pause 期間它停在離開前的值。頂欄「全部分校」時，
   * 全域的 `id` 會隨著現在是哪種頁在用而 `null`→第一間→`null` 來回跳，讀全域的話離開期間會在背後重查、
   * 清畫面，回來又被當成換了分校（#3196 二讀）。`resume()` 回傳分校是否真的換了：沒換就由頁面自己安靜重抓；
   * 換了，`id` 會變、頁面的訂閱自己走換分校那條。
   */
  use(opts: { allowAll?: boolean } = {}): CampusUse {
    this.refData.loadCampuses();
    const users = opts.allowAll ? this.allowAllUsers : this.dailyUsers;
    const held = signal(false);
    const frozen = signal<string | null>(null);
    const id = computed(() => (held() ? this.id() : frozen()));
    const resume = () => {
      if (untracked(held)) return false;
      held.set(true);
      users.update((n) => n + 1);
      return untracked(this.id) !== untracked(frozen);
    };
    const pause = () => {
      if (!untracked(held)) return;
      frozen.set(untracked(this.id));
      held.set(false);
      users.update((n) => n - 1);
    };
    resume();
    inject(DestroyRef).onDestroy(pause);
    return { id, pause, resume };
  }
}

/** `CampusContextService.use()` 的回傳：常駐頁離開時放掉、回來時拿回 */
export interface CampusUse {
  /** 這頁看到的分校：pause 期間停在離開前的值 */
  readonly id: Signal<string | null>;
  pause(): void;
  /** 回傳 pause 期間分校是否真的換了（重複呼叫回 false） */
  resume(): boolean;
}
