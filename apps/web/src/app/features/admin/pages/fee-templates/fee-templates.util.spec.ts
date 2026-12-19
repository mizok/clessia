import { amountUnit, inUseLabel, periodUsageLabel } from './fee-templates.util';

describe('fee-templates.util（#1314 F1／F4）', () => {
  it('inUseLabel：有引用寫「N 筆報名在用」，沒有引用寫「還沒有報名用它」', () => {
    expect(inUseLabel(3)).toBe('3 筆報名在用');
    expect(inUseLabel(1001)).toBe('1001 筆報名在用');
    expect(inUseLabel(0)).toBe('還沒有報名用它');
  });

  it('amountUnit：月繳／月、期繳／期、堂數包寫幾堂（#2945）', () => {
    expect(amountUnit('monthly', null)).toBe('／月');
    expect(amountUnit('period', null)).toBe('／期');
    expect(amountUnit('session_pack', 12)).toBe('／12 堂');
  });

  it('periodUsageLabel：有報名寫「在此期間」，沒有明講沒有；兩句都不提刪除', () => {
    expect(periodUsageLabel(2)).toBe('2 筆報名在此期間');
    expect(periodUsageLabel(0)).toBe('沒有報名在此期間');
    expect(periodUsageLabel(2) + periodUsageLabel(0)).not.toMatch(/刪|不能|無法/);
  });
});
