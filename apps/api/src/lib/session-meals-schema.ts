import { z } from '@hono/zod-openapi';

import { DbUuidSchema } from './validation';

const DateOnlySchema = z.string().date();

/** 停課、調課、恢復上課、試聽取消或改日期那天的餐（#3479、#3765）：預覽列出來的每一份都要選到，少一份多一份都回 409 */
const MealIdsSchema = z.array(DbUuidSchema).max(10000).default([]);
export const SessionMealChoiceSchema = z
  .object({
    cancel: MealIdsSchema,
    keep: MealIdsSchema,
    restore: MealIdsSchema,
    drop: MealIdsSchema,
  })
  .openapi('SessionMealChoice');

const SessionMealSchema = z.object({
  mealId: z.string(),
  studentId: z.string(),
  studentName: z.string(),
  date: DateOnlySchema,
  today: z.boolean(),
  classId: z.string(),
  /** 只來試聽的：不會收到課務通知，要請行政自己通知 */
  trialOnly: z.boolean(),
  /** 餐訂在哪一校（＝那班的分校；別校的不列，#3764） */
  campusName: z.string(),
});
export const SessionMealPlanSchema = z
  .object({
    /** 那天沒課了、可以取消的；`elsewhere`＝那天還有課的別校 */
    cancellable: z.array(SessionMealSchema.extend({ elsewhere: z.array(z.string()) })),
    /** 已經開進帳單，這裡不動 */
    billed: z.array(SessionMealSchema),
    /** 之前因為沒課取消、現在又有課的 */
    restorable: z.array(SessionMealSchema.extend({ onLeave: z.boolean() })),
  })
  .openapi('SessionMealPlan');
