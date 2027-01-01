import { HttpClient } from '@angular/common/http';
import { Component, inject, input, model, signal } from '@angular/core';
import type { Observable } from 'rxjs';

/**
 * 表單裡的單張圖片欄（#2695：分校門口照、課程封面）。選了檔就立刻 PUT 到 `endpoint`
 * （multipart `file`），移除走 DELETE —— 不等表單送出，因為圖片是獨立端點。
 *
 * 只知道端點，不知道是分校還是課程。`url` 是 model：成功才換，**失敗時舊圖留著**
 * （API 保證失敗不動欄位，畫面也不能先清掉）。
 */
@Component({
  selector: 'app-image-upload-field',
  template: `
    <span class="mb-1 block text-md font-semibold text-zinc-700" [id]="labelId">{{ label() }}</span>
    <div class="flex items-center gap-3" role="group" [attr.aria-labelledby]="labelId">
      @if (url(); as src) {
        <img
          class="flex-none rounded-md border border-solid border-zinc-200 object-cover"
          [class]="aspect() === 'wide' ? 'aspect-video w-40' : 'size-16'"
          [src]="src"
          alt=""
          data-part="thumb"
        />
      } @else {
        <span
          class="flex flex-none flex-col items-center justify-center gap-1 rounded-md border border-dashed border-zinc-300 bg-zinc-50 text-sm text-zinc-600"
          [class]="aspect() === 'wide' ? 'aspect-video w-40' : 'size-16 text-center'"
          data-part="empty"
        >
          @if (aspect() === 'wide') {
            <i class="pi pi-image text-2xl text-zinc-500" aria-hidden="true"></i>
          }
          還沒有照片
        </span>
      }
      <div class="flex flex-wrap gap-2">
        <button
          type="button"
          class="inline-flex h-11 cursor-pointer items-center justify-center rounded-md border border-solid border-zinc-300 bg-white px-4 text-md font-semibold whitespace-nowrap text-zinc-900 hover:border-zinc-400 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50 wide:h-9"
          [disabled]="busy()"
          (click)="fileInput.click()"
        >
          {{ busy() === 'upload' ? '上傳中…' : url() ? '換一張' : '上傳' }}
        </button>
        @if (url()) {
          <button
            type="button"
            class="inline-flex h-11 cursor-pointer items-center justify-center rounded-md border border-solid border-zinc-300 bg-white px-4 text-md font-semibold whitespace-nowrap text-zinc-900 hover:border-zinc-400 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-50 wide:h-9"
            [disabled]="busy()"
            (click)="remove()"
          >
            {{ busy() === 'remove' ? '移除中…' : '移除' }}
          </button>
        }
      </div>
      <input
        #fileInput
        type="file"
        class="hidden"
        accept="image/png,image/jpeg"
        tabindex="-1"
        aria-hidden="true"
        (change)="picked($event)"
      />
    </div>
    @if (error()) {
      <p class="m-0 mt-1 text-sm text-error-700" role="alert">{{ error() }}</p>
    } @else if (hint()) {
      <p class="m-0 mt-1 text-sm text-zinc-600">{{ hint() }}</p>
    }
  `,
})
export class ImageUploadFieldComponent {
  private static seq = 0;
  private readonly http = inject(HttpClient);

  readonly label = input.required<string>();
  /** 完整端點（PUT 上傳、DELETE 移除），回 `{ data: { url } }` */
  readonly endpoint = input.required<string>();
  readonly hint = input<string>('');
  /** wide＝16:9（分校門口照）；square＝方形（課程封面） */
  readonly aspect = input<'wide' | 'square'>('square');
  readonly url = model<string | null>(null);

  protected readonly labelId = `image-upload-${++ImageUploadFieldComponent.seq}`;
  protected readonly busy = signal<'upload' | 'remove' | null>(null);
  protected readonly error = signal<string | null>(null);

  protected picked(event: Event): void {
    const el = event.target as HTMLInputElement;
    const file = el.files?.[0];
    el.value = ''; // 同一個檔再選一次也要觸發 change
    if (!file) return;
    const form = new FormData();
    form.append('file', file);
    this.run('upload', this.http.put<{ data: { url: string | null } }>(this.endpoint(), form));
  }

  protected remove(): void {
    this.run('remove', this.http.delete<{ data: { url: string | null } }>(this.endpoint()));
  }

  private run(
    kind: 'upload' | 'remove',
    request$: Observable<{ data: { url: string | null } }>,
  ): void {
    this.busy.set(kind);
    this.error.set(null);
    request$.subscribe({
      next: (res) => {
        this.busy.set(null);
        this.url.set(res.data.url);
      },
      error: (err: { status?: number; error?: { error?: string } }) => {
        this.busy.set(null);
        // 422 是 API 的人話（「只收 PNG／JPG，5 MB 以內」）；其他錯誤不外露技術訊息
        this.error.set(
          err.status === 422 && err.error?.error
            ? err.error.error
            : kind === 'upload'
              ? '沒有上傳成功，請再試一次'
              : '沒有移除成功，請再試一次',
        );
      },
    });
  }
}
