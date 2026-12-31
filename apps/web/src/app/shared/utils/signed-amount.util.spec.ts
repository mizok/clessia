import { signedAmount } from './signed-amount.util';

describe('signedAmount', () => {
  it.each([
    [3600, '3,600'],
    [-3600, '−3,600'],
    [-1234567, '−1,234,567'],
    [-65, '−65'],
    [0, '0'],
  ])('%d 寫成 %s', (n, text) => expect(signedAmount(n)).toBe(text));
});
