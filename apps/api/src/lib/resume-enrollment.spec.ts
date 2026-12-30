import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..');

/** 停權只能從恢復的視窗改回正式：繞過去的話錯過的課沒人決定（#3455） */
describe('把報名改成正式的地方', () => {
  it('只有收款（只收待繳費）與恢復停權', () => {
    const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter(
      (f) =>
        f.endsWith('.ts') &&
        !/\.(spec|contract)\.ts$/.test(f) &&
        /update\s+(public\.)?enrollments[^;`]*?set\s+status = 'active'/i.test(
          readFileSync(join(SRC, f), 'utf8'),
        ),
    );
    expect(files.sort()).toEqual(['lib/record-payment.ts', 'lib/resume-enrollment.ts']);
  });
});
