import { Router } from 'express';
import type { UploadService } from '../services/UploadService.js';
import { chunkParams, completeUploadBody, createUploadBody, id, sha256Header } from './schemas.js';

export function uploadRoutes(uploads: UploadService): Router {
  const r = Router();

  r.post('/uploads', (req, res) => {
    const body = createUploadBody.parse(req.body);
    res.status(201).json(uploads.create(req.principal.id, body));
  });

  r.get('/uploads/:id', (req, res) => {
    res.json(uploads.get(id.parse(req.params.id), req.principal.id));
  });

  /** Raw chunk bytes (application/octet-stream). Idempotent; optional X-Chunk-Sha256 is verified. */
  r.put('/uploads/:id/chunks/:index', async (req, res) => {
    const { id: uploadId, index } = chunkParams.parse(req.params);
    const sha256 = sha256Header.parse(req.header('x-chunk-sha256'));
    const lengthHeader = req.header('content-length');
    const contentLength = lengthHeader !== undefined ? Number(lengthHeader) : undefined;
    const result = await uploads.putChunk(uploadId, req.principal.id, index, req, { contentLength, sha256 });
    res.json(result);
  });

  r.post('/uploads/:id/complete', async (req, res) => {
    const opts = completeUploadBody.parse(req.body ?? {});
    res.json(await uploads.complete(id.parse(req.params.id), req.principal.id, opts));
  });

  r.delete('/uploads/:id', async (req, res) => {
    await uploads.abort(id.parse(req.params.id), req.principal.id);
    res.status(204).end();
  });

  return r;
}
