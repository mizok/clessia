import { describe, expect, it } from 'vitest';

import { createMultiOrgDb } from '../test-utils/multi-org-db';
import { resolveInvoiceCampus } from './invoice-campus';

/** 手動開單算哪間分校（#3298）：明細的班 → 選的分校 → 只管一校 → 學生只在一校；都判斷不出來才要求選 */
const ORG = 'org-a';
const db = createMultiOrgDb({
  campuses: [
    { id: 'c1', org_id: ORG },
    { id: 'c2', org_id: ORG },
    { id: 'foreign', org_id: 'org-b' },
  ],
});
const campus = (campusId: string) => ({ campusId, campusName: `${campusId} 校` });

const resolve = (p: {
  requested?: string;
  scope?: string[] | null;
  items?: string[];
  student?: string[];
}) =>
  resolveInvoiceCampus(db.client as never, {
    orgId: ORG,
    scope: p.scope ?? null,
    requested: p.requested,
    itemCampuses: (p.items ?? []).map(campus),
    studentCampusIds: p.student ?? [],
  }).then((r) => (r.ok ? r.campusId : r.code));

describe('resolveInvoiceCampus', () => {
  it.each([
    ['明細的班決定，贏過學生在哪校', { items: ['c2'], student: ['c1'] }, 'c2'],
    ['明細跨兩校', { items: ['c1', 'c2'] }, 'INVOICE_CROSS_CAMPUS'],
    ['選的分校跟明細的班不同校', { requested: 'c1', items: ['c2'] }, 'INVOICE_CROSS_CAMPUS'],
    ['沒有班、有選', { requested: 'c2', student: ['c1'] }, 'c2'],
    ['選別 org 的分校', { requested: 'foreign' }, 'CAMPUS_NOT_FOUND'],
    ['選範圍外的分校', { requested: 'c2', scope: ['c1'] }, 'CAMPUS_NOT_FOUND'],
    ['只管一校的人，學生在兩校', { scope: ['c1'], student: ['c1', 'c2'] }, 'c1'],
    ['學生只在一校（兩個班）', { student: ['c2', 'c2'] }, 'c2'],
    ['學生的別校不在範圍內，剩一校', { scope: ['c1', 'c3'], student: ['c1', 'c2'] }, 'c1'],
    ['學生在兩校、沒選', { student: ['c1', 'c2'] }, 'CAMPUS_REQUIRED'],
    ['學生沒報名、沒選', {}, 'CAMPUS_REQUIRED'],
  ])('%s', async (_label, input, expected) => {
    expect(await resolve(input)).toBe(expected);
  });
});
