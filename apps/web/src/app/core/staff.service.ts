import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from '@env/environment';
import type { CampusCounts } from './campus-context.service';

/** `kiosk`＝分校門口的掃碼機台（#1127）：只能單獨存在，建立／編輯走 `kiosk-form-dialog` */
export type StaffRole = 'admin' | 'teacher' | 'kiosk';
export type StaffStatus = 'active' | 'inactive' | 'archived';

/**
 * 細部權限的詞彙表（前端這一份）。
 *
 * **權威在 `apps/api/src/lib/permissions.ts`** —— 這裡是抄的，因為 `apps/api` 的
 * tsconfig `paths` 目前解析不到 `packages/`（issue #782），沒有共用的家可以放。
 *
 * **抄的清單必須有機制守**（c11）：
 *
 * - **順序與內容跟權威清單逐項相同**，由 `npm run harness` 的 A7d 守著
 * - **少一個值會讓 `PERMISSION_LEVEL` 編譯失敗**（`Record<Permission, …>`）
 *
 * 之前這裡是一串手寫的 union，跟選項清單各一份，**兩份都少了 `manage_org_settings`**
 * （#772）：那個權限擋得住 API 的寫入，畫面上卻沒有人給得出來。
 */
export const PERMISSIONS = [
  'basic_operations',
  'manage_courses',
  'manage_students',
  'manage_finance',
  'manage_staff',
  'manage_roles',
  'manage_org_settings',
  'view_reports',
  'all_campuses',
  'send_announcements',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/**
 * 管理員只分普通、高級兩級（#3705）。照抄 `apps/api/src/lib/permissions.ts` 的同名表，由 `npm run harness` 對。
 * `owner`＝兩級都不含，只有擁有者能給（指定管理員、看全部分校）。用 `Record`：新增權限漏標級別就編譯不過。
 */
export const PERMISSION_LEVEL: Record<Permission, 'basic' | 'advanced' | 'owner'> = {
  basic_operations: 'basic',
  manage_courses: 'advanced',
  manage_students: 'advanced',
  manage_finance: 'advanced',
  manage_staff: 'advanced',
  manage_roles: 'owner',
  manage_org_settings: 'advanced',
  view_reports: 'advanced',
  all_campuses: 'owner',
  send_announcements: 'advanced',
};

export type AdminLevel = 'basic' | 'advanced';

/** 每一級給的那一組權限；高級含普通的 */
export const LEVEL_PERMISSIONS: Record<AdminLevel, readonly Permission[]> = {
  basic: PERMISSIONS.filter((p) => PERMISSION_LEVEL[p] === 'basic'),
  advanced: PERMISSIONS.filter((p) => PERMISSION_LEVEL[p] !== 'owner'),
};

/** 級別不另存，用那組值比對；對不上（舊的混搭）是 null＝還沒選，不猜。看哪幾間分校另外選，不影響級別 */
export function levelOf(held: readonly string[]): AdminLevel | null {
  const mine = new Set(held.filter((p) => p !== 'all_campuses'));
  return (
    (['basic', 'advanced'] as const).find(
      (level) =>
        LEVEL_PERMISSIONS[level].length === mine.size &&
        LEVEL_PERMISSIONS[level].every((p) => mine.has(p)),
    ) ?? null
  );
}

/**
 * 全部權限（含日後新增的）。後端 `lib/permissions.ts` 的 `WILDCARD_PERMISSION`。
 * 只有機構擁有者身上有（`Staff.isOwner`）；畫面讀得到它，但 API 不收（寫入送了＝400）。
 */
export const WILDCARD_PERMISSION = '*';
export type HeldPermission = Permission | typeof WILDCARD_PERMISSION;

export interface Staff {
  id: string;
  userId: string;
  orgId: string;
  displayName: string;
  /** 對外暱稱（#1665 Q6）；公開頁只露暱稱，沒設就不露這個人 */
  nickname?: string | null;
  phone: string | null;
  email: string;
  /** 登入過沒有（#1100 #38，同家長列表）。false＝還沒登入過，列上標小標提醒發登入連結 */
  hasLoggedIn?: boolean;
  birthday: string | null;
  notes: string | null;
  subjectIds: string[];
  subjectNames: string[];
  status: StaffStatus;
  createdAt: string;
  updatedAt: string;
  campusIds: string[];
  roles: StaffRole[];
  permissions: HeldPermission[];
  /**
   * 機構擁有者（API `lib/permissions.ts` 的 `isOwner`，12-05）：每個機構一位，權限、管理員角色、
   * 狀態誰都不能改；畫面上那列標「機構擁有者」、編輯鎖住、批次操作排除他
   */
  isOwner: boolean;
  /**
   * 還沒指派分校（#3651，API `lib/campus-scope.ts` 的 `staffCampusUnassigned`）：沒分校、又不是看得到全部分校的管理員。
   * 沒分校而這個是 false ＝ 看得到全部分校（列上灰字「全部分校」、編輯時服務分校可不選）。畫面只看它，不自己判權限
   */
  campusUnassigned: boolean;
  /** 同一個帳號也是家長（#2920）：那位家長的 id；不是就 null */
  parentId?: string | null;
  /** 看得到那位家長那頁才連（受限管理員看不到就只標字） */
  parentInScope?: boolean;
}

export interface StaffListResponse {
  data: Staff[];
  summary: {
    total: number;
    /** 角色人次，不是 total 的分割——同時具備 admin 與 teacher 兩個角色的人兩邊都算 */
    adminCount: number;
    teacherCount: number;
    /**
     * 具備一個以上角色的人數（P1-4）。`adminCount + teacherCount` 會比 `total`
     * 多，因為兼任的人兩邊各算一次——**這是既定規格，不是 bug**（見 `staff.ts`
     * 的兩個獨立 `if`）。這個欄位是 UI 用來把「為什麼加起來對不上」講清楚的，
     * 不要自己用 `adminCount + teacherCount - total` 反推：那個等式只在角色只有
     * 兩種時成立，多一種角色就悄悄壞掉。
     */
    multiRoleCount: number;
    activeCount: number;
    inactiveCount: number;
    archivedCount: number;
    /**
     * 還沒登入過的人數（#1314 ST6）：未封存、不是掃碼機台、沒成功登入過。判準同列上的 `hasLoggedIn`
     */
    neverLoggedInCount: number;
    /** 依角色分章的四桶（#1314 ST1）：互斥、和＝total、走與列表同一組篩選 */
    byRole: { admin: number; teacher: number; kiosk: number; inactiveOrArchived: number };
    /** 分校 chip 的人數（範圍內、不含封存、不受其他篩選影響）。受限管理員沒有未指派 → `null` */
    campusCounts: CampusCounts;
  };
  meta: {
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
  };
}

export interface StaffQueryParams {
  page?: number;
  pageSize?: number;
  search?: string;
  role?: StaffRole;
  /** 分校 chip（多選）；後端跟範圍取交集 */
  campusIds?: readonly string[];
  subjectId?: string;
  status?: StaffStatus;
}

export interface CreateStaffInput {
  displayName: string;
  nickname?: string | null;
  /** 掃碼機台不給，由後端產生佔位值 */
  email?: string;
  phone?: string | null;
  birthday?: string | null;
  notes?: string | null;
  subjectIds?: string[];
  campusIds: string[];
  roles: StaffRole[];
  permissions?: Permission[];
}

export interface UpdateStaffInput {
  displayName?: string;
  nickname?: string | null;
  phone?: string | null;
  birthday?: string | null;
  notes?: string | null;
  subjectIds?: string[];
  campusIds?: string[];
  roles?: StaffRole[];
  status?: StaffStatus;
  permissions?: Permission[];
}

@Injectable({
  providedIn: 'root',
})
export class StaffService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = environment.apiUrl;
  private readonly endpoint = `${this.baseUrl}/api/staff`;

  list(params?: StaffQueryParams): Observable<StaffListResponse> {
    return this.http.get<StaffListResponse>(this.endpoint, {
      params: this.toListParams(params),
    });
  }

  get(id: string): Observable<{ data: Staff }> {
    return this.http.get<{ data: Staff }>(`${this.endpoint}/${id}`);
  }

  create(input: CreateStaffInput): Observable<{ data: Staff; loginUrl: string | null }> {
    return this.http.post<{ data: Staff; loginUrl: string | null }>(this.endpoint, input);
  }

  /** 產生一次性登入連結。這個系統沒有密碼，員工靠它第一次進來並綁定 LINE。 */
  createLoginLink(userId: string): Observable<{ url: string; expiresInSeconds: number }> {
    return this.http.post<{ url: string; expiresInSeconds: number }>(
      `${environment.apiUrl}/api/login-links`,
      { userId },
    );
  }

  update(id: string, input: UpdateStaffInput): Observable<{ data: Staff }> {
    return this.http.put<{ data: Staff }>(`${this.endpoint}/${id}`, input);
  }

  archive(id: string): Observable<{ success: boolean; unassignedSessions: number }> {
    return this.http.patch<{ success: boolean; unassignedSessions: number }>(
      `${this.endpoint}/${id}/archive`,
      {},
    );
  }

  deactivate(id: string): Observable<{ success: boolean }> {
    return this.http.patch<{ success: boolean }>(`${this.endpoint}/${id}/deactivate`, {});
  }

  activate(id: string): Observable<{ success: boolean }> {
    return this.http.patch<{ success: boolean }>(`${this.endpoint}/${id}/activate`, {});
  }

  delete(id: string): Observable<{ success: boolean }> {
    return this.http.delete<{ success: boolean }>(`${this.endpoint}/${id}`);
  }

  private toListParams(params?: StaffQueryParams): Record<string, string | number | boolean> {
    if (!params) {
      return {};
    }

    const query: Record<string, string | number | boolean> = {};

    if (params.page !== undefined) {
      query['page'] = params.page;
    }

    if (params.pageSize !== undefined) {
      query['pageSize'] = params.pageSize;
    }

    if (params.search !== undefined) {
      query['search'] = params.search;
    }

    if (params.role !== undefined) {
      query['role'] = params.role;
    }

    if (params.campusIds?.length) {
      query['campusIds'] = params.campusIds.join(',');
    }

    if (params.subjectId !== undefined) {
      query['subjectId'] = params.subjectId;
    }

    if (params.status !== undefined) {
      query['status'] = params.status;
    }

    return query;
  }
}
