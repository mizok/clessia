type Q = (sql: string, params: unknown[]) => Promise<unknown>;

/** 契約用：這堂點過名、全班都沒來（上完的加開課要先點名才能指定成補課，#3471） */
export async function rollCallAbsent(q: Q, orgId: string, sessionId: string): Promise<void> {
  await q(
    `with made as (
       insert into events (org_id, event_type, title, event_date, start_time, end_time)
       select org_id, 'session', '課', session_date, start_time, end_time
         from sessions where org_id = $1 and id = $2 and event_id is null
       returning id)
     update sessions set event_id = (select id from made)
      where org_id = $1 and id = $2 and event_id is null`,
    [orgId, sessionId],
  );
  await q(
    `insert into attendance_records (org_id, event_id, student_id, status, recorded_by_role)
     select distinct s.org_id, s.event_id, e.student_id, 'absent'::attendance_status, 'admin'::user_role
       from sessions s join enrollments e on e.class_id = s.class_id
      where s.org_id = $1 and s.id = $2
     on conflict do nothing`,
    [orgId, sessionId],
  );
}
