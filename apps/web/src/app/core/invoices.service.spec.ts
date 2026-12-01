import { INVOICE_STATUS_LABELS } from './invoices.service';

/** #2621 C-39：管理端與家長端同一組帳單狀態字（rules/ui-wording「帳單狀態」） */
describe('INVOICE_STATUS_LABELS', () => {
  it('待繳／部分繳／已繳清／已作廢；多退照舊（淨額 < 0 是退多了，不是收多了）', () => {
    expect(INVOICE_STATUS_LABELS).toEqual({
      unpaid: '待繳',
      partial: '部分繳',
      paid: '已繳清',
      void: '已作廢',
      overrefunded: '多退',
    });
  });
});
