import type { RouteAccess } from './routes-catalog';

/**
 * initial bundle 用得到的路徑（#3031）：`app.routes.ts` 頂層（公開殼、機台、三個角色的根）。
 *
 * 標籤、icon、選單分組、權限這些只有選單與麵包屑用得到的欄位住在 `RoutesCatalog`，
 * 它只被 lazy chunk 引用，所以不進 initial —— 多加一頁只長 catalog 與該角色的路由表，initial 不動。
 *
 * **唯一來源**：`RoutesCatalog` 的同名項目直接讀這裡的值，不另抄一份；
 * `app.routes.spec.ts` 斷言兩邊逐欄相同。**這裡只放頂層要的**，一般頁面不要加進來。
 */
export const RoutePaths = {
  PUBLIC_LOGIN: { relativePath: 'login', absolutePath: '/login', access: 'guest-only' },
  PUBLIC_TRIAL: { relativePath: 'trial', absolutePath: '/trial', access: 'public' },
  PUBLIC_ENROLLMENT: { relativePath: 'enrollment', absolutePath: '/enrollment', access: 'public' },
  PUBLIC_JOIN: { relativePath: 'join', absolutePath: '/join', access: 'public' },
  PUBLIC_LINK_LINE: {
    relativePath: 'link-line',
    absolutePath: '/link-line',
    access: 'authenticated',
  },
  PUBLIC_SELECT_ROLE: {
    relativePath: 'select-role',
    absolutePath: '/select-role',
    access: 'authenticated',
  },
  ADMIN_ROOT: { relativePath: 'admin', absolutePath: '/admin', access: 'public' },
  TEACHER_ROOT: { relativePath: 'teacher', absolutePath: '/teacher', access: 'public' },
  PARENT_ROOT: { relativePath: 'parent', absolutePath: '/parent', access: 'public' },
  KIOSK_CHECKIN: {
    relativePath: 'kiosk/checkin',
    absolutePath: '/kiosk/checkin',
    access: 'public',
  },
} as const satisfies Record<
  string,
  { relativePath: string; absolutePath: string; access: RouteAccess }
>;
