interface PendingDelivery {
  dueAt: number;
  deliver: () => void;
  transient: boolean;
}

const MAX_TRANSIENT_BATCHES = 500;
const MAX_STATE_UPDATES = 500;
const MAX_TRANSIENT_LATENESS_MS = 1200;

export class PlaybackDanmakuQueue {
  private pending: PendingDelivery[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private playing = false;
  private playbackLag = 0;
  private lastPresentationTime: number;

  constructor(private readonly delayMilliseconds: number) {
    this.lastPresentationTime = Date.now() - delayMilliseconds;
  }

  presentationTime(): number {
    return this.playing ? Date.now() - this.delayMilliseconds - this.playbackLag : this.lastPresentationTime;
  }

  enqueue(deliver: () => void, transient = false): void {
    const limit = transient ? MAX_TRANSIENT_BATCHES : MAX_STATE_UPDATES;
    let count = 0;
    let oldest = -1;
    this.pending.forEach((entry, index) => {
      if (entry.transient === transient) {
        if (oldest === -1) oldest = index;
        count += 1;
      }
    });
    if (count >= limit) this.pending.splice(oldest, 1);
    this.pending.push({ dueAt: Date.now() + this.delayMilliseconds, deliver, transient });
    this.schedule();
  }

  setPlaying(playing: boolean): void {
    if (playing === this.playing) return;
    this.lastPresentationTime = this.presentationTime();
    this.playing = playing;
    this.cancelTimer();
    this.schedule();
  }

  setPlaybackLag(milliseconds: number): void {
    const lag = Math.max(0, Math.round(milliseconds));
    if (!Number.isFinite(lag) || Math.abs(this.playbackLag - lag) < 100) return;
    this.playbackLag = lag;
    this.cancelTimer();
    this.schedule();
  }

  reset(): void {
    this.setPlaying(false);
    this.pending = [];
    this.playbackLag = 0;
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(): void {
    if (!this.playing || this.timer !== undefined || this.pending.length === 0) return;
    this.timer = setTimeout(this.flush, Math.max(0, this.pending[0].dueAt + this.playbackLag - Date.now()));
  }

  private flush = (): void => {
    this.timer = undefined;
    const now = Date.now() - this.playbackLag;
    let delivered = 0;
    while (this.playing && delivered < this.pending.length && this.pending[delivered].dueAt <= now) {
      const entry = this.pending[delivered];
      delivered += 1;
      // 缓冲恢复时跳过已错过画面的普通弹幕，保留醒目留言的增量和撤回。
      if (!entry.transient || now - entry.dueAt <= MAX_TRANSIENT_LATENESS_MS) entry.deliver();
    }
    this.pending.splice(0, delivered);
    this.schedule();
  };
}
