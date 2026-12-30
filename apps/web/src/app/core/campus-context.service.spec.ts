import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { CampusContextService, campusScopeText, type CampusUse } from './campus-context.service';
import { ReferenceDataService } from './reference-data.service';

@Component({ selector: 'daily-page', template: '' })
class DailyPage {
  constructor() {
    TestBed.inject(CampusContextService).use();
  }
}

@Component({ selector: 'report-page', template: '' })
class ReportPage {
  constructor() {
    TestBed.inject(CampusContextService).use({ allowAll: true });
  }
}

/** 底部列常駐的日常頁（#3192）：留著 use() 的回傳，離開時 pause、回來 resume */
@Component({ selector: 'kept-page', template: '' })
class KeptDailyPage {
  readonly campus: CampusUse = TestBed.inject(CampusContextService).use();
}

describe('CampusContextService（#1138 H2）', () => {
  const campuses = signal<{ id: string; name: string }[]>([]);

  function setup(stored: string | null, single: string | null = null) {
    localStorage.clear();
    if (stored) localStorage.setItem('clessia.campusContext', stored);
    if (single) localStorage.setItem('clessia.campusContext.single', single);
    campuses.set([]);
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [{ provide: ReferenceDataService, useValue: { campuses, loadCampuses: vi.fn() } }],
    });
    return TestBed.inject(CampusContextService);
  }

  const ab = [
    { id: 'a', name: '總校' },
    { id: 'b', name: '二校' },
  ];

  it('報表頁：沒存過＝全部分校（null）；選了會記住', () => {
    const ctx = setup(null);
    TestBed.createComponent(ReportPage);
    expect(ctx.allowAll()).toBe(true);
    expect(ctx.id()).toBeNull();
    ctx.select('a');
    expect(ctx.id()).toBe('a');
    expect(localStorage.getItem('clessia.campusContext')).toBe('a');
    ctx.select(null);
    expect(localStorage.getItem('clessia.campusContext')).toBeNull();
  });

  it('這次先看的（預設分校）優先於上次選的、不寫進裝置；自己選了就讓開（#3665）', () => {
    const ctx = setup('a');
    TestBed.createComponent(DailyPage);
    campuses.set(ab);
    ctx.prefer('b');
    expect(ctx.id()).toBe('b');
    expect(localStorage.getItem('clessia.campusContext')).toBe('a');
    ctx.select('a');
    expect(ctx.id()).toBe('a');
  });

  it('看著預設那間時選「全部分校」：回日常頁是剛才那間，不是更早看的（#3665 二讀）', () => {
    const ctx = setup('a');
    campuses.set(ab);
    ctx.prefer('b');
    const report = TestBed.createComponent(ReportPage);
    expect(ctx.id()).toBe('b');
    ctx.select(null);
    expect(ctx.id()).toBeNull();
    report.destroy();
    TestBed.createComponent(DailyPage);
    expect(ctx.id()).toBe('b');
    expect(localStorage.getItem('clessia.campusContext.single')).toBe('b');
  });

  it('預設分校已不在可看的清單裡：當作沒有，退回上次選的（#3665）', () => {
    const ctx = setup('b');
    TestBed.createComponent(DailyPage);
    campuses.set(ab);
    ctx.prefer('gone');
    expect(ctx.id()).toBe('b');
    ctx.select(null); // 失效的那間也不會被記成「最後看的」
    expect(ctx.id()).toBe('b');
  });

  it('清單還沒載到先相信存著的值；載到後不在清單裡，報表當全部、日常頁套預設', () => {
    const ctx = setup('gone');
    const report = TestBed.createComponent(ReportPage);
    expect(ctx.id()).toBe('gone');
    campuses.set(ab);
    expect(ctx.id()).toBeNull();
    report.destroy();
    TestBed.createComponent(DailyPage);
    expect(ctx.id()).toBe('a');
  });

  describe('日常頁（#1607）', () => {
    it('沒存過：套自己被指派的分校（依清單順序第一間），而且不寫回 storage', () => {
      const ctx = setup(null);
      ctx.setAssigned(['b']);
      campuses.set(ab);
      TestBed.createComponent(DailyPage);
      expect(ctx.allowAll()).toBe(false);
      expect(ctx.id()).toBe('b');
      expect(ctx.name()).toBe('二校');
      expect(localStorage.getItem('clessia.campusContext')).toBeNull();
      expect(localStorage.getItem('clessia.campusContext.single')).toBeNull();
    });

    it('指派 0 間（或 /api/me 沒帶這欄）：退回清單第一間', () => {
      const ctx = setup(null);
      campuses.set(ab);
      TestBed.createComponent(DailyPage);
      expect(ctx.id()).toBe('a');
    });

    it('上次選過的單一分校優先於指派', () => {
      const ctx = setup(null, 'a');
      ctx.setAssigned(['b']);
      campuses.set(ab);
      TestBed.createComponent(DailyPage);
      expect(ctx.id()).toBe('a');
    });

    it('清單是空的（沒有任何分校可看）：沒有預設，維持 null', () => {
      const ctx = setup(null);
      TestBed.createComponent(DailyPage);
      expect(ctx.id()).toBeNull();
    });
  });

  describe('報表 ↔ 日常頁（#1607）', () => {
    it('報表選全部 → 日常頁變單一 → 回報表還是全部', () => {
      const ctx = setup('a');
      campuses.set(ab);
      const r1 = TestBed.createComponent(ReportPage);
      ctx.select(null);
      expect(ctx.id()).toBeNull();
      r1.destroy();

      const daily = TestBed.createComponent(DailyPage);
      expect(ctx.id()).toBe('a'); // 上次選過的單一分校
      daily.destroy();

      TestBed.createComponent(ReportPage);
      expect(ctx.id()).toBeNull();
    });

    it('在日常頁選 B → 回報表看到 B', () => {
      const ctx = setup(null);
      campuses.set(ab);
      const daily = TestBed.createComponent(DailyPage);
      ctx.select('b');
      daily.destroy();
      TestBed.createComponent(ReportPage);
      expect(ctx.id()).toBe('b');
    });
  });

  it('有頁面接上才 inUse；頁面銷毀就放掉', () => {
    const ctx = setup(null);
    expect(ctx.inUse()).toBe(false);
    const f = TestBed.createComponent(DailyPage);
    expect(ctx.inUse()).toBe(true);
    f.destroy();
    expect(ctx.inUse()).toBe(false);
  });
});

// #3108：人的頁面在頂欄「全部分校」時的色面副行（原本在 campus-chips，搬過來時補 spec）
describe('campusScopeText', () => {
  const campuses = [
    { id: 'c1', name: '文山旗艦校' },
    { id: 'c2', name: '景美分校' },
  ];
  const w = { noun: '人員', unassignedSentence: (n: number) => `${n} 位還沒指派分校` };

  it('各校人數；後端 byCampus 只放有人的分校，沒人的寫 0（審核席 K3）', () => {
    expect(campusScopeText(campuses, { total: 9, unassigned: 0, byCampus: { c1: 9 } }, w)).toBe(
      '全部分校 · 文山旗艦校 9、景美分校 0。',
    );
  });

  it('有沒分校的人接一句；受限（unassigned null）寫「只顯示 X、Y 的…」；沒人數或沒分校不寫', () => {
    expect(
      campusScopeText(campuses, { total: 11, unassigned: 2, byCampus: { c1: 6, c2: 3 } }, w),
    ).toBe('全部分校 · 文山旗艦校 6、景美分校 3，2 位還沒指派分校。');
    expect(campusScopeText(campuses, { total: 9, unassigned: null, byCampus: { c1: 9 } }, w)).toBe(
      '只顯示 文山旗艦校、景美分校 的人員',
    );
    expect(campusScopeText(campuses, null, w)).toBeNull();
    expect(campusScopeText([], { total: 0, unassigned: 0, byCampus: {} }, w)).toBeNull();
  });
});

describe('CampusContextService：常駐頁的 pause／resume（#3192）', () => {
  const campuses = signal<{ id: string; name: string }[]>([]);
  const ab = [
    { id: 'a', name: '總校' },
    { id: 'b', name: '二校' },
  ];
  function setup(stored: string | null) {
    localStorage.clear();
    if (stored) localStorage.setItem('clessia.campusContext', stored);
    campuses.set([]);
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [{ provide: ReferenceDataService, useValue: { campuses, loadCampuses: vi.fn() } }],
    });
    return TestBed.inject(CampusContextService);
  }

  // 頁被收進快取不會銷毀，計數要靠 pause／resume 放與拿回
  it('常駐頁 pause：不算在用（頂欄不出分校、報表頁照樣能選全部）；resume 拿回；重複呼叫只算一次', () => {
    const ctx = setup(null);
    campuses.set(ab);
    const kept = TestBed.createComponent(KeptDailyPage).componentInstance;
    expect(ctx.inUse()).toBe(true);
    kept.campus.pause();
    kept.campus.pause();
    expect(ctx.inUse()).toBe(false);
    TestBed.createComponent(ReportPage);
    expect(ctx.allowAll()).toBe(true);
    kept.campus.resume();
    kept.campus.resume();
    expect(ctx.allowAll()).toBe(false);
  });

  it('resume 重複呼叫只拿一次：連兩次 resume 後 pause 一次就不算在用', () => {
    const ctx = setup(null);
    const kept = TestBed.createComponent(KeptDailyPage).componentInstance;
    kept.campus.resume();
    kept.campus.resume();
    kept.campus.pause();
    expect(ctx.inUse()).toBe(false);
  });

  // #3196 二讀：頂欄「全部分校」時，全域 id 會隨在用的頁 null→第一間→null 來回跳
  it('pause 期間 use() 給的 id 停在離開前的值；回來沒換分校 resume 回 false，真的換了回 true', () => {
    const ctx = setup(null);
    campuses.set(ab);
    const kept = TestBed.createComponent(KeptDailyPage).componentInstance;
    expect(kept.campus.id()).toBe('a'); // 日常頁：全部分校落到第一間
    kept.campus.pause();
    const report = TestBed.runInInjectionContext(() => ctx.use({ allowAll: true }));
    expect(ctx.id()).toBeNull(); // 報表頁在用：全域變成全部
    expect(kept.campus.id()).toBe('a');
    report.pause();
    expect(kept.campus.resume()).toBe(false);
    expect(kept.campus.id()).toBe('a');

    kept.campus.pause();
    ctx.select('b');
    expect(kept.campus.id()).toBe('a');
    expect(kept.campus.resume()).toBe(true);
    expect(kept.campus.id()).toBe('b');
  });

  it('pause 著被銷毀（登出清快取）：不會多扣一次', () => {
    const ctx = setup(null);
    const fixture = TestBed.createComponent(KeptDailyPage);
    fixture.componentInstance.campus.pause();
    fixture.destroy();
    TestBed.createComponent(DailyPage);
    expect(ctx.inUse()).toBe(true);
    TestBed.createComponent(ReportPage);
    expect(ctx.allowAll()).toBe(false);
  });
});
