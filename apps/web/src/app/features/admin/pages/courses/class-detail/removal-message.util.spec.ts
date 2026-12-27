import { describe, expect, it } from 'vitest';

import { removalMealNotes } from './removal-message.util';

const meals = (days: number, invoiceId: string | null = null) =>
  Array.from({ length: days }, (_, i) => ({
    date: `2027-01-0${i + 1}`,
    unitPrice: 80,
    today: false,
    invoiceId,
    campusNames: [] as string[],
  }));

describe('之後的餐怎麼寫（#3494）', () => {
  it('五天以內逐天列，超過就寫頭尾和共幾天', () => {
    expect(removalMealNotes(meals(5))).toEqual([
      '之後沒有課的餐一起取消：1/1、1/2、1/3、1/4、1/5（400 元）。',
    ]);
    expect(removalMealNotes(meals(6))).toEqual([
      '之後沒有課的餐一起取消：1/1 到 1/6 共 6 天（480 元）。',
    ]);
  });

  it('有開進帳單的才寫會扣掉；都沒開就不寫', () => {
    expect(removalMealNotes(meals(1, 'i1'))[0]).toContain('已經開進帳單的會扣掉');
    expect(removalMealNotes(meals(1))[0]).not.toContain('帳單');
  });

  it('別校還有課的留著：寫哪天、哪校、到哪裡取消；不算進取消的金額（#3468）', () => {
    const [a, b, c, d] = meals(4);
    const far = { campusNames: ['中和分校'] };
    expect(removalMealNotes([a!, { ...b!, ...far }, { ...c!, ...far }])).toEqual([
      '之後沒有課的餐一起取消：1/1（80 元）。',
      '1/2、1/3的餐留著，那幾天中和分校還有課。不要的話到「餐費」頁取消。',
    ]);
    expect(removalMealNotes([{ ...d!, ...far, invoiceId: 'i1' }])).toEqual([
      '1/4的餐留著，那天中和分校還有課。已經開進帳單；到帳單退餐費會把那筆明天起的餐一次全退，不能只退這幾天。',
    ]);
  });
});
