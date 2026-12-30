import { Component, input } from '@angular/core';

import type { PrintHeader } from '@core/invoices.service';

/** 收據與退費證明共用的抬頭（#3506）：立案名稱、分校名址電話、立案證號。沒填的那行不出現 */
@Component({
  selector: 'app-print-header',
  template: `
    <div class="print-doc__header">
      <strong>{{ header().name }}</strong>
      <div>{{ place() }}</div>
      @if (header().licenseNo; as no) {
        <div>立案證號：{{ no }}</div>
      }
    </div>
  `,
})
export class PrintHeaderComponent {
  readonly header = input.required<PrintHeader>();

  protected place(): string {
    const { campusName, address, phone } = this.header();
    return [campusName, address, phone].filter(Boolean).join('　');
  }
}
