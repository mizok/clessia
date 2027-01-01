export type SessionAssignmentStatus = 'assigned' | 'unassigned';

export interface SessionGenerationSchedule {
  readonly id: string;
  readonly weekday: number;
  readonly startTime: string;
  readonly endTime: string;
  readonly teacherId: string | null;
  readonly teacherName?: string;
  /** 時段從哪天起生效（含，#1100 #22） */
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
}

export type SessionPreviewSkipReason = 'exists' | 'deleted' | 'no_teacher' | null;

export interface SessionGenerationPreviewItem {
  readonly sessionDate: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly teacherId: string | null;
  readonly teacherName?: string;
  readonly weekday: number;
  readonly exists: boolean;
  readonly canCreate: boolean;
  readonly willBeUnassigned: boolean;
  readonly skipReason: SessionPreviewSkipReason;
  /** 這天刪過的那堂幾點（`HH:MM`，#3481）；`skipReason` 是 `deleted` 才有 */
  readonly deletedStartTime: string | null;
}

export interface SessionGenerationSummary {
  readonly createdAssigned: number;
  readonly createdUnassigned: number;
  readonly skippedExisting: number;
  readonly skippedNoTeacher: number;
  readonly skippedDeleted: number;
  readonly totalPlanned: number;
}

export interface SessionGenerationInsertRow {
  readonly org_id: string;
  readonly class_id: string;
  readonly schedule_id: string;
  readonly session_date: string;
  readonly start_time: string;
  readonly end_time: string;
  readonly teacher_id: string | null;
  readonly created_by: string | null;
  readonly status: 'scheduled';
  readonly assignment_status: SessionAssignmentStatus;
}

export interface SessionGenerationPlanInput {
  readonly orgId: string;
  readonly classId: string;
  readonly createdBy?: string | null;
  readonly from: string;
  readonly to: string;
  readonly includeUnassigned: boolean;
  readonly schedules: readonly SessionGenerationSchedule[];
  readonly existingKeys: ReadonlySet<string>;
  readonly excludeDates: ReadonlySet<string>;
  /**
   * 這班刪過課的日子 → 刪的那堂幾點（`session_skips`，#3481）。**必傳、不給預設值**：
   * 新寫一個產生課堂的入口忘了讀它，刪掉的課就會長回來。比對只看日期（反方席審查 A）：
   * 那天這個時段沒有課就不排；勾回來的日子由呼叫端先拿掉再傳進來。
   */
  readonly skippedDates: ReadonlyMap<string, string>;
}

export interface SessionGenerationPlanOutput {
  readonly preview: SessionGenerationPreviewItem[];
  readonly toInsert: SessionGenerationInsertRow[];
  readonly summary: SessionGenerationSummary;
}

export type BatchAssignMode = 'skip-conflicts' | 'strict' | 'force';

export interface BatchAssignTargetSession {
  readonly id: string;
  readonly sessionDate: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly status: 'scheduled' | 'completed' | 'cancelled';
  readonly assignmentStatus: SessionAssignmentStatus;
}

export interface BatchAssignBusySlot {
  readonly sessionId: string;
  readonly sessionDate: string;
  readonly startTime: string;
  readonly endTime: string;
}

export interface BatchAssignConflict {
  readonly sessionId: string;
  readonly sessionDate: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly conflictWithSessionId: string;
}

export interface BatchAssignPlanInput {
  readonly mode: BatchAssignMode;
  readonly includeAssigned: boolean;
  readonly targetSessions: readonly BatchAssignTargetSession[];
  readonly teacherBusySlots: readonly BatchAssignBusySlot[];
}

export interface BatchAssignPlanOutput {
  readonly updatedIds: string[];
  readonly skippedConflicts: number;
  readonly skippedNotEligible: number;
  readonly conflicts: BatchAssignConflict[];
}
