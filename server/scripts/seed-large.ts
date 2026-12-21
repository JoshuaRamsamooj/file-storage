/**
 * Seeds a large organization for scale testing: by default 70,000 people in a
 * realistic reporting tree (spans of 4-10, about 7 levels), a few thousand
 * units mirroring the top levels of management, job titles, unit leads, and a
 * handful of new hires not placed yet.
 *
 *   DATA_DIR=./data npm run seed:large                 # 70,000 people
 *   DATA_DIR=./data npm run seed:large -- --people=5000
 *
 * Creating that many accounts through sign-up would hash 70,000 passwords
 * (about an hour), so the demo password is hashed once and the rows are
 * inserted in one transaction. The database's own triggers and foreign keys
 * still check every row (tenancy, valid units and managers), the tree is
 * built top-down so it can't loop, and every person gets a personal space,
 * like a real account. Output is deterministic: the same size gives the same
 * organization.
 *
 * Run it with the server stopped (or against a fresh DATA_DIR). It refuses
 * to run twice against the same data directory.
 */
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../src/config.js';
import { createServices } from '../src/container.js';
import { transaction } from '../src/db/database.js';
import { hashPassword } from '../src/lib/password.js';
import { createLogger } from '../src/logger.js';
import { MAX_UNITS_PER_ORG } from '../src/services/OrgStructureService.js';

const ORG = 'Megacorp';
const DOMAIN = 'mega.example';
const PASSWORD = 'demo password 2026';
const ADMIN = { name: 'Avery Stone', email: `admin@${DOMAIN}`, title: 'Chief Executive Officer' };
/** Managers at these depths below the CEO head a unit (deeper teams stay in their manager's unit). */
const UNIT_DEPTHS = 4;
const NEW_HIRES = 25;

const FIRST = ['Ada', 'Alex', 'Amara', 'Ana', 'Ben', 'Carla', 'Chen', 'Chloe', 'Daniel', 'Dev', 'Elena', 'Emeka', 'Emma', 'Farah', 'Felix', 'Grace', 'Hana', 'Hugo', 'Ines', 'Isaac', 'Jada', 'James', 'Jin', 'Jonas', 'Julia', 'Kai', 'Kofi', 'Lara', 'Leo', 'Lina', 'Lucas', 'Maya', 'Mei', 'Mia', 'Nadia', 'Noah', 'Omar', 'Olivia', 'Priya', 'Rafael', 'Rania', 'Ravi', 'Rosa', 'Ryan', 'Sara', 'Sofia', 'Tariq', 'Theo', 'Uma', 'Victor', 'Wei', 'Yara', 'Yuki', 'Zane', 'Zoe'];
const LAST = ['Adams', 'Ahmed', 'Alvarez', 'Becker', 'Brooks', 'Carter', 'Chen', 'Costa', 'Dubois', 'Eriksen', 'Fischer', 'Garcia', 'Haddad', 'Ivanova', 'Jensen', 'Johnson', 'Khan', 'Kim', 'Kowalski', 'Lindqvist', 'Lopez', 'Martin', 'Mehta', 'Mendez', 'Moreau', 'Nakamura', 'Novak', 'Nwosu', 'Okafor', 'Park', 'Patel', 'Petrova', 'Rossi', 'Santos', 'Schmidt', 'Silva', 'Singh', 'Tanaka', 'Thompson', 'Wagner', 'Walker', 'Watanabe', 'Wilson', 'Wong', 'Yilmaz', 'Zhang'];
/** Top-level divisions with their areas (second-level units) and individual-contributor titles. */
const DIVISIONS: { name: string; areas: string[]; titles: string[] }[] = [
  { name: 'Engineering', areas: ['Platform', 'Applications', 'Data', 'Security', 'Infrastructure', 'Developer Experience', 'Mobile', 'Web', 'AI', 'Quality'], titles: ['Software Engineer', 'Senior Software Engineer', 'Staff Engineer', 'Site Reliability Engineer'] },
  { name: 'Sales', areas: ['North America', 'EMEA', 'APAC', 'LATAM', 'Enterprise', 'Mid-Market', 'Partners', 'Sales Engineering', 'Renewals', 'Inside Sales'], titles: ['Account Executive', 'Senior Account Executive', 'Sales Engineer', 'Sales Development Rep'] },
  { name: 'Product', areas: ['Core Product', 'Growth', 'Platform Product', 'Design', 'Research', 'Analytics', 'Pricing', 'Docs', 'Localization', 'Accessibility'], titles: ['Product Manager', 'Product Designer', 'UX Researcher', 'Data Analyst'] },
  { name: 'Operations', areas: ['Supply Chain', 'Facilities', 'Procurement', 'Logistics', 'Quality Assurance', 'Planning', 'Vendor Management', 'Fleet', 'Safety', 'Programs'], titles: ['Operations Analyst', 'Program Manager', 'Operations Specialist', 'Coordinator'] },
  { name: 'Customer Success', areas: ['Support', 'Onboarding', 'Enablement', 'Escalations', 'Community', 'Training', 'Success Ops', 'Professional Services', 'Technical Accounts', 'Retention'], titles: ['Support Engineer', 'Customer Success Manager', 'Onboarding Specialist', 'Technical Account Manager'] },
  { name: 'Marketing', areas: ['Brand', 'Demand Generation', 'Content', 'Events', 'Product Marketing', 'Communications', 'Web Marketing', 'Field Marketing', 'Partner Marketing', 'Marketing Ops'], titles: ['Marketing Manager', 'Content Strategist', 'Designer', 'Marketing Analyst'] },
  { name: 'Finance', areas: ['Accounting', 'FP&A', 'Treasury', 'Tax', 'Payroll', 'Audit', 'Revenue', 'Procure to Pay', 'Investor Relations', 'Risk'], titles: ['Financial Analyst', 'Accountant', 'Senior Accountant', 'Controller'] },
  { name: 'People', areas: ['Recruiting', 'People Partners', 'Learning', 'Total Rewards', 'People Ops', 'Workplace', 'DEI', 'Talent Brand', 'HR Systems', 'Mobility'], titles: ['Recruiter', 'People Partner', 'HR Specialist', 'Learning Designer'] },
  { name: 'Legal', areas: ['Commercial', 'Privacy', 'Corporate', 'Employment', 'IP', 'Compliance', 'Litigation', 'Regulatory', 'Contracts', 'Policy'], titles: ['Counsel', 'Paralegal', 'Compliance Analyst', 'Contracts Manager'] },
  { name: 'IT', areas: ['Endpoint', 'Identity', 'Networking', 'Business Apps', 'Service Desk', 'IT Security', 'Collaboration', 'Data Center', 'Asset Management', 'IT Ops'], titles: ['IT Engineer', 'Systems Administrator', 'Service Desk Analyst', 'IT Specialist'] },
];
const TEAM_WORDS = ['Atlas', 'Orion', 'Nova', 'Vega', 'Polaris', 'Lyra', 'Draco', 'Rigel', 'Sirius', 'Altair'];
const MANAGER_TITLES = ['Senior Vice President', 'Vice President', 'Director', 'Senior Manager', 'Manager', 'Team Lead', 'Team Lead', 'Team Lead'];

function parsePeople(): number {
  const arg = process.argv.find((a) => a.startsWith('--people='));
  const n = Number(arg ? arg.split('=')[1] : (process.env.SEED_PEOPLE ?? 70_000));
  if (!Number.isInteger(n) || n < 100 || n > 1_000_000) throw new Error('--people must be a whole number between 100 and 1,000,000');
  return n;
}

async function main() {
  const total = parsePeople();
  const config = loadConfig();
  const services = await createServices(config, createLogger('warn'));
  try {
    const { auth, spaces, db } = services;
    if (db.prepare('SELECT 1 FROM users WHERE email = ? COLLATE NOCASE').get(ADMIN.email)) {
      console.log(`${ORG} is already in ${config.dataDir}. Sign in as ${ADMIN.email} / ${PASSWORD}`);
      return;
    }
    const started = performance.now();

    // The CEO registers the organization (and is its admin), as in the app.
    const { user } = await auth.signUp({ organizationName: ORG, name: ADMIN.name, email: ADMIN.email, password: PASSWORD });
    const orgId = user.organization.id;
    const passwordHash = await hashPassword(PASSWORD);

    let seed = 20_261_214;
    const rnd = () => (seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff) / 0x7fffffff;
    const pick = <T>(list: T[]) => list[Math.floor(rnd() * list.length)]!;

    // People top-down (each manager before their reports), so the tree can't loop.
    type P = { id: string; manager: string | null; depth: number; division: number; unit: string | null; title: string; reports: number };
    type U = { id: string; parent: string | null; name: string; lead: string };
    const people: P[] = [{ id: user.id, manager: null, depth: 0, division: -1, unit: null, title: ADMIN.title, reports: 0 }];
    const units: U[] = [];
    const siblingNames = new Map<string, Set<string>>();
    const uniqueName = (parent: string | null, base: string) => {
      const taken = siblingNames.get(parent ?? '') ?? new Set<string>();
      siblingNames.set(parent ?? '', taken);
      let name = base;
      for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} ${n}`;
      taken.add(name.toLowerCase());
      return name;
    };
    const placed = total - NEW_HIRES;
    for (let i = 0; people.length < placed && i < people.length; i++) {
      const m = people[i]!;
      // The CEO has one report per division; everyone else 4-10.
      const span = m.depth === 0 ? DIVISIONS.length : 4 + Math.floor(rnd() * 7);
      for (let k = 0; k < span && people.length < placed; k++) {
        const division = m.depth === 0 ? k : m.division;
        people.push({ id: randomUUID(), manager: m.id, depth: m.depth + 1, division, unit: null, title: '', reports: 0 });
        m.reports++;
      }
    }
    // One top-down pass (managers always come before their reports): managers at the top
    // levels head a unit nested in their manager's unit; everyone else joins their manager's unit.
    const byId = new Map(people.map((p) => [p.id, p]));
    const unitById = new Map<string, U>();
    for (const p of people) {
      if (p.depth === 0) continue;
      const division = DIVISIONS[p.division]!;
      const parentUnit = byId.get(p.manager!)!.unit;
      p.unit = parentUnit;
      if (p.reports === 0) {
        p.title = pick(division.titles);
        continue;
      }
      p.title = `${MANAGER_TITLES[Math.min(p.depth - 1, MANAGER_TITLES.length - 1)]}, ${division.name}`;
      if (p.depth > UNIT_DEPTHS || units.length >= MAX_UNITS_PER_ORG - 100) continue;
      const parentName = parentUnit ? unitById.get(parentUnit)!.name : division.name;
      const base =
        p.depth === 1 ? division.name
        : p.depth === 2 ? pick(division.areas)
        : p.depth === 3 ? `${parentName} ${pick(TEAM_WORDS)}`
        : `${parentName} ${1 + Math.floor(rnd() * 9)}`;
      const unit = { id: randomUUID(), parent: parentUnit, name: uniqueName(parentUnit, base), lead: p.id };
      units.push(unit);
      unitById.set(unit.id, unit);
      p.unit = unit.id;
    }

    const emails = new Map<string, number>();
    const identity = () => {
      const first = pick(FIRST);
      const last = pick(LAST);
      const local = `${first}.${last}`.toLowerCase();
      const n = (emails.get(local) ?? 0) + 1;
      emails.set(local, n);
      return { name: `${first} ${last}`, email: `${local}${n > 1 ? n : ''}@${DOMAIN}` };
    };

    const now = Date.now();
    transaction(db, () => {
      db.prepare('UPDATE users SET title = ? WHERE id = ?').run(ADMIN.title, user.id);
      const insUnit = db.prepare(
        `INSERT INTO org_units (id, org_id, parent_id, name, description, lead_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, '', NULL, ?, ?)`,
      );
      for (const u of units) insUnit.run(u.id, orgId, u.parent, u.name, now, now);
      const insUser = db.prepare(
        `INSERT INTO users (id, org_id, role, email, name, password_hash, created_at, updated_at, title, unit_id, manager_id)
         VALUES (?, ?, 'member', ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const p of people.slice(1)) {
        const { name, email } = identity();
        insUser.run(p.id, orgId, email, name, passwordHash, now, now, p.title, p.unit, p.manager);
        spaces.createPersonalSpace(orgId, p.id);
      }
      for (let i = 0; i < NEW_HIRES; i++) {
        const id = randomUUID();
        const { name, email } = identity();
        insUser.run(id, orgId, email, name, passwordHash, now, now, pick(pick(DIVISIONS).titles), null, null);
        spaces.createPersonalSpace(orgId, id);
      }
      const setLead = db.prepare('UPDATE org_units SET lead_user_id = ? WHERE id = ?');
      for (const u of units) setLead.run(u.lead, u.id);
    });

    const depth = Math.max(...people.map((p) => p.depth));
    console.log(
      `Seeded "${ORG}" in ${config.dataDir}: ${total.toLocaleString()} people, ${units.length.toLocaleString()} units, ` +
        `${depth + 1} levels of management (${((performance.now() - started) / 1000).toFixed(1)} s).`,
    );
    console.log(`Sign in as ${ADMIN.email} (admin, the CEO) / ${PASSWORD}. Everyone else uses the same password.`);
    const sample = db.prepare(`SELECT email FROM users WHERE org_id = ? AND role = 'member' ORDER BY created_at, rowid LIMIT 1`).get(orgId) as
      | { email: string }
      | undefined;
    if (sample) console.log(`Example member: ${sample.email}`);
  } finally {
    services.close();
  }
}

await main();
