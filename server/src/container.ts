import fs from 'node:fs/promises';
import path from 'node:path';
import type { Config } from './config.js';
import { openDatabase, type Db } from './db/database.js';
import type { Logger } from './logger.js';
import { AuthService } from './services/AuthService.js';
import { NodeService } from './services/NodeService.js';
import { OrgService } from './services/OrgService.js';
import { OrgStructureService } from './services/OrgStructureService.js';
import { ShareService } from './services/ShareService.js';
import { SpaceService } from './services/SpaceService.js';
import { UploadService } from './services/UploadService.js';
import type { BlobStore } from './storage/BlobStore.js';
import { LocalBlobStore } from './storage/LocalBlobStore.js';
import { UploadStaging } from './storage/UploadStaging.js';

/** Composition root: every long-lived dependency is built here. */
export interface Services {
  config: Config;
  logger: Logger;
  db: Db;
  blobs: BlobStore;
  staging: UploadStaging;
  auth: AuthService;
  spaces: SpaceService;
  orgs: OrgService;
  structure: OrgStructureService;
  nodes: NodeService;
  shares: ShareService;
  uploads: UploadService;
  close(): void;
}

export async function createServices(config: Config, logger: Logger): Promise<Services> {
  await fs.mkdir(config.dataDir, { recursive: true });
  const db = openDatabase(path.join(config.dataDir, 'metadata.db'));
  const blobs = new LocalBlobStore(path.join(config.dataDir, 'blobs'));
  await blobs.init();
  const staging = new UploadStaging(path.join(config.dataDir, 'staging'));
  await staging.init();

  const spaces = new SpaceService(db);
  const structure = new OrgStructureService(db, logger);
  const orgs = new OrgService(db, spaces, structure, config, logger);
  const auth = new AuthService(db, orgs, spaces, config, logger);
  const nodes = new NodeService(db, spaces, blobs, logger);
  const shares = new ShareService(db, nodes, orgs, logger);
  const uploads = new UploadService(db, nodes, staging, blobs, config, logger);
  const recovered = uploads.recoverInterrupted();
  if (recovered) logger.warn('upload.recovered_interrupted', { count: recovered });

  return { config, logger, db, blobs, staging, auth, spaces, orgs, structure, nodes, shares, uploads, close: () => db.close() };
}

/** Periodic housekeeping: expire abandoned uploads, sign-in sessions and invitations; delete unreferenced blobs. */
export function startMaintenance(services: Services): () => void {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await services.uploads.expireStale();
      services.auth.purgeExpiredSessions();
      services.orgs.purgeExpiredInvitations();
      while ((await services.nodes.drainBlobDeletions()) > 0) {
        /* keep draining */
      }
    } catch (err) {
      services.logger.error('maintenance.failed', { err });
    } finally {
      running = false;
    }
  };
  void run();
  const timer = setInterval(run, services.config.maintenanceIntervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
