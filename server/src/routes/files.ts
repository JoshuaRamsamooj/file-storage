import { pipeline } from 'node:stream/promises';
import { Router, type Request, type Response } from 'express';
import type { NodeRecord } from '../domain.js';
import { rangeNotSatisfiable } from '../errors.js';
import { parseRange } from '../lib/range.js';
import type { NodeService } from '../services/NodeService.js';
import { z } from 'zod';
import { id } from './schemas.js';

function contentDisposition(type: 'attachment' | 'inline', fileName: string): string {
  const fallback = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

const contentQuery = z.object({ disposition: z.enum(['attachment', 'inline']).default('attachment') });

/**
 * How a file may be displayed when opened as a document (new tab / iframe),
 * as opposed to downloaded. Anything not listed is always an attachment, so
 * user-uploaded HTML, SVG, XML etc. can never execute as a page on our origin.
 *  - 'sandboxed': rendered inside a CSP sandbox (no scripts, opaque origin).
 *  - 'pdf': browsers refuse to run their PDF viewer in a sandboxed document,
 *    so PDFs get a CSP that only restricts framing. PDF scripting runs in the
 *    viewer's own sandbox, never with access to this origin.
 */
function inlinePolicy(mime: string | null): { kind: 'sandboxed' | 'pdf'; contentType: string } | null {
  const m = (mime ?? '').toLowerCase();
  if (m === 'application/pdf') return { kind: 'pdf', contentType: m };
  if (m === 'text/plain') return { kind: 'sandboxed', contentType: 'text/plain; charset=utf-8' };
  if (/^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(m)) return { kind: 'sandboxed', contentType: m };
  if (/^(video|audio)\/[a-z0-9.+-]+$/.test(m)) return { kind: 'sandboxed', contentType: m };
  return null;
}

export function fileRoutes(nodes: NodeService): Router {
  const r = Router();

  r.get('/files/:id/content', async (req, res) => {
    await sendFileContent(req, res, nodes, nodes.getNode(req.principal, id.parse(req.params.id)));
  });

  return r;
}

/**
 * Streams the content of a file the caller has already been authorized to
 * read. Supports Range/If-Range so downloads can resume and media can seek.
 * `?disposition=inline` displays safe types in the browser (used by the
 * built-in viewer); everything else is downloaded.
 */
export async function sendFileContent(req: Request, res: Response, nodes: NodeService, node: NodeRecord): Promise<void> {
  const { disposition } = contentQuery.parse(req.query);
  const etag = `"${node.checksumSha256 ?? node.id}"`;
  const inline = disposition === 'inline' ? inlinePolicy(node.mimeType) : null;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', new Date(node.updatedAt).toUTCString());
  res.setHeader('Cache-Control', 'private, no-cache');
  res.setHeader('Content-Disposition', contentDisposition(inline ? 'inline' : 'attachment', node.name));
  if (inline?.kind === 'pdf') {
    res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
  } else {
    // Content is user-supplied: never let a browser render it as part of our origin.
    res.setHeader('Content-Security-Policy', `default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox${inline ? "; frame-ancestors 'self'" : ''}`);
  }
  // The viewer embeds inline content in a same-origin frame.
  if (inline) res.setHeader('X-Frame-Options', 'SAMEORIGIN');

  if (req.header('if-none-match') === etag) {
    res.status(304).end();
    return;
  }

  let range = node.size > 0 ? parseRange(req.header('range'), node.size) : null;
  const ifRange = req.header('if-range');
  if (ifRange && ifRange !== etag) range = null; // content changed: send it all
  if (range === 'unsatisfiable') {
    res.setHeader('Content-Range', `bytes */${node.size}`);
    throw rangeNotSatisfiable(node.size);
  }

  const { stream } = await nodes.openContent(node, range);
  // Attachments keep their real type (used by <img>/<video>/fetch in the viewer;
  // nosniff is set globally). Inline documents get the vetted type.
  res.setHeader('Content-Type', inline?.contentType ?? node.mimeType ?? 'application/octet-stream');
  if (range) {
    res.status(206);
    res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${node.size}`);
    res.setHeader('Content-Length', String(range.end - range.start + 1));
  } else {
    res.setHeader('Content-Length', String(node.size));
  }
  if (req.method === 'HEAD') {
    stream.destroy();
    res.end();
    return;
  }
  try {
    await pipeline(stream, res);
  } catch (err) {
    // Client disconnects mid-download are routine; anything else is logged.
    if ((err as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      req.log.warn('download.failed', { fileId: node.id, err });
    }
  }
}
