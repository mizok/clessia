import { Component, ElementRef, afterNextRender, input, output, viewChild } from '@angular/core';
import type { SameNameList, SameNameStudent } from '@core/students.service';
import { gradeSchoolText, studentCode } from '@shared/utils/student-identity.util';

/** 從 HTTP 錯誤拿出同名名單（後端 409 `SAME_NAME_STUDENTS`）；不是就 null */
export function sameNameListOf(err: unknown): SameNameList | null {
  const body = (err as { error?: { code?: string } & Partial<SameNameList> } | null)?.error;
  if (body?.code !== 'SAME_NAME_STUDENTS' || !Array.isArray(body.students)) return null;
  return { students: body.students, hiddenElsewhere: !!body.hiddenElsewhere };
}

/** 一位同名學生的認人資料：「國二 · 景美國中 · 生日 2012/3/4 · 家長 陳美玲 · 編號 3F2A」 */
export function sameNameMeta(s: SameNameStudent): string {
  const [y, m, d] = (s.birthday ?? '').split('-');
  return [
    gradeSchoolText(s.grade, s.schoolName),
    s.birthday ? `生日 ${y}/${Number(m)}/${Number(d)}` : '',
    s.parentNames.length ? `家長 ${s.parentNames.join('、')}` : '',
    `編號 ${studentCode(s.studentId)}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * 新增前先問（#3762）：要新增的學生跟系統裡的同名，請人認一下是不是同一位。
 * 新增學生、家長表單（含申請轉入）、Excel 匯入三處共用；選了什麼由呼叫端帶著重送。
 */
@Component({
  selector: 'app-same-name-confirm',
  standalone: true,
  // 表單是兩欄格線：整塊橫跨
  host: { class: 'col-span-full block' },
  template: `
    <div
      class="col-span-full flex flex-col gap-3 rounded-md bg-zinc-100 p-4"
      role="group"
      [attr.aria-label]="'同名的學生：' + name()"
    >
      <!-- 表單收起來、只留這個問題時焦點移到這裡（#3762 討論席） -->
      <h3 #heading tabindex="-1" class="m-0 text-base font-normal text-zinc-900 focus:outline-none">
        @if (list().students.length) {
          系統裡已經有叫「<b>{{ name() }}</b
          >」的學生。請看看是不是同一位：
        } @else {
          別的分校有叫「<b>{{ name() }}</b
          >」的學生。
        }
      </h3>
      @if (list().students.length) {
        <ul class="m-0 flex list-none flex-col gap-2 p-0">
          @for (s of list().students; track s.studentId) {
            <li
              class="flex flex-wrap items-center gap-3 rounded-md border border-solid border-zinc-200 bg-white p-3"
            >
              <div class="flex min-w-0 flex-1 flex-col gap-1">
                <span class="text-md font-semibold text-zinc-900">
                  {{ s.name }}
                  @if (!s.isActive) {
                    <span
                      class="ml-1 rounded-sm whitespace-nowrap bg-zinc-200 px-1.5 py-0.5 text-sm font-normal text-zinc-700"
                      >已停用</span
                    >
                  }
                </span>
                <span class="text-sm text-zinc-700">{{ meta(s) }}</span>
                @if (!s.isActive) {
                  <span class="text-sm text-zinc-700">
                    {{
                      blocksInactive()
                        ? '要報名或試聽的話，請先到學生頁恢復他。'
                        : '要恢復的話，請到學生頁。'
                    }}
                  </span>
                }
              </div>
              @if (s.isActive || !blocksInactive()) {
                <button
                  type="button"
                  class="inline-flex h-11 min-h-11 cursor-pointer items-center justify-center rounded-md border border-solid border-zinc-300 bg-white px-4 text-md font-semibold whitespace-nowrap text-zinc-900 hover:border-zinc-400 hover:bg-zinc-50 aria-disabled:opacity-55 wide:h-9"
                  [attr.aria-disabled]="busy()"
                  [attr.aria-label]="'就是這位：' + meta(s)"
                  (click)="!busy() && pick.emit(s.studentId)"
                >
                  就是這位
                </button>
              }
            </li>
          }
        </ul>
        @if (linksParent()) {
          <p class="m-0 text-sm text-zinc-700">
            加入以後，這位家長會看得到他的出缺席、成績和帳單。
          </p>
        }
      }
      @if (list().hiddenElsewhere) {
        <p class="m-0 text-sm text-zinc-700">
          {{
            list().students.length
              ? '別的分校也有同名的學生，請先請總管理者確認是不是同一位。'
              : '請先問總管理者，這是不是同一位學生。不是的話，可以照樣新增。'
          }}
        </p>
      }
      <div class="flex flex-wrap justify-end gap-2">
        <button
          type="button"
          class="inline-flex h-11 min-h-11 cursor-pointer items-center justify-center rounded-md border border-solid border-zinc-300 bg-white px-4 text-md font-semibold whitespace-nowrap text-zinc-900 hover:border-zinc-400 hover:bg-zinc-50 aria-disabled:opacity-55 wide:h-9"
          [attr.aria-disabled]="busy()"
          (click)="!busy() && createNew.emit()"
        >
          是另一位，照樣新增
        </button>
      </div>
    </div>
  `,
})
export class SameNameConfirmComponent {
  /** 這次要新增的姓名 */
  readonly name = input.required<string>();
  readonly list = input.required<SameNameList>();
  /** 選「就是這位」會把家長掛上去 → 講清楚家長看得到什麼 */
  readonly linksParent = input(false);
  /** 這次要報名或試聽：停用的學生不能直接選（要先恢復） */
  readonly blocksInactive = input(false);
  readonly busy = input(false);
  /** 表單收起來、只留這個問題時：出現就把焦點移到問題（匯入一次好幾列，不搶） */
  readonly autoFocus = input(false);

  readonly pick = output<string>();
  readonly createNew = output<void>();

  protected readonly meta = sameNameMeta;
  private readonly heading = viewChild.required<ElementRef<HTMLElement>>('heading');

  constructor() {
    afterNextRender(() => {
      if (this.autoFocus()) this.heading().nativeElement.focus();
    });
  }
}
