export type TourStep = 1 | 2 | 3;

export interface TourRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface TourDeps {
  /** 每一步的高亮锚点都取真实 DOM，由 getBoundingClientRect 实时定位。 */
  getTarget: (step: TourStep) => HTMLElement | null;
  onOpen?: () => void;
  onClose?: () => void;
}

const STORAGE_KEY = 'paw-bayes.onboarding-guide.v1';
const DEMO_STEP_MS = 2200;

export const TOUR_STEPS: ReadonlyArray<{ text: string; next: string }> = [
  {
    text: '先看 3D 手办校园与概率热区：光雾越高的格子，猫越可能藏在那里，可拖动旋转、滚轮缩放。',
    next: '下一步',
  },
  {
    text: '拿一张分兵任务卡：号位、地标与排查要点都写好了，照着去搜就行。',
    next: '下一步',
  },
  {
    text: '搜完点「已搜过没猫」，该格暂时降权，只给你换新任务。其他人在途任务不变。',
    next: '开始',
  },
];

const clamp = (value: number, min: number, max: number) =>
  Math.min(Math.max(value, min), Math.max(min, max));

export class OnboardingTour {
  private layer: HTMLElement | null = null;
  private hole: HTMLElement | null = null;
  private card: HTMLElement | null = null;
  private textEl: HTMLElement | null = null;
  private stepEl: HTMLElement | null = null;
  private nextBtn: HTMLButtonElement | null = null;
  private prevBtn: HTMLButtonElement | null = null;
  private step: TourStep = 1;
  private demo = false;
  private raf = 0;
  private timer: number | null = null;

  constructor(private readonly deps: TourDeps) {
    window.addEventListener('keydown', this.onKeyDown, true);
  }

  static hasSeen(): boolean {
    try {
      return localStorage.getItem(STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }

  private static markSeen(): void {
    try {
      localStorage.setItem(STORAGE_KEY, '1');
    } catch {
      // 隐私模式下不可写，不阻塞引导
    }
  }

  get isOpen(): boolean {
    return this.layer !== null;
  }

  get currentStep(): TourStep {
    return this.step;
  }

  get isDemo(): boolean {
    return this.demo;
  }

  open(options: { demo?: boolean } = {}): void {
    if (this.layer) this.teardown(false);
    this.step = 1;
    this.demo = Boolean(options.demo);
    this.deps.onOpen?.();
    this.build();
    this.applyStep();
    this.loop();
    if (this.demo) this.schedule();
  }

  next(): void {
    if (!this.layer) return;
    this.clearTimer();
    if (this.step < 3) {
      this.step = (this.step + 1) as TourStep;
      this.applyStep();
      if (this.demo) this.schedule();
    } else {
      this.close();
    }
  }

  prev(): void {
    if (!this.layer) return;
    this.clearTimer();
    if (this.step > 1) {
      this.step = (this.step - 1) as TourStep;
      this.applyStep();
      if (this.demo) this.schedule();
    }
  }

  close(): void {
    if (!this.layer) return;
    this.teardown(true);
  }

  /** 页面销毁/热更新时静默清理，不写入已看过标记。 */
  destroy(): void {
    if (this.layer) this.teardown(false);
    window.removeEventListener('keydown', this.onKeyDown, true);
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (!this.layer) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.close();
      return;
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      this.next();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      this.prev();
    }
  };

  private readonly relayout = (): void => {
    this.position();
  };

  private teardown(markSeen: boolean): void {
    this.clearTimer();
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    window.removeEventListener('resize', this.relayout);
    this.layer?.remove();
    this.layer = null;
    this.hole = null;
    this.card = null;
    this.textEl = null;
    this.stepEl = null;
    this.nextBtn = null;
    this.prevBtn = null;
    if (markSeen) {
      OnboardingTour.markSeen();
      this.deps.onClose?.();
    }
  }

  private build(): void {
    const layer = document.createElement('div');
    layer.className = 'tour-layer';
    layer.innerHTML = `
      <div class="tour-hole" aria-hidden="true"></div>
      <div class="tour-card glass" role="dialog" aria-modal="true" aria-label="PawBayes 上手引导" tabindex="-1" data-step="1">
        <p class="tour-text"></p>
        <div class="tour-actions">
          <span class="tour-step" aria-live="polite">1 / 3</span>
          <button type="button" class="tour-skip">跳过</button>
          <button type="button" class="tour-prev">上一步</button>
          <button type="button" class="tour-next primary">下一步</button>
        </div>
      </div>`;
    document.body.appendChild(layer);
    this.layer = layer;
    this.hole = layer.querySelector<HTMLElement>('.tour-hole')!;
    this.card = layer.querySelector<HTMLElement>('.tour-card')!;
    this.textEl = layer.querySelector<HTMLElement>('.tour-text')!;
    this.stepEl = layer.querySelector<HTMLElement>('.tour-step')!;
    this.nextBtn = layer.querySelector<HTMLButtonElement>('.tour-next')!;
    this.prevBtn = layer.querySelector<HTMLButtonElement>('.tour-prev')!;
    layer.querySelector<HTMLButtonElement>('.tour-skip')!.addEventListener('click', () => this.close());
    this.prevBtn.addEventListener('click', () => this.prev());
    this.nextBtn.addEventListener('click', () => this.next());
    window.addEventListener('resize', this.relayout);
    this.card.focus({ preventScroll: true });
  }

  private applyStep(): void {
    if (!this.card || !this.textEl || !this.nextBtn || !this.prevBtn || !this.stepEl || !this.hole) {
      return;
    }
    const copy = TOUR_STEPS[this.step - 1];
    this.textEl.textContent = copy.text;
    this.stepEl.textContent = `${this.step} / 3`;
    this.nextBtn.textContent = copy.next;
    this.prevBtn.disabled = this.step === 1;
    this.card.dataset.step = String(this.step);
    this.hole.dataset.step = String(this.step);
    this.position();
  }

  private schedule(): void {
    this.clearTimer();
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.next();
    }, DEMO_STEP_MS);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private loop = (): void => {
    if (!this.layer) return;
    this.position();
    this.raf = requestAnimationFrame(this.loop);
  };

  private targetRect(): TourRect | null {
    const element = this.deps.getTarget(this.step);
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }

  private position(): void {
    if (!this.layer || !this.hole || !this.card) return;
    const target = this.targetRect();
    const cardBox = this.card.getBoundingClientRect();
    const cardWidth = cardBox.width > 0 ? cardBox.width : Math.min(360, window.innerWidth - 24);
    const cardHeight = cardBox.height > 0 ? cardBox.height : 112;
    if (!target) {
      this.hole.style.visibility = 'hidden';
      const left = clamp((window.innerWidth - cardWidth) / 2, 12, Math.max(12, window.innerWidth - cardWidth - 12));
      const top = clamp((window.innerHeight - cardHeight) / 2, 12, Math.max(12, window.innerHeight - cardHeight - 12));
      this.card.style.left = `${Math.round(left)}px`;
      this.card.style.top = `${Math.round(top)}px`;
      return;
    }

    const pad = this.step === 3 ? 6 : 10;
    const holeLeft = Math.max(0, target.left - pad);
    const holeTop = Math.max(0, target.top - pad);
    const holeRight = Math.min(window.innerWidth, target.left + target.width + pad);
    const holeBottom = Math.min(window.innerHeight, target.top + target.height + pad);
    const hole: TourRect = {
      left: holeLeft,
      top: holeTop,
      width: Math.max(0, holeRight - holeLeft),
      height: Math.max(0, holeBottom - holeTop),
    };
    this.hole.style.visibility = 'visible';
    this.hole.style.left = `${Math.round(hole.left)}px`;
    this.hole.style.top = `${Math.round(hole.top)}px`;
    this.hole.style.width = `${Math.round(hole.width)}px`;
    this.hole.style.height = `${Math.round(hole.height)}px`;

    const margin = 14;
    let left: number;
    let top: number;
    if (this.step === 1) {
      // 3D 主舞台占满左侧：提示卡落在高亮区左下角内侧，避开左上角地图标题。
      left = hole.left + 18;
      top = hole.top + hole.height - cardHeight - 18;
    } else {
      // 任务卡在右侧抽屉：提示卡放到高亮区左侧。
      left = hole.left - cardWidth - margin;
      top = hole.top + (hole.height - cardHeight) / 2;
      if (left < 12) {
        left = hole.left + (hole.width - cardWidth) / 2;
        top = hole.top - cardHeight - margin;
        if (top < 12) top = hole.top + hole.height + margin;
      }
    }
    left = clamp(left, 12, Math.max(12, window.innerWidth - cardWidth - 12));
    top = clamp(top, 12, Math.max(12, window.innerHeight - cardHeight - 12));
    this.card.style.left = `${Math.round(left)}px`;
    this.card.style.top = `${Math.round(top)}px`;
  }
}
