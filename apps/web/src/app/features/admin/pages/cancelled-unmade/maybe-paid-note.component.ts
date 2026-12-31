import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { UnmadeRecharge } from '@core/cancelled-unmade.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';

import { shortDay, yuan, type MaybePaid } from './cancelled-unmade.model';

/**
 * 開帳時沒收、之後另外補收過的（#3723，字照討論席定版）：系統認不出補收是哪一堂，把它寫出來給財務看。
 * 連結開新分頁：這頁填好的金額和勾選還沒存，離開就沒了。
 */
@Component({
  selector: 'app-maybe-paid-note',
  imports: [RouterLink],
  template: `
    <div
      class="flex flex-col gap-2 rounded-md bg-warning-50 p-4 text-base text-zinc-900"
      data-testid="maybe-paid"
    >
      <p class="m-0">{{ stopped() }}</p>
      @for (x of info().recharges; track $index) {
        <div>
          <p class="m-0">{{ line(x) }}</p>
          @if (refunded(x); as r) {
            <p class="m-0">{{ r }}</p>
          }
          @if (x.otherCampus; as campus) {
            <p class="m-0">開在{{ campus }}，請那邊的財務一起確認。</p>
          } @else {
            <a
              class="inline-flex min-h-11 items-center font-bold text-zinc-900 underline underline-offset-4 hover:text-zinc-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-400"
              target="_blank"
              [routerLink]="paymentsPath"
              [queryParams]="{ invoice: x.invoiceId }"
              >看補收那張</a
            >
          }
        </div>
      }
      <p class="m-0">{{ ask() }}</p>
    </div>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
})
export class MaybePaidNoteComponent {
  readonly info = input.required<MaybePaid>();
  /** 這次處理他幾堂：不只一堂時要寫是哪幾天 */
  readonly total = input.required<number>();
  /** 放在哪一頁：接下來要做的事不一樣 */
  readonly page = input.required<'refund' | 'keep'>();

  protected readonly paymentsPath = RoutesCatalog.ADMIN_PAYMENTS.absolutePath;

  private readonly which = computed(() => {
    const d = this.info().dates;
    if (this.total() === 1) return '這堂課';
    return d.length === 1
      ? `${shortDay(d[0]!)} 那堂課`
      : `${d.map(shortDay).join('、')} 這 ${d.length} 堂課`;
  });
  protected readonly stopped = computed(
    () => `${this.which()}在開帳時是停課的，那時沒有跟他收錢。`,
  );
  protected readonly ask = computed(() => {
    const r = this.info().recharges;
    const what = r.length === 1 ? `這 ${yuan(r[0]!.amount)}` : `這 ${r.length} 筆`;
    // 日期開頭的前面空一格
    const look = `請先看看${what}是不是${this.total() === 1 ? '' : ' '}${this.which()}的。`;
    if (this.page() === 'refund')
      return `${look}是的話，請在下面填要退多少。不是的話，這裡不用填，他會留在清單上，之後再選「不退，照收」就好。`;
    const pick = this.total() === 1 ? '這堂' : `的 ${this.info().dates.map(shortDay).join('、')} `;
    return `${look}不是的話，勾下面${pick}就好。是的話，這裡不要勾，他會留在清單上，之後再選「退錢」就好。`;
  });

  protected line(x: UnmadeRecharge): string {
    const unpaid = x.total > 0 && x.netPaid <= 0 ? '（還沒繳）' : '';
    const note = x.note ? `，說明寫「${x.note}」` : '';
    return `後來 ${shortDay(x.issuedAt)} 另外開了一張補收 ${yuan(x.amount)}${unpaid}${note}。`;
  }
  protected refunded(x: UnmadeRecharge): string | null {
    if (!x.refunds.length) return null;
    const each = x.refunds.map((r) => `${shortDay(r.date)} 停課退過他 ${yuan(r.amount)}`);
    return `這筆補收之後，已經因為 ${each.join('、')}。`;
  }
}
