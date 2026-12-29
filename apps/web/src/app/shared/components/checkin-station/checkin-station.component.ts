import {
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { InputTextModule } from 'primeng/inputtext';

import { DailyCheckinsService } from '@core/daily-checkins.service';
import { SystemClockService } from '@core/system-clock.service';
import { AppVersionService } from '@core/app-version.service';
import {
  checkinFailure,
  checkinPopup,
  failureAction,
  taipeiClock,
  type CheckinFailure,
  type CheckinPopup,
} from './checkin-view';
import { QR_DECODER_FACTORY, cameraErrorState, type QrDecoder } from './qr-camera';

/** 失敗的大視窗留多久（成功 2 秒、要做事的 5 秒在 `checkinPopup`） */
export const FAILURE_SECONDS = 5;

/** 同一張卡：離開鏡頭這麼久再出現才算新的一次（#3591）。每張卡各記各的，兩張同時在鏡頭前不會一直跳 */
export const SAME_CARD_MS = 3000;

/** 「剛剛到的」列幾位 */
export const RECENT_COUNT = 5;

/** 每 250ms 解一次，不是每個 frame —— 平板整天開著，省電省熱 */
const SCAN_INTERVAL_MS = 250;

/** 這台裝置選的鏡頭（門口立架用前鏡頭、拿在手上用後鏡頭） */
const FACING_KEY = 'clessia.checkin.facing';

type CameraState = 'off' | 'starting' | 'scanning' | 'denied' | 'unavailable';
type Facing = 'user' | 'environment';

/** 刷過的每一張：送出當下就列（還不知道是誰），送到了才填名字 */
export interface CheckinEntry {
  seq: number;
  code: string;
  state: 'pending' | 'ok' | 'muted' | 'error';
  /** 送到前、或卡有問題時寫「卡號 …末四碼」 */
  name: string;
  label: string;
  at: string;
}

interface Shown {
  seq: number;
  popup: CheckinPopup | null;
  failure: CheckinFailure | null;
}

const tail = (code: string) => `卡號 …${code.slice(-4)}`;

/**
 * 到班打卡站（#1127、#3591）。分校門口的機台（`/kiosk/checkin`）與行政人員（`/admin/checkin`）共用。
 *
 * 分校：機台不送（後端取帳號綁的那一個）；行政的掃碼站帶頂欄目前分校（#3212）。
 * 日期一律台北今天（機台不補登，後端也擋）。
 *
 * 輸入是**卡號**，三種來源走同一個 `submit`：掃碼槍（鍵盤輸入＋Enter）、手打、相機掃到的 QR。
 *
 * **連續刷不擋**（#3591，一大群人排隊）：每刷一張立刻列進「剛剛到的」（卡號、記錄中），不等前一筆回來；
 * 送到了才跳大視窗。只有比畫面上那位**晚刷**的結果才換掉視窗，早刷的只更新清單。
 * 沒網路、伺服器錯的進紅條（不佔五位、之後同一張刷成功自動拿掉）；日期不對、已登出的視窗一直留著。
 * 解碼器選型在 `qr-camera.ts`；要講的話在 `checkin-view.ts`。
 */
@Component({
  selector: 'app-checkin-station',
  imports: [FormsModule, ButtonModule, InputTextModule],
  templateUrl: './checkin-station.component.html',
})
export class CheckinStationComponent {
  private readonly checkins = inject(DailyCheckinsService);
  private readonly clock = inject(SystemClockService);
  private readonly version = inject(AppVersionService);
  private readonly createDecoder = inject(QR_DECODER_FACTORY);
  private readonly codeInput = viewChild<ElementRef<HTMLInputElement>>('codeInput');
  private readonly video = viewChild<ElementRef<HTMLVideoElement>>('video');

  /** `auto`：一進頁就開鏡頭（機台）；`manual`：按「開啟相機」才開（管理端） */
  readonly camera = input<'auto' | 'manual'>('manual');
  /** 行政掃碼站的目前分校；機台不給 */
  readonly campusId = input<string | null>(null);
  protected readonly cameraState = signal<CameraState>('off');
  protected readonly facing = signal<Facing>(readFacing());
  private stream: MediaStream | null = null;
  private decoder: QrDecoder | null = null;
  private scanTimer: ReturnType<typeof setInterval> | null = null;
  private decoding = false;
  /** 每張卡最後一次在鏡頭裡看到的時間 */
  private readonly seen = new Map<string, number>();
  /** 頁面隱藏時關了鏡頭，回來要再開 */
  private resumeOnVisible = false;

  protected readonly code = signal('');
  /** 自動放游標時不叫出螢幕鍵盤（iPad 會蓋掉半個畫面）；學生自己點欄位才出來 */
  protected readonly typing = signal(false);
  private seq = 0;
  protected readonly entries = signal<CheckinEntry[]>([]);
  /** 沒網路、伺服器錯沒記到的卡（不進五位） */
  protected readonly missed = signal<string[]>([]);
  protected readonly recent = computed(() => this.entries().slice(0, RECENT_COUNT));
  protected readonly missedText = computed(() => {
    const m = this.missed();
    return m.length
      ? `${m.length} 張沒記到：${m.map((c) => `…${c.slice(-4)}`).join('、')}，請再刷一次`
      : '';
  });
  protected readonly shown = signal<Shown | null>(null);
  /** 用陣列給 @for：每次換人是新的節點，進場動態與倒數條才會重跑 */
  protected readonly shownList = computed(() => {
    const s = this.shown();
    return s ? [s] : [];
  });
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  protected readonly failureAction = failureAction;

  /** iPhone／iPad 要先有人碰過畫面才放得出聲音 */
  private audio: AudioContext | null = null;
  protected readonly muted = signal(false);

  constructor() {
    const onVisibility = () => this.onVisibilityChange();
    const onTouch = () => this.unlockAudio();
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('pointerdown', onTouch);
    inject(DestroyRef).onDestroy(() => {
      this.stopHide();
      this.stopCamera();
      void this.audio?.close();
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('pointerdown', onTouch);
    });
    this.initAudio();
    // `<video>` 要在 DOM 裡才接得上串流
    afterNextRender(() => {
      // 掃碼器直接打進來：一進畫面游標就在卡號欄。不在之後的結果搶焦點（大視窗沒有可聚焦的東西）
      this.codeInput()?.nativeElement.focus({ preventScroll: true });
      if (this.camera() === 'auto') void this.startCamera();
    });
  }

  protected async startCamera(): Promise<void> {
    const media = navigator.mediaDevices;
    // 非 HTTPS 時 `mediaDevices` 不存在
    if (!media?.getUserMedia) {
      this.cameraState.set('unavailable');
      return;
    }
    this.cameraState.set('starting');
    try {
      this.stream = await media.getUserMedia({
        video: { facingMode: this.facing() },
        audio: false,
      });
      const video = this.video()!.nativeElement;
      video.srcObject = this.stream;
      await video.play();
      this.decoder ??= await this.createDecoder();
      this.cameraState.set('scanning');
      this.scanTimer = setInterval(() => void this.scanOnce(), SCAN_INTERVAL_MS);
    } catch (err) {
      this.stopCamera();
      // 舊分頁要不到 jsqr 的 chunk（#1718）：不是相機的問題，別顯示「相機無法使用」；亮新版提示條、相機回到關閉
      if (this.version.recoverFromImportFailure(err)) {
        this.cameraState.set('off');
        return;
      }
      this.cameraState.set(cameraErrorState(err));
    }
  }

  /** 換前／後鏡頭，這台記住 */
  protected async flipCamera(): Promise<void> {
    const next: Facing = this.facing() === 'user' ? 'environment' : 'user';
    this.facing.set(next);
    try {
      localStorage.setItem(FACING_KEY, next);
    } catch {
      // 無痕模式等存不了：這次照樣換，下次回預設
    }
    this.stopCamera();
    await this.startCamera();
  }

  /** 解一格。大視窗在、前一筆還在送都照樣解（#3591）；只有上一格還沒解完時不解 */
  protected async scanOnce(): Promise<void> {
    const video = this.video()?.nativeElement;
    if (this.cameraState() !== 'scanning' || !this.decoder || !video || this.decoding) return;
    this.decoding = true;
    try {
      const code = (await this.decoder(video))?.trim();
      if (!code) return;
      const now = Date.now();
      const last = this.seen.get(code);
      this.seen.set(code, now);
      // 拿著不動＝每一格都看到它，一直刷新時間，所以只算一次
      if (last !== undefined && now - last < SAME_CARD_MS) return;
      if (this.seen.size > 50) {
        for (const [k, at] of this.seen) if (now - at >= SAME_CARD_MS) this.seen.delete(k);
      }
      this.submit(code);
    } finally {
      this.decoding = false;
    }
  }

  private stopCamera(): void {
    if (this.scanTimer) clearInterval(this.scanTimer);
    this.scanTimer = null;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
  }

  /** 平板休眠／切走時關鏡頭（不一直開著），回來再開 */
  private onVisibilityChange(): void {
    if (document.hidden) {
      const state = this.cameraState();
      if (state === 'scanning' || state === 'starting') {
        this.resumeOnVisible = true;
        this.stopCamera();
        this.cameraState.set('off');
      }
    } else if (this.resumeOnVisible) {
      this.resumeOnVisible = false;
      void this.startCamera();
    }
  }

  /** 送出不鎖：前一筆還沒回來照樣收下一張，欄位清空給掃碼槍繼續打 */
  protected submit(code = this.code()): void {
    const raw = code.trim();
    if (!raw) return;
    const seq = ++this.seq;
    this.code.set('');
    this.entries.update((list) =>
      [
        {
          seq,
          code: raw,
          state: 'pending' as const,
          name: tail(raw),
          label: '記錄中…',
          at: taipeiClock(new Date().toISOString()),
        },
        ...list,
      ].slice(0, RECENT_COUNT * 4),
    );
    // 一律當到班卡代碼送（#2053）；舊卡判斷只在 API 一處。掃碼站明確帶 scan（#1100 #52）
    this.checkins
      .checkIn({
        cardCode: raw,
        checkinDate: this.clock.todayTaipei(),
        source: 'scan',
        campusId: this.campusId() ?? undefined,
      })
      .subscribe({
        next: (confirmation) => {
          const popup = checkinPopup(confirmation);
          this.patch(seq, {
            state: popup.tone,
            name: popup.name,
            label: popup.listLabel,
            at: taipeiClock(confirmation.checkedInAt),
          });
          this.missed.update((m) => m.filter((c) => c !== raw));
          this.show({ seq, popup, failure: null }, popup.seconds);
          this.beep(true);
        },
        error: (err: unknown) => {
          const failure = checkinFailure(err);
          if (failure.retry) {
            // 沒網路、伺服器錯：不佔五位，進紅條等再刷
            this.entries.update((list) => list.filter((e) => e.seq !== seq));
            this.missed.update((m) => [raw, ...m.filter((c) => c !== raw)]);
          } else {
            this.patch(seq, { state: 'error', label: failure.title });
          }
          this.show({ seq, popup: null, failure }, failure.stay ? null : FAILURE_SECONDS);
          this.beep(false);
        },
      });
  }

  protected clearMissed(): void {
    this.missed.set([]);
  }

  private patch(seq: number, change: Partial<CheckinEntry>): void {
    this.entries.update((list) => list.map((e) => (e.seq === seq ? { ...e, ...change } : e)));
  }

  /**
   * 換大視窗：比畫面上那位早刷、晚回來的不換（只更新清單）。
   * 例外是一直留著的（日期不對、已登出）：之後任何一筆回來都代表修好了，照換。
   */
  private show(next: Shown, seconds: number | null): void {
    const cur = this.shown();
    if (cur && cur.seq > next.seq && !cur.failure?.stay) return;
    this.stopHide();
    this.shown.set(next);
    if (seconds !== null) {
      this.hideTimer = setTimeout(() => {
        if (this.shown()?.seq === next.seq) this.shown.set(null);
      }, seconds * 1000);
    }
  }

  private stopHide(): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
  }

  protected seconds(s: Shown): number {
    return s.popup ? s.popup.seconds : FAILURE_SECONDS;
  }

  private initAudio(): void {
    const Ctx = (globalThis as { AudioContext?: typeof AudioContext }).AudioContext;
    if (!Ctx) return;
    try {
      this.audio = new Ctx();
      this.muted.set(this.audio.state !== 'running');
    } catch {
      this.audio = null;
    }
  }

  private unlockAudio(): void {
    if (!this.audio || this.audio.state === 'running') return;
    void this.audio.resume().then(() => this.muted.set(this.audio?.state !== 'running'));
  }

  /** 成功一聲短的、失敗兩聲低的。合成的，不另載音檔 */
  private beep(ok: boolean): void {
    const ctx = this.audio;
    if (!ctx || ctx.state !== 'running') return;
    const tones = ok
      ? [[880, 0]]
      : [
          [220, 0],
          [220, 0.22],
        ];
    for (const [freq, delay] of tones) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = ctx.currentTime + delay!;
      osc.frequency.value = freq!;
      gain.gain.setValueAtTime(0.2, start);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.18);
      osc.connect(gain).connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.2);
    }
  }
}

function readFacing(): Facing {
  try {
    return localStorage.getItem(FACING_KEY) === 'user' ? 'user' : 'environment';
  } catch {
    return 'environment';
  }
}
