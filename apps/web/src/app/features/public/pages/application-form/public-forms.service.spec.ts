import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import { PublicFormsService } from './public-forms.service';

describe('PublicFormsService.catalog（同一次造訪共用一份，擁有者 12-04）', () => {
  function setup() {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    const http = TestBed.inject(HttpTestingController);
    const reqs = () => http.match((r) => r.url.endsWith('/api/public/catalog'));
    return { api: TestBed.inject(PublicFormsService), reqs };
  }

  it('殼層先抓、表單再要：只打一次，表單拿到同一份', async () => {
    const { api, reqs } = setup();
    const first = api.catalog();
    const second = api.catalog();
    const sent = reqs();
    expect(sent.length).toBe(1);
    sent[0].flush({ data: [], campuses: [] });
    expect(await second).toEqual(await first);
  });

  it('失敗不留：下一次（表單的「重新載入」）會重打', async () => {
    const { api, reqs } = setup();
    const failed = api.catalog();
    reqs()[0].error(new ProgressEvent('error'));
    await expect(failed).rejects.toBeTruthy();
    void api.catalog();
    expect(reqs().length).toBe(1);
  });
});
