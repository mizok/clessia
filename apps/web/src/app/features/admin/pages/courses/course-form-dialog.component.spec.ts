import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef, DialogService } from 'primeng/dynamicdialog';
import { of } from 'rxjs';
import { vi } from 'vitest';

import { OverlayContainerService } from '@core/overlay-container.service';
import { CoursesService } from '@core/courses.service';
import { SubjectManagerComponent } from '@shared/components/subject-manager/subject-manager.component';
import { CourseFormDialogComponent } from './course-form-dialog.component';

describe('CourseFormDialogComponent', () => {
  let fixture: ComponentFixture<CourseFormDialogComponent>;
  let component: CourseFormDialogComponent;
  const dialogOpenMock = vi.fn(() => ({ onClose: of(undefined) }));
  const coursesServiceMock = {
    create: vi.fn(() => of({ data: { id: 'course-1' } })),
    update: vi.fn(() => of({ data: { id: 'course-1' }, cancelledFutureSessions: 0 })),
  };
  const messageServiceMock = {
    add: vi.fn(),
  };
  const dialogRefMock = {
    close: vi.fn(),
  };

  beforeEach(async () => {
    coursesServiceMock.create.mockClear();
    coursesServiceMock.update.mockClear();
    messageServiceMock.add.mockClear();
    dialogRefMock.close.mockClear();
    dialogOpenMock.mockClear();

    await TestBed.configureTestingModule({
      imports: [CourseFormDialogComponent],
      providers: [
        { provide: CoursesService, useValue: coursesServiceMock },
        { provide: MessageService, useValue: messageServiceMock },
        { provide: DynamicDialogRef, useValue: dialogRefMock },
        { provide: DialogService, useValue: { open: dialogOpenMock } },
        {
          provide: OverlayContainerService,
          useValue: {
            getContainer: () => 'body',
          },
        },
        {
          provide: DynamicDialogConfig,
          useValue: {
            data: {
              course: null,
              campuses: [{ id: 'campus-1', name: '示範分校', isActive: true }],
              subjects: [{ id: 'subject-1', name: '國文', sortOrder: 0 }],
            },
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(CourseFormDialogComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('blocks save when grade levels are empty', () => {
    (
      component as unknown as {
        formData: { set: (value: unknown) => void };
        save: () => void;
      }
    ).formData.set({
      campusId: 'campus-1',
      name: '國文先修班',
      subjectId: 'subject-1',
      description: '',
      isActive: true,
      gradeLevels: [],
      deactivateMode: 'keep_sessions',
    });

    (component as unknown as { save: () => void }).save();

    expect(coursesServiceMock.create).not.toHaveBeenCalled();
    // A6 `.fdlg__why`：不跳 toast，動作列左邊寫還差什麼
    expect((component as unknown as { missingHint: () => string | null }).missingHint()).toBe(
      '還沒填：適合年級',
    );
  });

  it('新增時科目先空著，狀態選「停用」會帶 isActive: false 建立（A6 .fdlg__opt）', () => {
    const el: HTMLElement = fixture.nativeElement;
    expect((component as unknown as { missingHint: () => string | null }).missingHint()).toContain(
      '科目',
    );

    const off = [...el.querySelectorAll<HTMLLabelElement>('[role=radiogroup] label')].find(
      (l) => l.textContent?.trim() === '停用',
    );
    off!.querySelector('input')!.click();
    (
      component as unknown as { formData: { update: (fn: (f: object) => object) => void } }
    ).formData.update((f) => ({
      ...f,
      subjectId: 'subject-1',
      name: '國文先修班',
      gradeLevels: ['J1'],
    }));
    (component as unknown as { save: () => void }).save();

    expect(coursesServiceMock.create).toHaveBeenCalledWith(
      expect.objectContaining({ subjectId: 'subject-1', isActive: false }),
    );
  });

  describe('送出只走 form 的 submit 一條路（送出鈕在殼的底部列、form 外，dialog-frame.md）', () => {
    function filled() {
      (
        component as unknown as { formData: { update: (fn: (f: object) => object) => void } }
      ).formData.update((f) => ({
        ...f,
        subjectId: 'subject-1',
        name: '國文先修班',
        gradeLevels: ['J1'],
      }));
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      // 數 save 而不是 create：save 進去就設 loading，第二次會被擋掉，數 create 看不出「點一次送兩次」
      const save = vi.spyOn(component as unknown as { save: () => void }, 'save');
      return {
        save,
        form: el.querySelector<HTMLFormElement>('form#course-form')!,
        submit: el.querySelector<HTMLButtonElement>('button[type="submit"][form="course-form"]')!,
      };
    }

    it('點底部的「建立課程」：送一次', () => {
      const { save, submit } = filled();
      submit.click();
      expect(save).toHaveBeenCalledTimes(1);
      expect(coursesServiceMock.create).toHaveBeenCalledTimes(1);
    });

    it('欄位按 Enter（form submit）：送一次', () => {
      const { save, form } = filled();
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      expect(save).toHaveBeenCalledTimes(1);
      expect(coursesServiceMock.create).toHaveBeenCalledTimes(1);
    });
  });

  it('opens subject manager with the overlay container', () => {
    (component as unknown as { openSubjectManager: () => void }).openSubjectManager();

    expect(dialogOpenMock).toHaveBeenCalledWith(
      SubjectManagerComponent,
      expect.objectContaining({
        appendTo: 'body',
      }),
    );
  });
});

/** #2695：課程封面。新增時沒有 id，編輯才有上傳框；傳過封面後取消／ESC 都要讓列表重讀 */
describe('CourseFormDialogComponent —— 課程封面（#2695）', () => {
  const COURSE = {
    id: 'course-1',
    orgId: 'org-1',
    campusId: 'campus-1',
    name: '國中數學',
    subjectId: 'subject-1',
    subjectName: '數學',
    description: null,
    isActive: true,
    gradeLevels: ['J1'],
    coverUrl: null,
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  };

  function setup(course: typeof COURSE | null) {
    const close = vi.fn();
    const onCoverChanged = vi.fn();
    TestBed.configureTestingModule({
      imports: [CourseFormDialogComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: CoursesService,
          useValue: { coverEndpoint: (id: string) => `/api/courses/${id}/cover` },
        },
        { provide: MessageService, useValue: { add: vi.fn() } },
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: DialogService, useValue: { open: vi.fn() } },
        { provide: OverlayContainerService, useValue: { getContainer: () => 'body' } },
        {
          provide: DynamicDialogConfig,
          useValue: {
            data: {
              course,
              campuses: [{ id: 'campus-1', name: '示範分校', isActive: true }],
              subjects: [{ id: 'subject-1', name: '數學', sortOrder: 0 }],
              onCoverChanged,
            },
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(CourseFormDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const upload = () => {
      const input = el.querySelector('input[type=file]') as HTMLInputElement;
      Object.defineProperty(input, 'files', {
        value: [new File([new Uint8Array([1])], 'a.png', { type: 'image/png' })],
      });
      input.dispatchEvent(new Event('change'));
      TestBed.inject(HttpTestingController)
        .expectOne('/api/courses/course-1/cover')
        .flush({ data: { url: 'http://sb/cover.png' } });
      fixture.detectChanges();
    };
    const cancel = () => (fixture.componentInstance as unknown as { cancel: () => void }).cancel();
    return { el, close, onCoverChanged, upload, cancel };
  }

  it('新增：沒有上傳框，只有一行「建立之後就能上傳照片」', () => {
    const { el } = setup(null);
    expect(el.querySelector('app-image-upload-field')).toBeNull();
    expect(el.querySelector('[data-part=cover-later]')?.textContent?.trim()).toBe(
      '建立之後就能上傳照片',
    );
  });

  it('傳過封面後按取消：關窗帶出有新封面的課程；也通知了開啟方（ESC 那條路）', () => {
    const { el, close, onCoverChanged, upload, cancel } = setup(COURSE);
    expect(el.querySelector('app-image-upload-field')?.textContent).toContain('課程封面');
    upload();
    expect(onCoverChanged).toHaveBeenCalledTimes(1);
    cancel();
    expect(close).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'course-1', coverUrl: 'http://sb/cover.png' }),
    );
  });

  it('沒動封面就取消：關窗不帶東西（不重讀）', () => {
    const { close, onCoverChanged, cancel } = setup(COURSE);
    cancel();
    expect(close).toHaveBeenCalledWith(undefined);
    expect(onCoverChanged).not.toHaveBeenCalled();
  });
});
