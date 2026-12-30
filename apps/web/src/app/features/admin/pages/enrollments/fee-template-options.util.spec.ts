import type { BillingCalendar } from '@core/billing-calendars.service';
import type { FeeTemplate } from '@core/fee-templates.service';
import {
  batchInvoicedText,
  feeTemplateOptions,
  lastUsedTemplate,
} from './fee-template-options.util';

const tpl = (id: string, calendarId: string | null, amount: number) =>
  ({ id, name: id, billingMode: 'period', calendarId, amount }) as FeeTemplate;
const cal = (id: string, name: string) => ({ id, name }) as BillingCalendar;

describe('fee-template-options.util（期制）', () => {
  it('期繳方案依期制排在一起、同期制內依金額；輸入順序打散也一樣', () => {
    const calendars = [cal('a', '國中部學期制'), cal('b', '會考衝刺制')];
    const templates = [
      tpl('衝刺大', 'b', 9000),
      tpl('學期大', 'a', 20000),
      tpl('衝刺小', 'b', 5000),
      tpl('學期小', 'a', 15000),
    ];
    expect(feeTemplateOptions(templates, calendars, 'period', String).map((o) => o.value)).toEqual([
      '學期小',
      '學期大',
      '衝刺小',
      '衝刺大',
    ]);
  });

  it('上次的方案＝列表裡最前面（最新）那筆有方案、方案還在的報名', () => {
    const templates = [tpl('新', 'a', 1), tpl('舊', 'a', 1)];
    const history = [
      { feeTemplateId: null },
      { feeTemplateId: '停用了' },
      { feeTemplateId: '新' },
      { feeTemplateId: '舊' },
    ];
    expect(lastUsedTemplate(history, templates)?.id).toBe('新');
    expect(lastUsedTemplate([], templates)).toBeNull();
  });
});

it('批次報名的結果：整批不收費寫已繳清，其餘寫收到錢才正式（#3592）', () => {
  expect(batchInvoicedText(3, 0)).toBe('開了 3 張 0 元的帳單，已繳清');
  expect(batchInvoicedText(3, 9300)).toBe('開了 3 張帳單，合計 NT$9,300，收到錢才正式');
});
