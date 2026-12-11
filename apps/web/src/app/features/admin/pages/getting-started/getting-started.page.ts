import { Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { ButtonModule } from 'primeng/button';
import { AuthService } from '@core/auth.service';
import {
  SetupProgressService,
  type SetupProgress,
  type SetupStepKey,
} from '@core/setup-progress.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';

interface StepMeta {
  readonly title: string;
  /** 這步是什麼、為什麼在這個位置 —— 用櫃台的話 */
  readonly hint: string;
  readonly action: string;
  readonly href: string;
  readonly skippable?: true;
}

/** 順序同後端 `SETUP_STEPS`；文案的「先後」就是依賴關係（班要掛在課程底下、報名要有班和方案） */
const STEPS: Record<SetupStepKey, StepMeta> = {
  campuses: {
    title: '分校',
    hint: '補習班的上課地點，至少要有一間。',
    action: '新增分校',
    href: RoutesCatalog.ADMIN_CAMPUSES.absolutePath,
  },
  courses: {
    title: '課程',
    hint: '要開的科目與年級，例如「國二數學」。',
    action: '新增課程',
    href: RoutesCatalog.ADMIN_COURSES.absolutePath,
  },
  classes: {
    title: '班與上課時間',
    hint: '在課程底下開班，排好每週上課時間，課表才會出現。',
    action: '去開班',
    href: RoutesCatalog.ADMIN_COURSES.absolutePath,
  },
  feeTemplates: {
    title: '費用方案',
    hint: '月繳、期繳或堂數制的收費標準。期繳要先排好期制。',
    action: '新增費用方案',
    href: RoutesCatalog.ADMIN_FEE_TEMPLATES.absolutePath,
  },
  schools: {
    title: '學校',
    hint: '學生就讀的學校，段考與分組會用到。可以之後再補。',
    action: '新增學校',
    href: RoutesCatalog.ADMIN_SCHOOLS.absolutePath,
    skippable: true,
  },
  staff: {
    title: '人員',
    hint: '老師與行政的帳號。只有你一個人用的話可以略過。',
    action: '新增人員',
    href: RoutesCatalog.ADMIN_STAFF.absolutePath,
    skippable: true,
  },
  students: {
    title: '學生與家長',
    hint: '用 Excel 一次匯入，或一筆一筆建。',
    action: '匯入學生與家長',
    href: RoutesCatalog.ADMIN_STUDENTS.absolutePath,
  },
  enrollments: {
    title: '第一筆報名',
    hint: '把學生加進班，系統會同時開好第一張帳單。',
    action: '去報名',
    href: RoutesCatalog.ADMIN_ENROLLMENTS.absolutePath,
  },
};

/**
 * 開始使用（易用性策略第 1 線；擁有者 12-11 裁從設定中心分頁移出成獨立頁）：新機構照順序從分校建到第一筆報名。
 *
 * 完成與否由 `GET /api/setup-progress` 數全機構的資料判斷，這頁不自己記任何狀態；
 * 只有「略過」（學校、人員）存在機構上。建置未完成時管理端首頁會導來這裡（`setupGuard`），
 * 完成後這個網址導回儀表板（`gettingStartedGuard`）。色面講進度：已完成幾步＋下一步。
 */
@Component({
  selector: 'app-getting-started',
  standalone: true,
  imports: [ButtonModule, LoadFailedComponent, PageOpenComponent],
  templateUrl: './getting-started.page.html',
})
export class GettingStartedPage {
  private readonly api = inject(SetupProgressService);
  private readonly router = inject(Router);
  protected readonly canSkip = inject(AuthService).hasPermission('manage_org_settings');

  protected readonly progress = signal<SetupProgress | null>(null);
  protected readonly loadFailed = signal(false);
  protected readonly skipError = signal<string | null>(null);
  protected readonly saving = signal<SetupStepKey | null>(null);

  protected readonly rows = computed(() => {
    const p = this.progress();
    if (!p) return [];
    const next = p.steps.find((s) => !s.done && !s.skipped)?.key;
    return p.steps.map((s, i) => ({ ...s, ...STEPS[s.key], n: i + 1, isNext: s.key === next }));
  });
  protected readonly doneCount = computed(
    () => this.progress()?.steps.filter((s) => s.done || s.skipped).length ?? 0,
  );
  /** 色面第二句：下一步要做的那件事（按鈕上的字），全部做完或略過就沒有 */
  protected readonly nextAction = computed(() => this.rows().find((r) => r.isNext)?.action ?? null);
  protected readonly dashboardHref = RoutesCatalog.ADMIN_DASHBOARD.absolutePath;

  constructor() {
    this.load();
  }

  protected load(): void {
    this.loadFailed.set(false);
    this.api.get().subscribe({
      next: (p) => this.progress.set(p),
      error: () => this.loadFailed.set(true),
    });
  }

  protected go(href: string): void {
    void this.router.navigateByUrl(href);
  }

  protected setSkipped(key: SetupStepKey, skipped: boolean): void {
    if (key !== 'schools' && key !== 'staff') return;
    this.saving.set(key);
    this.skipError.set(null);
    this.api.setSkipped(key, skipped).subscribe({
      next: (p) => {
        this.progress.set(p);
        this.saving.set(null);
      },
      error: () => {
        this.saving.set(null);
        this.skipError.set(skipped ? '沒有存到「略過」，請再按一次' : '沒有存到，請再按一次');
      },
    });
  }
}
