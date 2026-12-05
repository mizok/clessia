import { TestBed } from '@angular/core/testing';
import type { Session } from '@core/sessions.service';
import { layoutDay } from '../../schedule-day.util';
import { ScheduleGanttComponent } from './schedule-gantt.component';

describe('ScheduleGanttComponent —— 勾選態的外框', () => {
  const session = {
    id: 's1',
    className: '國三自然 B 班',
    teacherId: 't1',
    teacherName: '蕭立恆',
    sessionDate: '2026-12-03',
    startTime: '13:00',
    endTime: '14:30',
    status: 'scheduled',
    assignmentStatus: 'assigned',
  } as Session;

  function card(selected: boolean): HTMLElement {
    const fixture = TestBed.createComponent(ScheduleGanttComponent);
    fixture.componentRef.setInput('layout', layoutDay([session])!);
    fixture.componentRef.setInput('now', new Date('2026-12-03T09:00:00Z'));
    fixture.componentRef.setInput('selectedIds', new Set(selected ? ['s1'] : []));
    fixture.detectChanges();
    return (fixture.nativeElement as HTMLElement).querySelector('button[data-session-menu]')!;
  }

  // 量過：外框用 ring-offset 會往外推 4px，卡片左緣比 13:00 格線早 2px、壓到時間欄（#2799）
  it('勾了的卡片外框畫在卡片裡面（ring-inset），不往外推出格線', () => {
    const c = card(true).classList;
    expect(c).toContain('ring-inset');
    expect(c).not.toContain('ring-offset-2');
  });

  it('沒勾的卡片沒有外框', () => {
    expect(card(false).classList).not.toContain('ring-2');
  });
});
