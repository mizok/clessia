import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';

import { ImageUploadFieldComponent } from './image-upload-field.component';

/** #2695：分校門口照、課程封面共用的圖片欄 */
function setup(url: string | null) {
  TestBed.configureTestingModule({
    imports: [ImageUploadFieldComponent],
    providers: [provideHttpClient(), provideHttpClientTesting()],
  });
  const fixture = TestBed.createComponent(ImageUploadFieldComponent);
  fixture.componentRef.setInput('label', '門口照片');
  fixture.componentRef.setInput('endpoint', '/api/campuses/cp-1/photo');
  fixture.componentRef.setInput('hint', '家長報名完成時看得到');
  fixture.componentRef.setInput('url', url);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const http = TestBed.inject(HttpTestingController);
  const buttons = () => [...el.querySelectorAll('button')].map((b) => b.textContent!.trim());
  const button = (text: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent!.trim() === text)!;
  const pick = (name = 'a.png') => {
    const input = el.querySelector('input[type=file]') as HTMLInputElement;
    const file = new File([new Uint8Array([1])], name, { type: 'image/png' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    return file;
  };
  const urlNow = () => fixture.componentInstance.url();
  return { fixture, el, http, buttons, button, pick, urlNow };
}

describe('ImageUploadFieldComponent', () => {
  afterEach(() => TestBed.inject(HttpTestingController).verify());

  it('沒圖：灰框寫「還沒有照片」，只有「上傳」鈕，下面一行提示', () => {
    const { el, buttons } = setup(null);
    expect(el.querySelector('[data-part=empty]')?.textContent?.trim()).toBe('還沒有照片');
    expect(el.querySelector('img')).toBeNull();
    expect(buttons()).toEqual(['上傳']);
    expect(el.textContent).toContain('家長報名完成時看得到');
  });

  it('有圖：顯示縮圖，鈕是「換一張」「移除」', () => {
    const { el, buttons } = setup('http://sb/a.jpg');
    expect(el.querySelector('img')?.getAttribute('src')).toBe('http://sb/a.jpg');
    expect(el.querySelector('[data-part=empty]')).toBeNull();
    expect(buttons()).toEqual(['換一張', '移除']);
  });

  it('選檔 → PUT FormData 到端點；上傳中鈕鎖住寫「上傳中…」；成功換成新圖', () => {
    const t = setup(null);
    const file = t.pick();
    const req = t.http.expectOne('/api/campuses/cp-1/photo');
    expect(req.request.method).toBe('PUT');
    expect((req.request.body as FormData).get('file')).toBe(file);
    expect(t.button('上傳中…').disabled).toBe(true);

    req.flush({ data: { url: 'http://sb/new.png' } });
    t.fixture.detectChanges();
    expect(t.urlNow()).toBe('http://sb/new.png');
    expect(t.el.querySelector('img')?.getAttribute('src')).toBe('http://sb/new.png');
    expect(t.buttons()).toEqual(['換一張', '移除']);
  });

  it('換一張失敗（422）：顯示 API 原句，舊圖還在', () => {
    const t = setup('http://sb/old.jpg');
    t.pick('a.gif');
    t.http
      .expectOne('/api/campuses/cp-1/photo')
      .flush(
        { error: '只收 PNG／JPG，5 MB 以內', code: 'INVALID_IMAGE' },
        { status: 422, statusText: 'Unprocessable' },
      );
    t.fixture.detectChanges();
    expect(t.el.querySelector('[role=alert]')?.textContent?.trim()).toBe(
      '只收 PNG／JPG，5 MB 以內',
    );
    expect(t.urlNow()).toBe('http://sb/old.jpg');
    expect(t.el.querySelector('img')?.getAttribute('src')).toBe('http://sb/old.jpg');
    expect(t.buttons()).toEqual(['換一張', '移除']);
  });

  it('其他錯誤（500）：不外露技術訊息，寫「沒有上傳成功，請再試一次」', () => {
    const t = setup(null);
    t.pick();
    t.http
      .expectOne('/api/campuses/cp-1/photo')
      .flush({ error: 'stack trace…' }, { status: 500, statusText: 'err' });
    t.fixture.detectChanges();
    expect(t.el.querySelector('[role=alert]')?.textContent?.trim()).toBe(
      '沒有上傳成功，請再試一次',
    );
    expect(t.urlNow()).toBeNull();
  });

  it('移除 → DELETE 端點，回到沒圖', () => {
    const t = setup('http://sb/old.jpg');
    t.button('移除').click();
    t.fixture.detectChanges();
    const req = t.http.expectOne('/api/campuses/cp-1/photo');
    expect(req.request.method).toBe('DELETE');
    expect(t.button('移除中…').disabled).toBe(true);
    req.flush({ data: { url: null } });
    t.fixture.detectChanges();
    expect(t.urlNow()).toBeNull();
    expect(t.el.querySelector('[data-part=empty]')).not.toBeNull();
    expect(t.buttons()).toEqual(['上傳']);
  });
});
