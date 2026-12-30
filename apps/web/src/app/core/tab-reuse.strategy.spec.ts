import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Component, inject, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, RouteReuseStrategy, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { AuthService } from './auth.service';
import { NavigationService } from './navigation.service';
import { TabReuseStrategy, type TabLifecycle } from './tab-reuse.strategy';

let created = 0;
const destroyed: string[] = [];

/** 實作了 onTabResume 的分頁（opt-in）；建構時讀 queryParams，像儀表板／課表那樣 */
@Component({ selector: 'kept-tab', template: '<p>{{ q }}</p>' })
class KeptTab implements TabLifecycle {
  readonly id = ++created;
  readonly q = inject(ActivatedRoute).snapshot.queryParams['q'] ?? '';
  readonly resumed = vi.fn();
  onTabResume(): void {
    this.resumed();
  }
  ngOnDestroy(): void {
    destroyed.push(`kept#${this.id}`);
  }
}

/** 沒實作 onTabResume：照舊每次重建 */
@Component({ selector: 'plain-tab', template: '' })
class PlainTab {
  readonly id = ++created;
}

describe('TabReuseStrategy（#3192 底部列分頁常駐）', () => {
  const role = signal<'admin' | 'teacher' | null>('admin');
  const user = signal<{ id: string } | null>({ id: 'u1' });
  const bottom = signal([{ route: '/a/one' }, { route: '/a/two' }, { route: '/a/plain' }]);
  let wide = false;
  let harness: RouterTestingHarness;
  let strategy: TabReuseStrategy;

  beforeEach(async () => {
    created = 0;
    destroyed.length = 0;
    wide = false;
    role.set('admin');
    user.set({ id: 'u1' });
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: wide && q.includes('min-width') }));
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          {
            path: 'a',
            children: [
              { path: 'one', component: KeptTab },
              { path: 'two', component: KeptTab },
              { path: 'plain', component: PlainTab },
              { path: 'one/deep', component: KeptTab },
            ],
          },
        ]),
        { provide: RouteReuseStrategy, useExisting: TabReuseStrategy },
        { provide: AuthService, useValue: { user, activeRole: role } },
        { provide: NavigationService, useValue: { bottomItems: bottom } },
      ],
    });
    harness = await RouterTestingHarness.create();
    strategy = TestBed.inject(TabReuseStrategy);
  });

  afterEach(() => vi.unstubAllGlobals());

  const go = (url: string) => harness.navigateByUrl(url);

  it('底部列那幾頁離開時保留、回來接回同一個 instance', async () => {
    const first = (await go('/a/one')) as KeptTab;
    await go('/a/two');
    expect(strategy.peek('/a/one')).not.toBeNull();
    const back = (await go('/a/one')) as KeptTab;
    expect(back).toBe(first);
    expect(destroyed).toEqual([]);
  });

  it('peek：拿得到快取 instance 的 host element（預覽層用）；沒去過＝null', async () => {
    await go('/a/one');
    expect(strategy.peek('/a/two')).toBeNull();
    await go('/a/two');
    const peeked = strategy.peek('/a/one')!;
    expect(peeked.tagName.toLowerCase()).toBe('kept-tab');
    expect(peeked.isConnected).toBe(false);
  });

  it('沒實作 onTabResume 的頁不保留（opt-in）', async () => {
    const plain = (await go('/a/plain')) as PlainTab;
    await go('/a/one');
    expect(strategy.peek('/a/plain')).toBeNull();
    expect(((await go('/a/plain')) as PlainTab).id).not.toBe(plain.id);
  });

  it('不在底部列的頁（深層頁）不保留', async () => {
    const deep = (await go('/a/one/deep')) as KeptTab;
    await go('/a/two');
    expect(((await go('/a/one/deep')) as KeptTab).id).not.toBe(deep.id);
    expect(destroyed).toContain(`kept#${deep.id}`);
  });

  it('桌機寬度不保留（沒有底部列，行為跟以前一樣）', async () => {
    wide = true;
    const first = (await go('/a/one')) as KeptTab;
    await go('/a/two');
    expect(((await go('/a/one')) as KeptTab).id).not.toBe(first.id);
  });

  it('帶 query 深連結進來：快取銷毀、重建的頁讀到新的 queryParams', async () => {
    const first = (await go('/a/one')) as KeptTab;
    await go('/a/two');
    const deep = (await go('/a/one?q=overdue')) as KeptTab;
    expect(deep).not.toBe(first);
    expect(deep.q).toBe('overdue');
    expect(destroyed).toContain(`kept#${first.id}`);
  });

  it('?panel=（頁面自己開著的面板）不算深連結：接回同一個 instance；混著別的參數照舊重建（#3670）', async () => {
    const first = (await go('/a/one')) as KeptTab;
    await go('/a/two');
    expect(await go('/a/one?panel=roster')).toBe(first);
    await go('/a/two');
    expect(await go('/a/one?panel=roster&q=overdue')).not.toBe(first);
  });

  it('key 含角色：換角色後快取全部銷毀', async () => {
    const first = (await go('/a/one')) as KeptTab;
    await go('/a/two');
    role.set('teacher');
    const again = (await go('/a/one')) as KeptTab;
    expect(again).not.toBe(first);
    expect(destroyed).toContain(`kept#${first.id}`);
  });

  it('登出再登入（使用者變了）：快取清空', async () => {
    const first = (await go('/a/one')) as KeptTab;
    await go('/a/two');
    user.set(null);
    role.set(null);
    expect(strategy.peek('/a/one')).toBeNull();
    expect(destroyed).toContain(`kept#${first.id}`);
    user.set({ id: 'u1' });
    role.set('admin');
    expect(((await go('/a/one')) as KeptTab).id).not.toBe(first.id);
  });

  it('retrieveStoredRouteHandles 回報快取中的頁（router 清 lazy injector 時不清它們）', async () => {
    await go('/a/one');
    await go('/a/two');
    expect(strategy.retrieveStoredRouteHandles()).toHaveLength(1);
  });
});
