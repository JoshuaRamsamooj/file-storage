import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Services } from './container.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { requireAuth, requireSameOrigin } from './middleware/auth.js';
import { compressJson } from './middleware/compression.js';
import { cors, requestContext, securityHeaders } from './middleware/requestContext.js';
import { authRoutes } from './routes/auth.js';
import { fileRoutes } from './routes/files.js';
import { nodeRoutes } from './routes/nodes.js';
import { orgRoutes } from './routes/org.js';
import { orgStructureRoutes } from './routes/orgStructure.js';
import { publicRoutes } from './routes/public.js';
import { shareRoutes } from './routes/shares.js';
import { uploadRoutes } from './routes/uploads.js';

export function createApp(services: Services): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');

  app.use(requestContext(services.logger));
  app.use(securityHeaders());

  const api = express.Router();
  api.use(cors(services.config.corsOrigins));
  // Only JSON bodies are parsed; upload chunks are streamed raw to disk.
  api.use(express.json({ limit: '1mb', type: 'application/json' }));
  api.use(compressJson());
  api.get('/health', (_req, res) => {
    services.db.prepare('SELECT 1').get();
    res.json({ status: 'ok' });
  });
  api.use(requireSameOrigin(services.config.corsOrigins));
  api.use(authRoutes(services.auth, services.orgs, services.config));
  api.use(publicRoutes(services.shares, services.nodes));
  // Everything below requires a signed-in user.
  api.use(requireAuth(services.auth));
  api.use(orgRoutes(services.orgs, services.spaces));
  api.use(orgStructureRoutes(services.structure));
  api.use(nodeRoutes(services.nodes));
  api.use(fileRoutes(services.nodes));
  api.use(shareRoutes(services.shares));
  api.use(uploadRoutes(services.uploads));
  api.use(notFoundHandler);
  app.use('/api', api);

  const webDist = services.config.webDistDir;
  if (webDist) {
    app.use(express.static(webDist, { index: false, maxAge: '1h' }));
    // SPA fallback: unknown GETs render the app shell.
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      res.sendFile(path.join(webDist, 'index.html'));
    });
  }

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
