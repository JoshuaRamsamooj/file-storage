import { Router } from 'express';
import type { NodeService } from '../services/NodeService.js';
import {
  createFolderBody,
  deleteBody,
  ensurePathBody,
  id,
  listQuery,
  moveBody,
  renameBody,
} from './schemas.js';

export function nodeRoutes(nodes: NodeService): Router {
  const r = Router();

  /** List a folder or search (recursive=true) with filters, sorting and pagination. */
  r.get('/nodes', (req, res) => {
    const q = listQuery.parse(req.query);
    const result = nodes.list({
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

  r.get('/nodes/:id', (req, res) => {
    res.json(nodes.getWithPath(id.parse(req.params.id)));
  });

  r.patch('/nodes/:id', (req, res) => {
    const { name } = renameBody.parse(req.body);
    res.json(nodes.rename(id.parse(req.params.id), name));
  });

  r.delete('/nodes/:id', (req, res) => {
    nodes.delete([id.parse(req.params.id)]);
    res.status(204).end();
  });

  r.post('/nodes/move', (req, res) => {
    const { ids, targetParentId } = moveBody.parse(req.body);
    res.json({ items: nodes.move(ids, targetParentId) });
  });

  r.post('/nodes/delete', (req, res) => {
    const { ids } = deleteBody.parse(req.body);
    res.json(nodes.delete(ids));
  });

  r.post('/folders', (req, res) => {
    const { parentId, name } = createFolderBody.parse(req.body);
    res.status(201).json(nodes.createFolder(parentId, name));
  });

  /** Creates any missing folders along `path` (used for folder drag-and-drop uploads). */
  r.post('/folders/ensure-path', (req, res) => {
    const { parentId, path } = ensurePathBody.parse(req.body);
    res.json(nodes.ensureFolderPath(parentId, path));
  });

  return r;
}
