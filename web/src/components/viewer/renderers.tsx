import { useEffect, useMemo, useState } from 'react';
import { errorMessage } from '../../api/errors';
import type { ViewerFile } from '../../api/types';
import { useContentSource } from './ContentSource';
import { formatBytes } from '../../lib/format';
import {
  CSV_PREVIEW_ROWS,
  TEXT_PREVIEW_BYTES,
  decodeTextPreview,
  delimiterFor,
  formatJson,
  looksBinary,
  parseDelimited,
} from '../../viewer/preview';
import { FORMAT_LABELS, diagnoseImage, isTransient, type ImageProblem } from '../../viewer/diagnose';
import { Icon, NodeIcon } from '../Icon';

export function Unsupported({ node, message, onDownload }: { node: ViewerFile; message: string; onDownload: (n: ViewerFile) => void }) {
  return (
    <div className="viewer-message">
      <NodeIcon type="file" category={node.category} />
      <p>{message}</p>
      <button className="btn btn-primary" onClick={() => onDownload(node)}>
        <Icon name="download" /> Download ({formatBytes(node.size)})
      </button>
    </div>
  );
}

export function ImageView({
  node,
  onDetail,
  onDownload,
}: {
  node: ViewerFile;
  onDetail: (d: string) => void;
  onDownload: (n: ViewerFile) => void;
}) {
  const [fit, setFit] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<'loading' | 'diagnosing' | 'ready' | 'failed'>('loading');
  const [problem, setProblem] = useState<ImageProblem | null>(null);
  // A changed URL forces a fresh request, so a retry can't be served a bad cached copy.
  const content = useContentSource();
  const src = attempt === 0 ? content.downloadUrl(node.id) : `${content.downloadUrl(node.id)}?attempt=${attempt}`;

  useEffect(() => {
    if (state !== 'diagnosing') return;
    const ctl = new AbortController();
    diagnoseImage(content, node, ctl.signal)
      .then((p) => {
        if (attempt === 0 && isTransient(p)) {
          setAttempt(1); // one automatic retry
          setState('loading');
        } else {
          setProblem(p);
          setState('failed');
        }
      })
      .catch(() => {});
    return () => ctl.abort();
  }, [state, attempt, node, content]);

  const retry = () => {
    setProblem(null);
    setAttempt((a) => a + 1);
    setState('loading');
  };

  if (state === 'diagnosing') return <div className="viewer-spinner" aria-label="Checking the file" />;
  if (state === 'failed' && problem) return <ImageProblemView node={node} problem={problem} onRetry={retry} onDownload={onDownload} />;

  return (
    <div className={`image-view ${fit ? 'fit' : 'actual'}`}>
      {state === 'loading' && <div className="viewer-spinner" aria-label="Loading" />}
      <img
        key={src}
        src={src}
        alt={node.name}
        draggable={false}
        style={state === 'loading' ? { visibility: 'hidden' } : undefined}
        title={fit ? 'Click to view actual size' : 'Click to fit to screen'}
        onClick={() => setFit((f) => !f)}
        onLoad={(e) => {
          setState('ready');
          onDetail(`${e.currentTarget.naturalWidth} × ${e.currentTarget.naturalHeight}`);
        }}
        onError={() => setState('diagnosing')}
      />
    </div>
  );
}

function ImageProblemView({
  node,
  problem,
  onRetry,
  onDownload,
}: {
  node: ViewerFile;
  problem: ImageProblem;
  onRetry: () => void;
  onDownload: (n: ViewerFile) => void;
}) {
  const ext = node.name.includes('.') ? node.name.split('.').pop()!.toUpperCase() : 'image';
  let message: string;
  let canRetry = false;
  let canDownload = true;
  switch (problem.kind) {
    case 'unauthorized':
      message = 'Your session has ended. Sign in again to view this file.';
      canDownload = false;
      break;
    case 'missing':
      message = 'This file no longer exists. It may have been deleted.';
      canDownload = false;
      break;
    case 'server':
      message = `The server couldn’t provide this file’s content (error ${problem.status}).${problem.requestId ? ` Reference: ${problem.requestId}` : ''}`;
      canRetry = true;
      break;
    case 'network':
      message = 'The image couldn’t be loaded because of a network problem.';
      canRetry = true;
      break;
    case 'wrong-content':
      message = problem.actual
        ? `This file is named “${node.name}”, but it’s actually ${FORMAT_LABELS[problem.actual]}, which your browser can’t display here.`
        : `This file is named “${node.name}”, but its contents aren’t a recognizable image.`;
      break;
    case 'too-large':
      message = `This image is ${problem.width.toLocaleString()} × ${problem.height.toLocaleString()} pixels, too large for the browser to display.`;
      break;
    case 'undecodable':
      message = `Your browser couldn’t decode this ${problem.format === ext.toLowerCase() ? ext : FORMAT_LABELS[problem.format]}${
        problem.width ? ` (${problem.width.toLocaleString()} × ${problem.height!.toLocaleString()})` : ''
      }. The file may be damaged or incomplete.`;
      canRetry = true;
      break;
  }
  return (
    <div className="viewer-message" role="alert">
      <NodeIcon type="file" category={node.category} />
      <p>{message}</p>
      <div className="viewer-message-actions">
        {canRetry && (
          <button className="btn" onClick={onRetry}>
            <Icon name="retry" /> Try again
          </button>
        )}
        {canDownload && (
          <button className="btn btn-primary" onClick={() => onDownload(node)}>
            <Icon name="download" /> Download ({formatBytes(node.size)})
          </button>
        )}
      </div>
    </div>
  );
}

export function MediaView({
  kind,
  url,
  node,
  onDownload,
}: {
  kind: 'video' | 'audio';
  url: string;
  node: ViewerFile;
  onDownload: (n: ViewerFile) => void;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return <Unsupported node={node} onDownload={onDownload} message={`This ${kind} format can’t be played in your browser.`} />;
  }
  // Streams with Range requests, so seeking works without downloading everything.
  return kind === 'video' ? (
    <video className="media-view" src={url} controls preload="metadata" onError={() => setFailed(true)} />
  ) : (
    <div className="audio-view">
      <NodeIcon type="file" category="audio" />
      <audio src={url} controls preload="metadata" onError={() => setFailed(true)} />
    </div>
  );
}

export function PdfView({ node }: { node: ViewerFile }) {
  const content = useContentSource();
  return (
    <div className="pdf-view">
      <iframe src={content.inlineUrl(node.id)} title={node.name} />
    </div>
  );
}

type TextState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'binary' }
  | { status: 'ready'; text: string; truncated: boolean };

export function TextView({
  node,
  kind,
  onDetail,
  onDownload,
}: {
  node: ViewerFile;
  kind: 'text' | 'json' | 'csv';
  onDetail: (d: string) => void;
  onDownload: (n: ViewerFile) => void;
}) {
  const [state, setState] = useState<TextState>({ status: 'loading' });
  const [wrap, setWrap] = useState(false);
  const [raw, setRaw] = useState(false);
  const source = useContentSource();

  useEffect(() => {
    const ctl = new AbortController();
    source
      .readHead(node.id, node.size, TEXT_PREVIEW_BYTES, ctl.signal)
      .then(({ bytes, truncated }) => {
        if (looksBinary(bytes)) setState({ status: 'binary' });
        else setState({ status: 'ready', text: decodeTextPreview(bytes, truncated), truncated });
      })
      .catch((err) => {
        if (err?.name !== 'AbortError') setState({ status: 'error', message: errorMessage(err) });
      });
    return () => ctl.abort();
  }, [node.id, node.size, source]);

  const content = useMemo(() => {
    if (state.status !== 'ready') return null;
    if (kind === 'json' && !state.truncated) return formatJson(state.text).text;
    return state.text;
  }, [state, kind]);

  const table = useMemo(
    () => (kind === 'csv' && state.status === 'ready' ? parseDelimited(state.text, delimiterFor(node.name)) : null),
    [kind, state, node.name],
  );

  useEffect(() => {
    if (table) onDetail(`${Math.max(0, table.rows.length - 1).toLocaleString()}${table.complete && !(state.status === 'ready' && state.truncated) ? '' : '+'} rows`);
    else if (content !== null) onDetail(`${countLines(content).toLocaleString()} lines`);
  }, [table, content, state, onDetail]);

  if (state.status === 'loading') return <div className="viewer-spinner" aria-label="Loading" />;
  if (state.status === 'error') return <div className="viewer-message"><p>Couldn’t load the preview: {state.message}</p></div>;
  if (state.status === 'binary') {
    return <Unsupported node={node} onDownload={onDownload} message="This file looks like binary data and can’t be shown as text." />;
  }

  const truncatedNote = state.truncated && (
    <div className="viewer-note">
      Showing the first {formatBytes(TEXT_PREVIEW_BYTES)} of {formatBytes(node.size)}.{' '}
      <button className="link" onClick={() => onDownload(node)}>Download the full file</button>
    </div>
  );

  if (table && !raw) {
    const [header = [], ...body] = table.rows;
    const columns = Math.max(header.length, ...body.map((r) => r.length));
    return (
      <div className="doc-view">
        <div className="doc-toolbar">
          <button className="btn btn-small" onClick={() => setRaw(true)}>Show raw text</button>
          {!table.complete && <span className="muted">Showing the first {CSV_PREVIEW_ROWS.toLocaleString()} rows</span>}
        </div>
        {truncatedNote}
        <div className="doc-scroll">
          <table className="csv-table">
            <thead>
              <tr>
                <th className="row-num">#</th>
                {Array.from({ length: columns }, (_, i) => <th key={i}>{header[i] ?? ''}</th>)}
              </tr>
            </thead>
            <tbody>
              {body.map((r, ri) => (
                <tr key={ri}>
                  <td className="row-num">{ri + 1}</td>
                  {Array.from({ length: columns }, (_, i) => <td key={i}>{r[i] ?? ''}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  const text = content ?? '';
  return (
    <div className="doc-view">
      <div className="doc-toolbar">
        <label className="checkbox-label">
          <input type="checkbox" checked={wrap} onChange={(e) => setWrap(e.target.checked)} /> Wrap lines
        </label>
        {kind === 'csv' && <button className="btn btn-small" onClick={() => setRaw(false)}>Show table</button>}
      </div>
      {truncatedNote}
      <div className="doc-scroll">
        <div className={`code-view ${wrap ? 'wrap' : ''}`}>
          {/* Line numbers are a separate column; hidden when wrapping since lines no longer align. */}
          {!wrap && <pre className="gutter" aria-hidden="true">{lineNumbers(text)}</pre>}
          <pre className="code">{text || ' '}</pre>
        </div>
      </div>
    </div>
  );
}

function countLines(text: string): number {
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function lineNumbers(text: string): string {
  const n = countLines(text);
  let out = '';
  for (let i = 1; i <= n; i++) out += i + '\n';
  return out;
}
