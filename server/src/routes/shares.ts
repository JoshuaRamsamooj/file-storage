import { Router } from 'express';
import type { ShareService } from '../services/ShareService.js';
import { id, linkBody, shareBody, shareRoleBody } from './schemas.js';

/** Sharing items with users and through public links (signed-in side). */
export function shareRoutes(shares: ShareService): Router {
  const r = Router();

  /** Who an item is shared with, its public link, and the policy that applies (space members only). */
  r.get('/nodes/:id/sharing', (req, res) => {
    res.json(shares.getSharing(req.principal, id.parse(req.params.id)));
  });

  /** Shares an item with a user by email (any organization), or changes their role. */
  r.post('/nodes/:id/shares', (req, res) => {
    const { email, role } = shareBody.parse(req.body);
    const { share, created } = shares.shareWithUser(req.principal, id.parse(req.params.id), email, role);
    res.status(created ? 201 : 200).json(share);
  });

  r.patch('/shares/:id', (req, res) => {
    const { role } = shareRoleBody.parse(req.body);
    res.json(shares.updateShare(req.principal, id.parse(req.params.id), role));
  });

  /** Revoke a share (space members), or remove an item from "Shared with me" (the recipient). */
  r.delete('/shares/:id', (req, res) => {
    shares.removeShare(req.principal, id.parse(req.params.id));
    res.status(204).end();
  });

  /** Creates the item's public link, or changes its expiry. */
  r.put('/nodes/:id/link', (req, res) => {
    const { expiresAt } = linkBody.parse(req.body ?? {});
    const { link, created } = shares.setLink(req.principal, id.parse(req.params.id), expiresAt);
    res.status(created ? 201 : 200).json(link);
  });

  r.delete('/nodes/:id/link', (req, res) => {
    shares.removeLink(req.principal, id.parse(req.params.id));
    res.status(204).end();
  });

  r.get('/shared-with-me', (req, res) => {
    res.json({ items: shares.sharedWithMe(req.principal) });
  });

  return r;
}
