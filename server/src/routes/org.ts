import { Router } from 'express';
import type { OrgService } from '../services/OrgService.js';
import type { SpaceService } from '../services/SpaceService.js';
import {
  createGroupBody,
  createInvitationBody,
  groupMemberParams,
  id,
  memberRoleBody,
  membersQuery,
  renameGroupBody,
  updateOrgBody,
} from './schemas.js';

/**
 * Organization (tenant) endpoints. Everything except reading the
 * organization and listing one's spaces requires the admin role; the service
 * enforces it.
 */
export function orgRoutes(orgs: OrgService, spaces: SpaceService): Router {
  const r = Router();

  /** Spaces the caller can use: personal, the organization's, and their groups'. */
  r.get('/spaces', (req, res) => {
    res.json({ items: spaces.listAccessible(req.principal) });
  });

  r.get('/org', (req, res) => {
    res.json({ organization: orgs.getOrganization(req.principal.orgId) });
  });

  /** Rename and/or change the sharing policy. */
  r.patch('/org', (req, res) => {
    res.json({ organization: orgs.updateOrganization(req.principal, updateOrgBody.parse(req.body)) });
  });

  // ---------------------------------------------------------------- members

  /** Members by name, paged and searchable: {items, total}. */
  r.get('/org/members', (req, res) => {
    res.json(orgs.listMembers(req.principal, membersQuery.parse(req.query)));
  });

  r.patch('/org/members/:id', (req, res) => {
    const { role } = memberRoleBody.parse(req.body);
    res.json(orgs.setMemberRole(req.principal, id.parse(req.params.id), role));
  });

  r.delete('/org/members/:id', (req, res) => {
    orgs.removeMember(req.principal, id.parse(req.params.id));
    res.status(204).end();
  });

  // ---------------------------------------------------------------- invitations

  r.get('/org/invitations', (req, res) => {
    res.json({ items: orgs.listInvitations(req.principal) });
  });

  /** Returns the invitation and its one-time token (the client turns it into a link). */
  r.post('/org/invitations', (req, res) => {
    res.status(201).json(orgs.createInvitation(req.principal, createInvitationBody.parse(req.body)));
  });

  r.delete('/org/invitations/:id', (req, res) => {
    orgs.revokeInvitation(req.principal, id.parse(req.params.id));
    res.status(204).end();
  });

  // ---------------------------------------------------------------- groups

  r.get('/org/groups', (req, res) => {
    res.json({ items: orgs.listGroups(req.principal) });
  });

  r.post('/org/groups', (req, res) => {
    const { name, memberIds } = createGroupBody.parse(req.body);
    res.status(201).json(orgs.createGroup(req.principal, name, memberIds));
  });

  r.patch('/org/groups/:id', (req, res) => {
    const { name } = renameGroupBody.parse(req.body);
    res.json(orgs.renameGroup(req.principal, id.parse(req.params.id), name));
  });

  r.delete('/org/groups/:id', (req, res) => {
    orgs.deleteGroup(req.principal, id.parse(req.params.id));
    res.status(204).end();
  });

  /** A group's members by name, paged and searchable: {items, total}. */
  r.get('/org/groups/:id/members', (req, res) => {
    res.json(orgs.listGroupMembers(req.principal, id.parse(req.params.id), membersQuery.parse(req.query)));
  });

  r.put('/org/groups/:id/members/:userId', (req, res) => {
    const p = groupMemberParams.parse(req.params);
    res.json(orgs.addGroupMember(req.principal, p.id, p.userId));
  });

  r.delete('/org/groups/:id/members/:userId', (req, res) => {
    const p = groupMemberParams.parse(req.params);
    res.json(orgs.removeGroupMember(req.principal, p.id, p.userId));
  });

  return r;
}
