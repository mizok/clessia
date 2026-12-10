import { describe, it, expect } from 'vitest';
import { SETUP_STEPS, toProgress } from './setup-progress';

const allDone = Object.fromEntries(SETUP_STEPS.map((k) => [k, true])) as Record<
  (typeof SETUP_STEPS)[number],
  boolean
>;

describe('建置進度的完成判斷', () => {
  it('八步照順序：分校 → … → 第一筆報名', () => {
    expect(toProgress(allDone, []).steps.map((s) => s.key)).toEqual([
      'campuses',
      'courses',
      'classes',
      'feeTemplates',
      'schools',
      'staff',
      'students',
      'enrollments',
    ]);
  });

  it('每步都有資料＝完成', () => {
    expect(toProgress(allDone, []).complete).toBe(true);
  });

  it('學校、人員沒建但略過了，也算完成', () => {
    const p = toProgress({ ...allDone, schools: false, staff: false }, ['schools', 'staff']);
    expect(p.complete).toBe(true);
    expect(p.steps.filter((s) => s.skipped).map((s) => s.key)).toEqual(['schools', 'staff']);
  });

  it('少一步沒建也沒略過＝未完成', () => {
    expect(toProgress({ ...allDone, enrollments: false }, []).complete).toBe(false);
    expect(toProgress({ ...allDone, schools: false }, []).complete).toBe(false);
  });

  it('已經建了又在略過清單上：只算完成，不顯示略過', () => {
    const step = toProgress(allDone, ['schools']).steps.find((s) => s.key === 'schools');
    expect(step).toEqual({ key: 'schools', done: true, skipped: false });
  });
});
