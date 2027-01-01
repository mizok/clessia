import { TestBed } from '@angular/core/testing';
import type { SameNameList, SameNameStudent } from '@core/students.service';

import {
  SameNameConfirmComponent,
  sameNameListOf,
  sameNameMeta,
} from './same-name-confirm.component';

const wang = (over: Partial<SameNameStudent> = {}): SameNameStudent => ({
  studentId: '3f2a0000-0000-4000-8000-00000000ab12',
  name: '王小明',
  grade: 'J2',
  schoolName: '景美國中',
  parentNames: ['陳美玲'],
  birthday: '2012-03-04',
  isActive: true,
  ...over,
});

describe('同名確認（#3762）', () => {
  it('認人資料：年級 · 學校 · 生日（月日不補零）· 家長 · 編號；沒填的整段不寫', () => {
    expect(sameNameMeta(wang())).toBe('國二 · 景美國中 · 生日 2012/3/4 · 家長 陳美玲 · 編號 AB12');
    expect(sameNameMeta(wang({ schoolName: null, birthday: null, parentNames: [] }))).toBe(
      '國二 · 編號 AB12',
    );
    expect(sameNameMeta(wang({ parentNames: ['陳美玲', '王大明'] }))).toContain(
      '家長 陳美玲、王大明',
    );
  });

  it('只認後端 409 SAME_NAME_STUDENTS 帶的名單', () => {
    expect(
      sameNameListOf({
        error: { code: 'SAME_NAME_STUDENTS', students: [wang()], hiddenElsewhere: true },
      }),
    ).toEqual({ students: [wang()], hiddenElsewhere: true });
    expect(sameNameListOf({ error: { code: 'DUPLICATE_EMAIL' } })).toBeNull();
    expect(sameNameListOf(null)).toBeNull();
  });

  const render = (list: SameNameList, inputs: Record<string, unknown> = {}) => {
    const fixture = TestBed.createComponent(SameNameConfirmComponent);
    fixture.componentRef.setInput('name', '王小明');
    fixture.componentRef.setInput('list', list);
    for (const [k, v] of Object.entries(inputs)) fixture.componentRef.setInput(k, v);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const buttons = () => [...el.querySelectorAll('button')];
    return { fixture, el, buttons };
  };

  it('列出每一位，按「就是這位」送出那位的 id；「是另一位」另外一顆', () => {
    const other = wang({ studentId: '00000000-0000-4000-8000-0000000000c3', schoolName: null });
    const { fixture, el, buttons } = render({ students: [wang(), other], hiddenElsewhere: false });
    const picked: string[] = [];
    let created = 0;
    fixture.componentInstance.pick.subscribe((id) => picked.push(id));
    fixture.componentInstance.createNew.subscribe(() => created++);

    expect(el.textContent).toContain('系統裡已經有叫「王小明」的學生');
    const mine = buttons().filter((b) => b.textContent?.trim() === '就是這位');
    expect(mine).toHaveLength(2);
    mine[1]!.click();
    expect(picked).toEqual([other.studentId]);
    buttons()
      .find((b) => b.textContent?.includes('是另一位，照樣新增'))!
      .click();
    expect(created).toBe(1);
    expect(el.textContent).not.toContain('這位家長會看得到');
  });

  it('會掛家長時講清楚家長看得到什麼', () => {
    const { el } = render({ students: [wang()], hiddenElsewhere: false }, { linksParent: true });
    expect(el.textContent).toContain('加入以後，這位家長會看得到他的出缺席、成績和帳單。');
  });

  it('停用的學生：標「已停用」；要報名或試聽時不能直接選，請先恢復', () => {
    const list = { students: [wang({ isActive: false })], hiddenElsewhere: false };
    const plain = render(list);
    expect(plain.el.textContent).toContain('已停用');
    expect(plain.el.textContent).toContain('要恢復的話，請到學生頁。');
    expect(plain.buttons().some((b) => b.textContent?.trim() === '就是這位')).toBe(true);

    const blocked = render(list, { blocksInactive: true });
    expect(blocked.el.textContent).toContain('要報名或試聽的話，請先到學生頁恢復他。');
    expect(blocked.buttons().some((b) => b.textContent?.trim() === '就是這位')).toBe(false);
  });

  it('只有別的分校有同名：不列人，請總管理者確認，還是可以照樣新增', () => {
    const { el, buttons } = render({ students: [], hiddenElsewhere: true });
    expect(el.querySelector('h3')!.textContent).toContain('別的分校有叫「王小明」的學生。');
    expect(el.textContent).toContain('請先問總管理者，這是不是同一位學生。不是的話，可以照樣新增。');
    expect(el.textContent).not.toContain('系統裡已經有叫');
    expect(buttons().map((b) => b.textContent?.trim())).toEqual(['是另一位，照樣新增']);
  });

  it('有看得到的人又有別校同名：列人，再補一句別校也有', () => {
    const { el } = render({ students: [wang()], hiddenElsewhere: true });
    expect(el.textContent).toContain('別的分校也有同名的學生，請先請總管理者確認是不是同一位。');
  });

  it('「就是這位」是白底有框，不是主要按鈕的橘色（不要好幾顆橘色）', () => {
    const { buttons } = render({
      students: [wang(), wang({ studentId: 'x' })],
      hiddenElsewhere: false,
    });
    for (const b of buttons()) expect(b.className).not.toContain('bg-accent');
  });

  it('autoFocus：出現就把焦點移到問題；匯入（不帶）不搶焦點', () => {
    const mount = (autoFocus: boolean) => {
      const fixture = TestBed.createComponent(SameNameConfirmComponent);
      document.body.appendChild(fixture.nativeElement);
      fixture.componentRef.setInput('name', '王小明');
      fixture.componentRef.setInput('list', { students: [wang()], hiddenElsewhere: false });
      fixture.componentRef.setInput('autoFocus', autoFocus);
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      const focused = document.activeElement === el.querySelector('h3');
      el.remove();
      return focused;
    };
    expect(mount(true)).toBe(true);
    expect(mount(false)).toBe(false);
  });

  it('送出中按了不算', () => {
    const { fixture, buttons } = render(
      { students: [wang()], hiddenElsewhere: false },
      { busy: true },
    );
    const picked: string[] = [];
    fixture.componentInstance.pick.subscribe((id) => picked.push(id));
    buttons()[0]!.click();
    expect(picked).toEqual([]);
  });
});
