import { gzip } from 'node:zlib';
import type { NextFunction, Request, Response } from 'express';

/**
 * Gzips JSON responses larger than `minBytes` for clients that accept it.
 * Compression runs on the libuv thread pool, so it doesn't block the event
 * loop. File downloads don't go through res.json and are never compressed
 * (they're often compressed already, and Range requests address raw bytes).
 */
export function compressJson(minBytes = 1024) {
  return (req: Request, res: Response, next: NextFunction) => {
    const accepts = /\bgzip\b/i.test(req.header('accept-encoding') ?? '');
    const send = res.json.bind(res);
    res.json = ((body: unknown) => {
      res.vary('Accept-Encoding');
      const text = JSON.stringify(body);
      if (!accepts || req.method === 'HEAD' || Buffer.byteLength(text) < minBytes) return send(body);
      gzip(text, (err, buf) => {
        if (err) return next(err);
        if (res.headersSent) return;
        res.type('json');
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Length', buf.length);
        res.end(buf);
      });
      return res;
    }) as Response['json'];
    next();
  };
}
