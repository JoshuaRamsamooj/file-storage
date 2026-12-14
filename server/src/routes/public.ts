import { Router, type NextFunction, type Request, type Response } from 'express';
import type { NodeService } from '../services/NodeService.js';
import type { ShareService } from '../services/ShareService.js';
import { sendFileContent } from './files.js';
import { id, linkToken, publicListQuery } from './schemas.js';

/**
 * Read-only access through public links; no sign-in. Everything is resolved
 * relative to the linked item, and nothing above it (or any space id) is
 * ever returned. Invalid, expired and disabled links are indistinguishable.
 */
export function publicRoutes(shares: ShareService, nodes: NodeService): Router {
  const r = Router();

  // Shared content should not end up in search engines.
  r.use('/public', (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    next();
  });

  r.get('/public/links/:token', (req, res) => {
    res.json(shares.publicLink(linkToken.parse(req.params.token)));
  });

  r.get('/public/links/:token/nodes', (req, res) => {
    const q = publicListQuery.parse(req.query);
    const result = shares.publicList(linkToken.parse(req.params.token), {
      parentId: q.parentId,
      recursive: q.recursive,
      text: q.q,
      type: q.type,
      category: q.category,
      minSize: q.minSize,
      maxSize: q.maxSize,
      modifiedAfter: q.modifiedAfter,
      modifiedBefore: q.modifiedBefore,
      sort: q.sort,
      order: q.order,
      limit: q.limit,
      offset: q.offset,
    });
    res.json({ ...result, limit: q.limit, offset: q.offset });
  });

  r.get('/public/links/:token/nodes/:id', (req, res) => {
    res.json(shares.publicNode(linkToken.parse(req.params.token), id.parse(req.params.id)));
  });

  r.get('/public/links/:token/files/:id/content', async (req, res) => {
    const node = shares.publicFile(linkToken.parse(req.params.token), id.parse(req.params.id));
    await sendFileContent(req, res, nodes, node);
  });

  return r;
}
