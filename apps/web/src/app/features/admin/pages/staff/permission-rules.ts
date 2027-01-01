import { type AdminLevel, type Staff } from '@core/staff.service';

/** 人員表單的「權限」兩選一（#3705）。字寫給第一次用的人看：做得到什麼，不寫權限的名字 */
export const LEVEL_OPTIONS: readonly {
  readonly value: AdminLevel;
  readonly label: string;
  readonly description: string;
}[] = [
  {
    value: 'basic',
    label: '普通',
    description:
      '可以點名、補登、處理請假、記成績、寫聯絡簿、幫學生打卡。課表和學生資料看得到，不能改。',
  },
  {
    value: 'advanced',
    label: '高級',
    description:
      '普通能做的都可以，還能排課、停課、改學生和家長資料、報名、收費、看報表、改設定、發公告、開老師的帳號。',
  },
];

export const LEVEL_LABEL: Record<AdminLevel, string> = { basic: '普通', advanced: '高級' };

/**
 * 這個人的資料我動不動得了（編輯、登入連結、停用、封存；API 也擋）：
 * 擁有者只有他本人；其他管理員要擁有者；老師與機台，進得了人員頁的人都可以。
 */
export const canManage = (
  me: { readonly userId?: string; readonly isOwner: boolean },
  staff: Pick<Staff, 'roles' | 'isOwner' | 'userId'>,
): boolean =>
  staff.isOwner ? me.userId === staff.userId : me.isOwner || !staff.roles.includes('admin');
