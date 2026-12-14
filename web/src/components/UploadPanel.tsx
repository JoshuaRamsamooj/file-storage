import { useRef, useState } from 'react';
import { useUploads } from '../hooks/useUploads';
import { formatBytes, formatDuration } from '../lib/format';
import type { UploadItem, UploadManager, UploadStatus } from '../upload/UploadManager';
import { Icon } from './Icon';
import { useToast } from './Toasts';

const STATUS_LABEL: Record<UploadStatus, string> = {
  queued: 'Waiting',
  preparing: 'Preparing',
  uploading: 'Uploading',
  retrying: 'Connection problem — retrying',
  offline: 'Offline — will resume automatically',
  paused: 'Paused',
  completing: 'Finalizing',
  done: 'Done',
  error: 'Failed',
  canceled: 'Canceled',
};

export function UploadPanel({ manager }: { manager: UploadManager }) {
  const items = useUploads(manager);
  const toast = useToast();
  const [collapsed, setCollapsed] = useState(false);
  const resumeInput = useRef<HTMLInputElement>(null);
  const [resumeTarget, setResumeTarget] = useState<ReturnType<UploadManager['interrupted']>[number] | null>(null);
  const interrupted = manager.interrupted();

  if (items.length === 0 && interrupted.length === 0) return null;

  const active = items.filter((i) => !['done', 'canceled', 'error', 'paused'].includes(i.status));
  const totalBytes = active.reduce((s, i) => s + i.size, 0);
  const sentBytes = active.reduce((s, i) => s + i.bytesUploaded, 0);
  const speed = active.reduce((s, i) => s + i.speed, 0);
  const failed = items.filter((i) => i.status === 'error').length;
  const title = active.length
    ? `Uploading ${active.length} item${active.length === 1 ? '' : 's'} — ${Math.floor((sentBytes / Math.max(totalBytes, 1)) * 100)}%`
    : failed
      ? `${failed} upload${failed === 1 ? '' : 's'} failed`
      : 'Uploads';

  return (
    <section className={`upload-panel ${collapsed ? 'collapsed' : ''}`} aria-label="Uploads">
      <header>
        <button className="upload-title" onClick={() => setCollapsed((c) => !c)} aria-expanded={!collapsed}>
          <Icon name="chevron" size={12} className={collapsed ? '' : 'rot90'} />
          <span>{title}</span>
          {active.length > 0 && speed > 0 && (
            <span className="muted"> · {formatBytes(speed)}/s · {formatDuration((totalBytes - sentBytes) / speed)} left</span>
          )}
        </button>
        <div className="upload-header-actions">
          {active.length > 0 && <button className="btn btn-small" onClick={() => manager.pauseAll()}>Pause all</button>}
          {items.some((i) => i.status === 'paused' || i.status === 'error') && (
            <button className="btn btn-small" onClick={() => manager.resumeAll()}>Resume all</button>
          )}
          {items.some((i) => i.status === 'done' || i.status === 'canceled') && (
            <button className="btn btn-small" onClick={() => manager.clearFinished()}>Clear finished</button>
          )}
        </div>
      </header>
      {!collapsed && (
        <ul className="upload-list">
          {interrupted.map((rec) => (
            <li key={rec.fingerprint} className="upload-item interrupted">
              <div className="upload-row">
                <span className="upload-name" title={rec.fileName}>{rec.fileName}</span>
                <span className="muted">{formatBytes(rec.size)}</span>
              </div>
              <div className="upload-row">
                <span className="upload-status warn">Interrupted — select the file again to resume</span>
                <span className="upload-actions">
                  <button
                    className="btn btn-small"
                    onClick={() => {
                      setResumeTarget(rec);
                      resumeInput.current?.click();
                    }}
                  >
                    Resume…
                  </button>
                  <button className="icon-btn" title="Discard" aria-label="Discard" onClick={() => manager.discardInterrupted(rec.fingerprint)}>
                    <Icon name="close" />
                  </button>
                </span>
              </div>
            </li>
          ))}
          {items.map((item) => (
            <UploadRow key={item.id} item={item} manager={manager} />
          ))}
        </ul>
      )}
      <input
        ref={resumeInput}
        type="file"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (!file || !resumeTarget) return;
          if (file.name !== resumeTarget.fileName || file.size !== resumeTarget.size) {
            toast(`That is not "${resumeTarget.fileName}" (${formatBytes(resumeTarget.size)})`, 'error');
            return;
          }
          manager.add([
            { file, spaceId: resumeTarget.spaceId!, parentId: resumeTarget.parentId, relativeDir: resumeTarget.relativeDir ?? [] },
          ]);
          setResumeTarget(null);
        }}
      />
    </section>
  );
}

function UploadRow({ item, manager }: { item: UploadItem; manager: UploadManager }) {
  const pct = item.size === 0 ? (item.status === 'done' ? 100 : 0) : Math.floor((item.bytesUploaded / item.size) * 100);
  const running = ['queued', 'preparing', 'uploading', 'retrying', 'offline', 'completing'].includes(item.status);
  const where = item.relativeDir.length ? `${item.relativeDir.join('/')}/` : '';
  return (
    <li className={`upload-item status-${item.status}`}>
      <div className="upload-row">
        <span className="upload-name" title={where + item.fileName}>
          {where && <span className="muted">{where}</span>}
          {item.fileName}
        </span>
        <span className="muted">
          {item.status === 'done' ? formatBytes(item.size) : `${formatBytes(item.bytesUploaded)} / ${formatBytes(item.size)}`}
        </span>
      </div>
      <div className="progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
        <div className="progress-bar" style={{ width: `${pct}%` }} />
      </div>
      <div className="upload-row">
        <span className={`upload-status ${item.status === 'error' ? 'error' : item.status === 'retrying' || item.status === 'offline' ? 'warn' : ''}`}>
          {item.status === 'error' ? item.error ?? 'Failed' : STATUS_LABEL[item.status]}
          {item.status === 'uploading' && item.speed > 0 && ` · ${formatBytes(item.speed)}/s`}
          {item.resumed && running && ' · resumed'}
        </span>
        <span className="upload-actions">
          {running && item.status !== 'completing' && (
            <button className="icon-btn" title="Pause" aria-label={`Pause ${item.fileName}`} onClick={() => manager.pause(item.id)}>
              <Icon name="pause" />
            </button>
          )}
          {item.status === 'paused' && (
            <button className="icon-btn" title="Resume" aria-label={`Resume ${item.fileName}`} onClick={() => manager.resume(item.id)}>
              <Icon name="play" />
            </button>
          )}
          {item.status === 'error' && (
            <button className="icon-btn" title="Retry" aria-label={`Retry ${item.fileName}`} onClick={() => manager.retry(item.id)}>
              <Icon name="retry" />
            </button>
          )}
          {item.status !== 'done' && item.status !== 'canceled' && (
            <button className="icon-btn" title="Cancel" aria-label={`Cancel ${item.fileName}`} onClick={() => manager.cancel(item.id)}>
              <Icon name="close" />
            </button>
          )}
        </span>
      </div>
    </li>
  );
}
