import { ComponentFixture, TestBed } from '@angular/core/testing';

import type { Class } from '@core/classes.service';

import { ClassRowComponent } from './class-row.component';

function makeClass(overrides: Partial<Class> = {}): Class {
  return {
    id: 'c1',
    name: '國二數學 A',
    isActive: true,
    usesContactBook: false,
    schedules: [],
    ...overrides,
  } as Class;
}

describe('ClassRowComponent', () => {
  let fixture: ComponentFixture<ClassRowComponent>;

  async function setup(cls: Class = makeClass(), inputs: Record<string, unknown> = {}) {
    await TestBed.configureTestingModule({ imports: [ClassRowComponent] }).compileComponents();
    fixture = TestBed.createComponent(ClassRowComponent);
    fixture.componentRef.setInput('cls', cls);
    for (const [k, v] of Object.entries(inputs)) fixture.componentRef.setInput(k, v);
    fixture.detectChanges();
    return fixture;
  }

  it('顯示班級名稱', async () => {
    await setup(makeClass({ name: '國三英文 B' }));

    expect(fixture.nativeElement.textContent).toContain('國三英文 B');
  });

  it('班名手機字級比課程名小一級（13），桌機 14', async () => {
    await setup();

    const name = fixture.nativeElement.querySelector('[data-part="name"]') as HTMLElement;
    expect(name.classList).toContain('text-md');
    expect(name.classList).toContain('wide:text-base');
    expect(name.classList).not.toContain('text-base');
  });

  it('沒有時間表時顯示提示', async () => {
    await setup(makeClass({ schedules: [] }));

    expect(fixture.nativeElement.textContent).toContain('還沒有上課時段');
  });

  it('有時間表時顯示傳入的摘要', async () => {
    await setup(makeClass({ schedules: [{ id: 's1' }] as Class['schedules'] }), {
      scheduleSummary: '週三 19:00–21:00',
    });

    expect(fixture.nativeElement.textContent).toContain('週三 19:00–21:00');
  });

  // M4 詞彙統一（#425）：人形圖示配裸數字會被讀成「已經有幾人」，實際是容量上限，
  // 兩者可能差到 6.7 倍。改用文字講清楚是「上限」，不是即時人數。
  it('容量用文字講清楚是上限，不是人形圖示配裸數字', async () => {
    await setup(makeClass({ maxStudents: 20 }));

    expect(fixture.nativeElement.querySelector('.pi-users')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-part=capacity]')?.textContent).toContain(
      '上限 20 人',
    );
  });

  it('沒有設定容量上限時不顯示這個欄位', async () => {
    await setup(makeClass({ maxStudents: undefined }));

    expect(fixture.nativeElement.querySelector('[data-part=capacity]')).toBeNull();
  });

  // 課程管理 D13：已結束的班也有 ⋯（選單只放班級詳情、課堂管理，由頁面決定）
  it('E4 已結束的班也有操作按鈕', async () => {
    await setup(makeClass(), { historical: true });

    expect(fixture.nativeElement.textContent).toContain('已結束');
    expect(fixture.nativeElement.querySelector('p-button')).not.toBeNull();
  });

  it('非歷史班級顯示操作按鈕', async () => {
    await setup(makeClass(), { historical: false });

    expect(fixture.nativeElement.querySelector('p-button')).not.toBeNull();
  });

  it('選取狀態反映在 checkbox 上', async () => {
    await setup(makeClass(), { selectable: true, selected: true });

    expect(fixture.nativeElement.querySelector('input[type=checkbox]').checked).toBe(true);
  });

  // 輸出刻意不帶脈絡：導去哪是頁面決定的，這一列只說「有人點了」
  it('點導覽時發出不帶酬載的事件', async () => {
    await setup();
    const spy = vi.fn();
    fixture.componentInstance.navigate.subscribe(spy);

    fixture.nativeElement.querySelector('[data-part=nav]')?.click();

    expect(spy).toHaveBeenCalled();
  });

  // 名稱看起來就像連結（hover 變色、旁邊一個 ›），點下去卻是勾選 —— 期待與行為不一致
  describe('班級名稱點擊', () => {
    it('點名稱進詳情', async () => {
      await setup();
      const spy = vi.fn();
      fixture.componentInstance.navigate.subscribe(spy);

      fixture.nativeElement.querySelector('[data-part=name]').click();

      expect(spy).toHaveBeenCalled();
    });

    it('點名稱不會順便把班級勾起來', async () => {
      await setup();
      const spy = vi.fn();
      fixture.componentInstance.toggleSelection.subscribe(spy);

      fixture.nativeElement.querySelector('[data-part=name]').click();

      expect(spy).not.toHaveBeenCalled();
    });

    // 批次選取仍然靠整列 —— 這次只把名稱讓出去，不是把整列的點擊拿掉
    it('批次模式點名稱以外的地方仍然是勾選', async () => {
      await setup(makeClass(), { selectable: true });
      const spy = vi.fn();
      fixture.componentInstance.toggleSelection.subscribe(spy);

      fixture.nativeElement.querySelector('[data-part=schedules]').click();

      expect(spy).toHaveBeenCalled();
    });
  });

  describe('在籍人數（A6「17／24 人」）', () => {
    it('有 enrolledCount：「17／24 人」；沒有就退回「上限 24 人」', async () => {
      await setup(makeClass({ maxStudents: 24, enrolledCount: 17 }));
      const cap = () =>
        fixture.nativeElement
          .querySelector('[data-part=capacity]')
          ?.textContent.replace(/\s+/g, '');
      expect(cap()).toBe('17／24人');

      fixture.componentRef.setInput('cls', makeClass({ maxStudents: 24 }));
      fixture.detectChanges();
      expect(cap()).toBe('上限24人');
    });

    it('enrolledCount=0 也要顯示（0 是答案）', async () => {
      await setup(makeClass({ maxStudents: 24, enrolledCount: 0 }));
      expect(
        fixture.nativeElement
          .querySelector('[data-part=capacity]')
          ?.textContent.replace(/\s+/g, ''),
      ).toBe('0／24人');
    });

    // #3377：人數是佔名額的（正式＋待繳費）；有待繳費才補寫幾位
    it('有待繳費：「5／5 人」旁寫「待繳費 4」；待繳費 0 不寫那段', async () => {
      const pending = () =>
        fixture.nativeElement
          .querySelector('[data-part=capacity-pending]')
          ?.textContent.replace(/\s+/g, '');
      await setup(makeClass({ maxStudents: 5, enrolledCount: 5, pendingCount: 4 }));
      expect(pending()).toBe('待繳費4');

      fixture.componentRef.setInput(
        'cls',
        makeClass({ maxStudents: 5, enrolledCount: 5, pendingCount: 0 }),
      );
      fixture.detectChanges();
      expect(pending()).toBeUndefined();
    });
  });

  it('列本身有 min-h-11（A27 的靜態 class），且和版面 class 合併不互蓋', async () => {
    await setup(makeClass());
    const row = fixture.nativeElement.firstElementChild as HTMLElement;
    expect(row.classList.contains('min-h-11')).toBe(true);
    expect(row.classList.contains('grid')).toBe(true);
  });

  // #3061：勾選框只在批次處理模式出現
  describe('勾選框', () => {
    it('平常沒有勾選框，點列也不發勾選', async () => {
      await setup(makeClass());
      const spy = vi.fn();
      fixture.componentInstance.toggleSelection.subscribe(spy);

      expect(fixture.nativeElement.querySelector('input[type=checkbox]')).toBeNull();
      fixture.nativeElement.querySelector('[data-part=schedules]').click();
      expect(spy).not.toHaveBeenCalled();
    });

    it('批次模式有勾選框；點列的空白處發一次勾選', async () => {
      await setup(makeClass(), { selectable: true });
      const spy = vi.fn();
      fixture.componentInstance.toggleSelection.subscribe(spy);

      expect(fixture.nativeElement.querySelector('input[type=checkbox]')).not.toBeNull();
      fixture.nativeElement.querySelector('[data-part=schedules]').click();
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('點勾選框（含 44px 觸控區）只勾一次', async () => {
      await setup(makeClass(), { selectable: true });
      const spy = vi.fn();
      fixture.componentInstance.toggleSelection.subscribe(spy);

      fixture.nativeElement.querySelector('[data-part=select]').click();
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('勾選框跟著 selected 勾起來', async () => {
      await setup(makeClass(), { selectable: true, selected: true });
      expect(fixture.nativeElement.querySelector('input[type=checkbox]').checked).toBe(true);
    });
  });

  // 提示要連到修法。同一列的「N 堂未指派」早就是可點的，這顆是唯一的死路
  describe('無未來排程的入口', () => {
    const noUpcoming = makeClass({
      isActive: true,
      scheduleCount: 2,
      hasUpcomingSessions: false,
      upcomingCancelledCount: 0,
    });

    it('點了就發出產生課堂的請求', async () => {
      await setup(noUpcoming);
      const spy = vi.fn();
      fixture.componentInstance.generateSessions.subscribe(spy);

      fixture.nativeElement.querySelector('[data-part=generate]').click();

      expect(spy).toHaveBeenCalled();
    });

    it('點它不會順便把班級勾起來', async () => {
      await setup(noUpcoming);
      const spy = vi.fn();
      fixture.componentInstance.toggleSelection.subscribe(spy);

      fixture.nativeElement.querySelector('[data-part=generate]').click();

      expect(spy).not.toHaveBeenCalled();
    });

    // 沒有時間表就沒東西可產生 —— 那顆是「無時段」，修法在編輯班級不在這裡
    it('無時段的班不給產生課堂的入口', async () => {
      await setup(makeClass({ isActive: true, scheduleCount: 0 }));

      expect(fixture.nativeElement.querySelector('[data-part=generate]')).toBeNull();
    });

    // 課堂是有的，只是都停課了 —— 再產生一次不會讓它們復原
    it('E7「未來的課都停了」維持不可點', async () => {
      await setup(
        makeClass({
          isActive: true,
          scheduleCount: 2,
          hasUpcomingSessions: false,
          upcomingCancelledCount: 3,
        }),
      );

      expect(fixture.nativeElement.textContent).toContain('未來的課都停了');
      expect(fixture.nativeElement.querySelector('[data-part=generate]')).toBeNull();
    });
  });

  // #1665 Q5：讓人知道為什麼公開頁上找不到它。沒帶旗標（舊資料）照 DB 預設當作開放
  it('關掉公開報名的班才標「不公開」', async () => {
    await setup(makeClass({ isPublicEnrollment: false }));
    expect(fixture.nativeElement.querySelector('[data-part=not-public]')?.textContent).toContain(
      '不公開',
    );

    for (const flag of [true, undefined]) {
      fixture.componentRef.setInput('cls', makeClass({ isPublicEnrollment: flag }));
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('[data-part=not-public]')).toBeNull();
    }
  });

  // 擁有者 12-08：關掉試聽的班標「不開放試聽」；沒帶旗標照 DB 預設當作開放
  it('關掉試聽的班才標「不開放試聽」', async () => {
    await setup(makeClass({ isTrialOpen: false }));
    expect(fixture.nativeElement.querySelector('[data-part=no-trial]')?.textContent).toContain(
      '不開放試聽',
    );
    for (const flag of [true, undefined]) {
      fixture.componentRef.setInput('cls', makeClass({ isTrialOpen: flag }));
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('[data-part=no-trial]')).toBeNull();
    }
  });

  // 課程管理 E3／E5／E6／E8：標籤用他們的話（ui-wording）；開班中不寫狀態字
  describe('標籤文案', () => {
    const text = () => (fixture.nativeElement.textContent as string).replace(/\s+/g, ' ');

    it('E1 開班中：不寫「啟用」', async () => {
      await setup(makeClass({ isActive: true, scheduleCount: 1, hasUpcomingSessions: true }));
      expect(text()).not.toContain('啟用');
      expect(text()).not.toContain('停用');
    });

    it('E3 停用：「停用」pill（#3049）', async () => {
      await setup(makeClass({ isActive: false }));
      expect(fixture.nativeElement.querySelector('app-status-pill').textContent.trim()).toBe(
        '停用',
      );
    });

    it('E5／K1 沒有時段：「沒有時段 · 加時段」鈕，按了發 addSchedule', async () => {
      await setup(makeClass({ isActive: true, scheduleCount: 0 }));
      const btn = fixture.nativeElement.querySelector(
        '[data-part=add-schedule]',
      ) as HTMLButtonElement;
      expect(btn.textContent?.replace(/\s+/g, ' ').trim()).toBe('沒有時段 · 加時段');
      const spy = vi.fn();
      fixture.componentInstance.addSchedule.subscribe(spy);
      btn.click();
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('K5 已產生的課堂撞課：「{班＋老師} 堂撞課」鈕 → navigateSessions；沒撞不出', async () => {
      await setup(makeClass({ upcomingClassConflictCount: 1, upcomingTeacherConflictCount: 2 }));
      const btn = fixture.nativeElement.querySelector('[data-part=conflict]') as HTMLButtonElement;
      expect(btn.textContent?.replace(/\s+/g, ' ').trim()).toBe('3 堂撞課');
      const spy = vi.fn();
      fixture.componentInstance.navigateSessions.subscribe(spy);
      btn.click();
      expect(spy).toHaveBeenCalledTimes(1);

      fixture.componentRef.setInput('cls', makeClass());
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('[data-part=conflict]')).toBeNull();
    });

    it('E6 沒有未來的課堂：「沒有未來的課堂 · 產生課堂」', async () => {
      await setup(
        makeClass({
          isActive: true,
          scheduleCount: 1,
          hasUpcomingSessions: false,
          upcomingCancelledCount: 0,
        }),
      );
      expect(fixture.nativeElement.querySelector('[data-part=generate]').textContent).toContain(
        '沒有未來的課堂 · 產生課堂',
      );
    });

    it('E8 未來的課堂沒排老師：「{n} 堂沒排老師」', async () => {
      await setup(makeClass({ isActive: true, scheduleCount: 1, upcomingUnassignedCount: 3 }));
      expect(text()).toContain('3 堂沒排老師');
    });
  });
});
