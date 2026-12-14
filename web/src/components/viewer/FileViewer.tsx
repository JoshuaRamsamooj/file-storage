import { useEffect, useRef, useState } from 'react';
import type { ViewerFile } from '../../api/types';
import { formatBytes, typeLabel } from '../../lib/format';
import { OPENABLE_KINDS, previewKind } from '../../viewer/preview';
import { Icon, NodeIcon } from '../Icon';
import { useContentSource } from './ContentSource';
import { ImageView, MediaView, PdfView, TextView, Unsupported } from './renderers';

interface Props<T extends ViewerFile> {
  /** Files that can be stepped through with ←/→ (usually the current listing). */
  files: T[];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  onDownload: (node: T) => void;
}

/** Full-screen viewer for images, video, audio, PDFs, text/code, JSON and CSV. */
export function FileViewer<T extends ViewerFile>({ files, index, onIndexChange, onClose, onDownload: download }: Props<T>) {
  const node = files[index]!;
  const content = useContentSource();
  const onDownload = () => download(node);
  const kind = previewKind(node);
  const [detail, setDetail] = useState<string | null>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const hasPrev = index > 0;
  const hasNext = index < files.length - 1;

  useEffect(() => setDetail(null), [node.id]);

  // Focus the dialog on open; give focus back to where it was on close.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    closeBtn.current?.focus();
    return () => previous?.focus?.();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      // Leave arrow keys to media controls and form fields.
      if ((e.target as HTMLElement).closest('video, audio, input, select, textarea')) return;
      if (e.key === 'ArrowLeft' && hasPrev) onIndexChange(index - 1);
      if (e.key === 'ArrowRight' && hasNext) onIndexChange(index + 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, hasPrev, hasNext, onClose, onIndexChange]);

  // Warm the cache for neighbouring images so stepping through photos is instant.
  useEffect(() => {
    for (const n of [files[index - 1], files[index + 1]]) {
      if (n && previewKind(n) === 'image') new Image().src = content.downloadUrl(n.id);
    }
  }, [files, index, content]);

  const meta = [typeLabel(node.mimeType, node.type), formatBytes(node.size), detail].filter(Boolean).join(' · ');
  const url = content.downloadUrl(node.id);

  return (
    <div className="viewer" role="dialog" aria-modal="true" aria-label={`Preview of ${node.name}`}>
      <header className="viewer-header">
        <div className="viewer-title">
          <NodeIcon type="file" category={node.category} />
          <div className="viewer-title-text">
            <span className="viewer-name" title={node.name}>{node.name}</span>
            <span className="viewer-meta">{meta}</span>
          </div>
        </div>
        <div className="viewer-actions">
          {files.length > 1 && (
            <span className="viewer-counter" aria-live="polite">
              {index + 1} / {files.length}
            </span>
          )}
          {OPENABLE_KINDS.has(kind) && (
            <a className="viewer-btn" href={content.inlineUrl(node.id)} target="_blank" rel="noopener noreferrer" title="Open in new tab">
              <Icon name="external" /> <span>Open</span>
            </a>
          )}
          <button className="viewer-btn" onClick={onDownload} title="Download">
            <Icon name="download" /> <span>Download</span>
          </button>
          <button ref={closeBtn} className="viewer-btn icon-only" onClick={onClose} title="Close (Esc)" aria-label="Close preview">
            <Icon name="close" size={18} />
          </button>
        </div>
      </header>

      <div className="viewer-stage" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        {/* key: remount per file so each renderer starts with fresh state */}
        {kind === 'image' && <ImageView key={node.id} node={node} onDetail={setDetail} onDownload={onDownload} />}
        {(kind === 'video' || kind === 'audio') && <MediaView key={node.id} kind={kind} url={url} node={node} onDownload={onDownload} />}
        {kind === 'pdf' && <PdfView key={node.id} node={node} />}
        {(kind === 'text' || kind === 'json' || kind === 'csv') && (
          <TextView key={node.id} node={node} kind={kind} onDetail={setDetail} onDownload={onDownload} />
        )}
        {kind === 'none' && <Unsupported node={node} onDownload={onDownload} message="No preview available for this file type." />}
      </div>

      {hasPrev && (
        <button className="viewer-nav prev" onClick={() => onIndexChange(index - 1)} aria-label="Previous file" title="Previous (←)">
          <Icon name="left" size={28} />
        </button>
      )}
      {hasNext && (
        <button className="viewer-nav next" onClick={() => onIndexChange(index + 1)} aria-label="Next file" title="Next (→)">
          <Icon name="right" size={28} />
        </button>
      )}
    </div>
  );
}
