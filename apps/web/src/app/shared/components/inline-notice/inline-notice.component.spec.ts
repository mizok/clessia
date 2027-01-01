import { ComponentFixture, TestBed } from '@angular/core/testing';

import { InlineNoticeComponent } from './inline-notice.component';

describe('InlineNoticeComponent', () => {
  let component: InlineNoticeComponent;
  let fixture: ComponentFixture<InlineNoticeComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [InlineNoticeComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(InlineNoticeComponent);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  // 全站 32 個使用點沒有一個依賴這個預設值（都明寫 severity），改這個值對現有
  // 畫面零影響——這條測試釘住的是「忘記指定時」的失效方向：不夠醒目，不是假警報
  it('沒指定 severity 時預設是 info，不是 error', () => {
    fixture.detectChanges();
    const root = fixture.nativeElement.querySelector('.inline-notice');
    expect(root.classList).toContain('inline-notice--info');
    expect(root.classList).not.toContain('inline-notice--error');
  });

  // #3772（討論席 1/1）：只有 info 有圖示，讀螢幕時跳過；字還在，不靠圖示說話
  it.each([
    ['info', 1],
    ['error', 0],
    ['warning', 0],
    ['success', 0],
  ] as const)('%s：圖示 %i 個', (severity, count) => {
    fixture.componentRef.setInput('severity', severity);
    fixture.componentRef.setInput('detail', '請找有高級權限的人幫忙。');
    fixture.componentRef.setInput('dismissible', false);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelectorAll('i[aria-hidden="true"]')).toHaveLength(count);
    expect(el.textContent!.trim()).toBe('請找有高級權限的人幫忙。');
  });
});
