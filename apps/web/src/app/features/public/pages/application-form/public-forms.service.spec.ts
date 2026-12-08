import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import { PublicFormsService } from './public-forms.service';

describe('PublicFormsService.catalog（每次都重抓，擁有者 12-08）', () => {
  function setup() {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    const http = TestBed.inject(HttpTestingController);
    const reqs = () => http.match((r) => r.url.endsWith('/api/public/catalog'));
    return { api: TestBed.inject(PublicFormsService), reqs };
  }

  it('呼叫兩次就打兩次：不共用快取（名額、開放試聽要是現在的）', () => {
    const { api, reqs } = setup();
    void api.catalog();
    void api.catalog();
    expect(reqs().length).toBe(2);
  });
});
