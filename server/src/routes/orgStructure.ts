import { Router } from 'express';
import type { OrgStructureService } from '../services/OrgStructureService.js';
import { assignBody, chartQuery, createUnitBody, id, peopleQuery, positionBody, updateUnitBody } from './schemas.js';

/**
 * Organization structure: units, reporting lines and job titles. Every member
 * can read it (like a company directory); changes require the admin role,
 * which the service enforces. Reads are paged or bounded so that responses
 * stay small however large the organization is.
 */
export function orgStructureRoutes(structure: OrgStructureService): Router {
  const r = Router();

  // ---------------------------------------------------------------- units

  /** The unit tree with member counts: {items, stats}. */
  r.get('/org/units', (req, res) => {
    res.json(structure.listUnits(req.principal));
  });

  r.get('/org/units/:id', (req, res) => {
    res.json(structure.getUnit(req.principal, id.parse(req.params.id)));
  });

  r.post('/org/units', (req, res) => {
    res.status(201).json(structure.createUnit(req.principal, createUnitBody.parse(req.body)));
  });

  /** Rename, describe, move (re-parent, with everything below) or change the lead. */
  r.patch('/org/units/:id', (req, res) => {
    res.json(structure.updateUnit(req.principal, id.parse(req.params.id), updateUnitBody.parse(req.body)));
  });

  /** Sub-units and members move up to the deleted unit's parent. */
  r.delete('/org/units/:id', (req, res) => {
    structure.deleteUnit(req.principal, id.parse(req.params.id));
    res.status(204).end();
  });

  // ---------------------------------------------------------------- people

  /** Search and filter people, one page at a time: {items, total}. */
  r.get('/org/people', (req, res) => {
    res.json(structure.searchPeople(req.principal, peopleQuery.parse(req.query)));
  });

  /** Put several members in a unit and/or under a manager, all or nothing. */
  r.post('/org/people/assign', (req, res) => {
    const { userIds, unitId, managerId } = assignBody.parse(req.body);
    res.json({ items: structure.assign(req.principal, userIds, { unitId, managerId }) });
  });

  /** One member with their unit path, management chain, first direct reports and the units they lead. */
  r.get('/org/people/:id', (req, res) => {
    res.json(structure.getPerson(req.principal, id.parse(req.params.id)));
  });

  /** Change a member's title, unit and/or manager. */
  r.patch('/org/people/:id', (req, res) => {
    res.json(structure.updatePosition(req.principal, id.parse(req.params.id), positionBody.parse(req.body)));
  });

  // ---------------------------------------------------------------- org chart

  /** A bounded slice of the reporting lines for the org chart. */
  r.get('/org/chart', (req, res) => {
    res.json(structure.chart(req.principal, chartQuery.parse(req.query)));
  });

  return r;
}
