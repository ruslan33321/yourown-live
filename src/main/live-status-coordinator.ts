import type { Channel, LiveRoomStatus, LiveStatusCheckItem, LiveStatusSyncPacket, PlayerLiveStatusObservation, PlayerLiveStatusReport } from '../shared/types';
import { normalizeLiveTarget } from './restricted-http';

type StatusTarget = LiveStatusCheckItem & {
  targetVersion: number;
  channelUrl: string;
  channelRoomId: string;
  lastPlayerRequestSeq?: number;
  lastProbeAt?: number;
};
type PlayerTargetBinding = Pick<PlayerLiveStatusReport, 'channelId' | 'platform' | 'roomId' | 'expectedUrl'>;
type StatusProbe = (targets: StatusTarget[]) => Promise<Record<string, LiveRoomStatus>>;

export class LiveStatusCoordinator {
  private targets = new Map<string, StatusTarget>();
  private nextTargetVersion = 0;
  private nextPlayerRequestSeq = 0;
  private pending = new Map<string, StatusTarget>();
  private active = new Map<string, StatusTarget>();
  private playerUpdatesDuringProbe = new Set<StatusTarget>();
  private running: Promise<void> | null = null;
  private statusSeq = 0;
  private statuses: Record<string, LiveRoomStatus> = Object.create(null);

  constructor(
    private readonly probe: StatusProbe,
    private readonly publish: (packet: LiveStatusSyncPacket) => void
  ) {}

  getSnapshot(): LiveStatusSyncPacket {
    return { statusSeq: this.statusSeq, statuses: { ...this.statuses } };
  }

  setChannels(channels: readonly Channel[], queueChanges = true): void {
    const next = new Map<string, StatusTarget>();
    for (const channel of channels) {
      const target = normalizeLiveTarget(channel.platform, channel.roomId);
      if (!target) continue;
      const existing = this.targets.get(channel.id);
      if (existing && existing.channelRoomId === channel.roomId && existing.platform === channel.platform &&
          existing.channelUrl === channel.url) {
        next.set(channel.id, existing);
        continue;
      }
      const updated: StatusTarget = {
        ...target,
        id: channel.id,
        channelUrl: channel.url,
        channelRoomId: channel.roomId,
        ...(target.platform === 'xiaohongshu' ? { roomUrl: channel.url } : {}),
        targetVersion: ++this.nextTargetVersion,
      };
      next.set(channel.id, updated);
      if (queueChanges) this.pending.set(channel.id, updated);
    }
    let invalidated = false;
    for (const [id, existing] of this.targets) {
      if (next.get(id) === existing) continue;
      if (!next.has(id)) this.pending.delete(id);
      if (Object.hasOwn(this.statuses, id)) {
        delete this.statuses[id];
        invalidated = true;
      }
    }
    this.targets = next;
    if (invalidated) this.emit();
    if (this.pending.size) this.start();
  }

  capturePlayerObservation(binding: PlayerTargetBinding): PlayerLiveStatusObservation | undefined {
    const target = this.findPlayerTarget(binding);
    if (!target) return undefined;
    return { targetVersion: target.targetVersion, requestSeq: ++this.nextPlayerRequestSeq };
  }

  isCurrentTargetVersion(channelId: string, targetVersion: number): boolean {
    return this.targets.get(channelId)?.targetVersion === targetVersion;
  }

  private findPlayerTarget(binding: PlayerTargetBinding): StatusTarget | undefined {
    const target = this.targets.get(binding.channelId);
    return target && target.platform === binding.platform && target.channelRoomId === binding.roomId &&
      target.channelUrl === binding.expectedUrl ? target : undefined;
  }

  reportPlayerStatus(report: PlayerLiveStatusReport): void {
    const target = this.findPlayerTarget(report);
    const { observation, roomId, status, title, anchorName, hostId, category } = report;
    if (!target || !observation || target.targetVersion !== observation.targetVersion ||
        !Number.isSafeInteger(observation.requestSeq) || observation.requestSeq <= (target.lastPlayerRequestSeq ?? 0) ||
        observation.requestSeq > this.nextPlayerRequestSeq || (status !== 'live' && status !== 'offline')) return;

    target.lastPlayerRequestSeq = observation.requestSeq;
    if (this.active.get(target.id) === target) this.playerUpdatesDuringProbe.add(target);
    const previous = this.statuses[target.id];
    const next = { ...previous, status, roomId, checkedAt: Date.now() };
    if (title !== undefined) next.title = title;
    if (anchorName !== undefined) next.anchorName = anchorName;
    if (hostId !== undefined) next.hostId = hostId;
    if (category !== undefined) next.category = category;
    this.statuses[target.id] = next;
    this.emit();
  }

  async refresh(channelIds: Iterable<string>): Promise<Record<string, LiveRoomStatus>> {
    const requested: StatusTarget[] = [];
    for (const id of new Set(channelIds)) {
      const target = this.targets.get(id);
      if (!target) continue;
      requested.push(target);
      if (this.active.get(id) !== target) this.pending.set(id, target);
    }
    if (requested.length === 0) return {};
    do {
      await this.start();
    } while (requested.some((item) => this.pending.get(item.id) === item || this.active.get(item.id) === item));
    return Object.fromEntries(requested.flatMap((target) =>
      this.targets.get(target.id) === target && this.statuses[target.id]
        ? [[target.id, this.statuses[target.id]]]
        : []
    ));
  }

  public async refreshStale(maxAgeMs: number): Promise<void> {
    const cutoff = Date.now() - maxAgeMs;
    const ids = [...this.targets.values()]
      .filter(target => target.lastProbeAt === undefined || target.lastProbeAt <= cutoff)
      .map(target => target.id);
    await this.refresh(ids);
  }

  private start(): Promise<void> {
    this.running ??= Promise.resolve().then(() => this.drain()).finally(() => {
      this.running = null;
      if (this.pending.size) this.start();
    });
    return this.running;
  }

  private async drain(): Promise<void> {
    while (this.pending.size) {
      this.active = this.pending;
      this.pending = new Map();
      const probeAt = Date.now();
      for (const target of this.active.values()) target.lastProbeAt = probeAt;
      const results = await this.probe([...this.active.values()]).catch(() => ({}));
      let changed = false;
      for (const [id, status] of Object.entries(results)) {
        const current = this.targets.get(id);
        if (!status || !current || this.active.get(id)?.targetVersion !== current.targetVersion ||
            this.playerUpdatesDuringProbe.has(current) ||
            status.checkedAt < (this.statuses[id]?.checkedAt ?? 0)) continue;
        this.statuses[id] = status;
        changed = true;
      }
      this.active.clear();
      this.playerUpdatesDuringProbe.clear();
      if (changed) this.emit();
    }
  }

  private emit(): void {
    this.statusSeq += 1;
    this.publish(this.getSnapshot());
  }
}
