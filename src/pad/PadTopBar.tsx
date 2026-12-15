import { Library, LockKeyhole, Maximize, Volume2, VolumeX } from 'lucide-react';
import type { PadLayoutMode } from '../shared/types';
import type { PadWorkspace } from './pad-storage';
import type { PadConnection } from './usePadConnection';

const LAYOUTS: { value: PadLayoutMode; dock?: 1 | 2; label: string }[] = [
  { value: 'single', label: '单屏' },
  { value: 'split-h', label: '左右' },
  { value: 'split-v', label: '上下' },
  { value: 'stage', dock: 1, label: '导播 1+1' },
  { value: 'stage', dock: 2, label: '导播 1+2' },
];

export function PadTopBar({ workspace, liveCount, phase, onLibrary, onLayout, onMute, onLock, onImmersive }: {
  workspace: PadWorkspace;
  liveCount: number;
  phase: PadConnection['phase'];
  onLibrary: () => void;
  onLayout: (layout: PadLayoutMode, dock?: 1 | 2) => void;
  onMute: () => void;
  onLock: () => void;
  onImmersive: () => void;
}) {
  return (
    <header className="pad-topbar">
      <div className="pad-topbar-main">
        <button type="button" className="pad-library-trigger" onClick={onLibrary}>
          <Library size={19} /><span>主播库</span>
          {liveCount > 0 && <span className="pad-live-count" aria-label={`${liveCount} 路开播`}>{liveCount}</span>}
        </button>
        <div className="pad-topbar-actions">
          <span className="pad-connection" data-online={phase === 'connected'} role="status">
            <i />{phase === 'connected' ? '已连接' : phase === 'reconnecting' ? '重新连接中' : '连接中'}
          </span>
          <button type="button" className="pad-icon-btn" onClick={onMute} aria-pressed={workspace.globalMuted}
            aria-label={workspace.globalMuted ? '取消全局静音' : '全局静音'}>
            {workspace.globalMuted ? <VolumeX size={19} /> : <Volume2 size={19} />}
          </button>
          <button type="button" className="pad-icon-btn" onClick={onLock} aria-label="锁定触控">
            <LockKeyhole size={18} />
          </button>
          <button type="button" className="pad-icon-btn" onClick={onImmersive} aria-label="沉浸模式">
            <Maximize size={18} />
          </button>
        </div>
      </div>
      <div className="pad-layouts" aria-label="播放布局" role="group">
        {LAYOUTS.map(({ value, dock, label }) => (
          <button key={label} type="button" onClick={() => onLayout(value, dock)}
            aria-pressed={workspace.layout === value && (dock === undefined || workspace.stageDockCount === dock)}>
            {label}
          </button>
        ))}
      </div>
    </header>
  );
}
