/**
 * 契約 fixture 直接插帳單／餐記錄時的 `campus_id`（#3298）：學生第一筆報名那班的分校，沒報名就用機構第一間。
 * 傳進來的是 SQL 片段（`$1`、`s.id`）。結果要指定分校的測試自己寫 id，不要用這個。
 */
export const studentCampusSql = (org: string, student: string): string => `coalesce(
  (select sc.campus_id from enrollments se join classes sc on sc.id = se.class_id
    where se.student_id = ${student} order by se.created_at, se.id limit 1),
  (select id from campuses where org_id = ${org} order by created_at, id limit 1))`;

/** 最常見的寫法：`$1`＝機構、`$2`＝學生 */
export const STUDENT_CAMPUS_SQL = studentCampusSql('$1', '$2');
