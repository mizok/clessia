import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';

import { LIST_RETURN, ListReturnService, restoreListScroll } from './list-return.service';

const STUDENTS = '/admin/students';
const loaded = signal(false);

@Component({ selector: 'list-page', template: '' })
class ListPage {
  constructor() {
    restoreListScroll(() => loaded());
  }
}

describe('返回名單回到原位（#3551）', () => {
  describe('算不算返回', () => {
    let service: ListReturnService;
    let nav: { trigger: string; extras: { info?: unknown } };

    beforeEach(() => {
      nav = { trigger: 'imperative', extras: {} };
      TestBed.configureTestingModule({
        providers: [
          { provide: Router, useValue: { lastSuccessfulNavigation: () => nav } },
          ListReturnService,
        ],
      });
      service = TestBed.inject(ListReturnService);
    });
    /** 換一次頁，回傳新頁要從哪裡開始 */
    const go = (from: string, to: string, top = 0, how: 'link' | 'back' | 'pop' = 'link') => {
      nav = {
        trigger: how === 'pop' ? 'popstate' : 'imperative',
        extras: how === 'back' ? { info: LIST_RETURN } : {},
      };
      return service.topFor(from, to, top);
    };

    it.each(['/admin/students', '/admin/parents', '/admin/courses'])(
      '%s：按瀏覽器上一頁回來，接回離開時的位置',
      (list) => {
        expect(go(list, '/admin/sessions', 400)).toBe(0);
        expect(go('/admin/sessions', list, 90, 'pop')).toBe(400);
      },
    );

    it('其他頁按上一頁：從最上面', () => {
      go('/admin/payments', '/admin/students/a', 400);
      expect(go('/admin/students/a', '/admin/payments', 0, 'pop')).toBe(0);
    });

    it('詳情頁自己的返回：接回，中間換過人、進過編輯頁也算', () => {
      go(STUDENTS, `${STUDENTS}/a`, 400);
      go(`${STUDENTS}/a`, `${STUDENTS}/b`);
      go(`${STUDENTS}/b`, `${STUDENTS}/b/edit`);
      expect(go(`${STUDENTS}/b/edit`, STUDENTS, 0, 'back')).toBe(400);
    });

    it('在學生頁點選單的「學生」：從最上面', () => {
      go(STUDENTS, `${STUDENTS}/a`, 400);
      expect(go(`${STUDENTS}/a`, STUDENTS)).toBe(0);
    });

    it('從別處進到學生頁再按返回：不拿出之前那次的位置', () => {
      go(STUDENTS, '/admin/parents', 400);
      go('/admin/parents', `${STUDENTS}/a`, 200);
      expect(go(`${STUDENTS}/a`, STUDENTS, 0, 'back')).toBe(0);
      // 但按瀏覽器上一頁退回家長名單，回到家長名單的位置
      expect(go(`${STUDENTS}/a`, '/admin/parents', 0, 'pop')).toBe(200);
    });

    it('直接開網址進學生頁，再按返回：名單從最上面', () => {
      expect(go(`${STUDENTS}/a`, STUDENTS, 0, 'back')).toBe(0);
    });

    it('名字開頭一樣的路徑不算底下的頁', () => {
      go(STUDENTS, '/admin/students-archive', 400);
      expect(go('/admin/students-archive', STUDENTS, 0, 'back')).toBe(0);
    });

    it('再去一次：記最後那次離開的位置', () => {
      go(STUDENTS, `${STUDENTS}/a`, 400);
      go(`${STUDENTS}/a`, STUDENTS, 0, 'back');
      go(STUDENTS, `${STUDENTS}/b`, 700);
      expect(go(`${STUDENTS}/b`, STUDENTS, 0, 'back')).toBe(700);
    });

    it('外框重建（登出、換身分）就忘掉', () => {
      go(STUDENTS, `${STUDENTS}/a`, 400);
      service.clear();
      expect(go(`${STUDENTS}/a`, STUDENTS, 0, 'pop')).toBe(0);
    });
  });

  describe('等名單畫好才捲', () => {
    async function setup() {
      loaded.set(false);
      TestBed.configureTestingModule({ imports: [ListPage], providers: [provideRouter([])] });
      const main = document.createElement('main');
      document.body.append(main);
      const fixture = TestBed.createComponent(ListPage);
      main.append(fixture.nativeElement as HTMLElement);
      // jsdom 沒有版面：資料到之前內容不夠高，捲不下去
      let top = 0;
      Object.defineProperty(main, 'scrollTop', {
        get: () => top,
        set: (v: number) => {
          top = loaded() ? v : Math.min(v, 30);
        },
      });
      const service = TestBed.inject(ListReturnService);
      const settle = async () => {
        fixture.detectChanges();
        await fixture.whenStable();
      };
      return { main, service, settle };
    }
    afterEach(() => document.body.querySelector('main')?.remove());

    it('還沒畫好先停在最上面（不停在半路），畫好捲回去一次', async () => {
      const { main, service, settle } = await setup();
      service.apply(main, 400);
      await settle();
      expect(main.scrollTop).toBe(0);
      loaded.set(true);
      await settle();
      expect(main.scrollTop).toBe(400);

      // 之後重抓不再捲
      main.scrollTop = 50;
      loaded.set(false);
      await settle();
      loaded.set(true);
      await settle();
      expect(main.scrollTop).toBe(50);
    });

    it.each(['wheel', 'pointerdown', 'keydown'])(
      '等的時候使用者自己動了（%s）：不再捲',
      async (type) => {
        const { main, service, settle } = await setup();
        service.apply(main, 400);
        document.body.dispatchEvent(new Event(type, { bubbles: true }));
        loaded.set(true);
        await settle();
        expect(main.scrollTop).toBe(0);
      },
    );

    it('等的時候又換頁：不再捲', async () => {
      const { main, service, settle } = await setup();
      service.apply(main, 400);
      service.apply(main, 0);
      loaded.set(true);
      await settle();
      expect(main.scrollTop).toBe(0);
    });

    it('頁面還留著（手機學生名冊）：當下就在原位', async () => {
      const { main, service, settle } = await setup();
      loaded.set(true);
      await settle();
      service.apply(main, 400);
      expect(main.scrollTop).toBe(400);
    });
  });
});
