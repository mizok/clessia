export type UserRole = 'admin' | 'teacher' | 'parent' | 'kiosk' | 'student';

export class UserType {
  public static readonly values: UserType[] = [];

  constructor(
    public readonly role: UserRole,
    public readonly label: string,
    public readonly description?: string,
  ) {
    UserType.values.push(this);
  }

  public static findByRole(role: UserRole): UserType | undefined {
    return this.values.find((u) => u.role === role);
  }

  public static readonly ADMIN = new UserType('admin', '管理員');
  public static readonly TEACHER = new UserType('teacher', '老師');
  public static readonly PARENT = new UserType('parent', '家長');
  /** 分校門口的打卡平板（#1127）。不走 ShellLayout、沒有選單 */
  public static readonly KIOSK = new UserType('kiosk', '掃碼機台');
  /** 學生本人（學生帳號 v1）：走家長端同一套頁面，範圍只有自己；錢與申請不給 */
  public static readonly STUDENT = new UserType('student', '學生');
}
