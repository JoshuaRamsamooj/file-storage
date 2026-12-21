/**
 * Seeds a demo organization with a realistic org chart: nested units, unit
 * leads, job titles, reporting lines, and a couple of new hires who are not
 * in a unit yet. It goes through the real services, so every rule that
 * applies in the app (tenancy, no loops, unique names) applies here too.
 *
 *   DATA_DIR=./data npm run seed:demo
 *
 * Run it with the server stopped (or against a fresh DATA_DIR). It refuses to
 * run twice against the same data directory.
 */
import { loadConfig } from '../src/config.js';
import { createServices } from '../src/container.js';
import type { Principal } from '../src/domain.js';
import { createLogger } from '../src/logger.js';

export const DEMO_ORG = 'Lumen Dynamics';
export const DEMO_DOMAIN = 'lumen.example';
export const DEMO_PASSWORD = 'demo password 2026';
export const DEMO_ADMIN = { name: 'Alex Rivera', email: `alex@${DEMO_DOMAIN}`, title: 'IT Administrator', unit: 'People & Operations/IT' };

/** Units by path; `lead` is a person's name. Parents come before their children. */
const UNITS: { path: string; lead?: string; description?: string }[] = [
  { path: 'Executive Office', lead: 'Morgan Hale', description: 'Company leadership' },
  { path: 'Engineering', lead: 'Priya Raman', description: 'Builds and runs the product' },
  { path: 'Engineering/Platform', lead: 'Daniel Okafor', description: 'Shared infrastructure and tooling for every product team' },
  { path: 'Engineering/Platform/Infrastructure', lead: 'Sofia Lindqvist' },
  { path: 'Engineering/Platform/Developer Experience', lead: 'Kenji Watanabe' },
  { path: 'Engineering/Applications', lead: 'Grace Mensah', description: 'Customer-facing web and mobile apps' },
  { path: 'Engineering/Applications/Web', lead: 'Lucas Moreau' },
  { path: 'Engineering/Applications/Mobile', lead: 'Aisha Khan' },
  { path: 'Engineering/Security', lead: 'Viktor Novak', description: 'Application and infrastructure security' },
  { path: 'Product & Design', lead: 'Hannah Becker' },
  { path: 'Product & Design/Product Management', lead: 'Omar Haddad' },
  { path: 'Product & Design/Design', lead: 'Mei Lin' },
  { path: 'Sales', lead: 'Carlos Mendez', description: 'New business and account management' },
  { path: 'Sales/North America', lead: 'Jordan Ellis' },
  { path: 'Sales/EMEA', lead: 'Elena Rossi' },
  { path: 'Sales/APAC', lead: 'Arjun Mehta' },
  { path: 'Marketing', lead: 'Nadia Petrova' },
  { path: 'Marketing/Brand' },
  { path: 'Marketing/Growth', lead: 'Ben Carter' },
  { path: 'People & Operations', lead: 'Rachel Adams' },
  { path: 'People & Operations/Recruiting', lead: 'Tomás Silva' },
  { path: 'People & Operations/IT', lead: 'Alex Rivera' },
  { path: 'Finance', lead: 'William Chen', description: 'Accounting, planning and analysis' },
  { path: 'Finance/Accounting' },
  { path: 'Finance/FP&A' },
];

/** People in reporting order (a manager comes before their reports). `unit` null = not placed yet. */
const PEOPLE: { name: string; title: string; unit: string | null; manager: string | null }[] = [
  { name: 'Morgan Hale', title: 'Chief Executive Officer', unit: 'Executive Office', manager: null },
  { name: 'Julia Park', title: 'Chief of Staff', unit: 'Executive Office', manager: 'Morgan Hale' },
  // Engineering
  { name: 'Priya Raman', title: 'Chief Technology Officer', unit: 'Engineering', manager: 'Morgan Hale' },
  { name: 'Daniel Okafor', title: 'Director of Platform Engineering', unit: 'Engineering/Platform', manager: 'Priya Raman' },
  { name: 'Sofia Lindqvist', title: 'Engineering Manager', unit: 'Engineering/Platform/Infrastructure', manager: 'Daniel Okafor' },
  { name: 'Marcus Johnson', title: 'Senior Site Reliability Engineer', unit: 'Engineering/Platform/Infrastructure', manager: 'Sofia Lindqvist' },
  { name: 'Yuki Tanaka', title: 'Site Reliability Engineer', unit: 'Engineering/Platform/Infrastructure', manager: 'Sofia Lindqvist' },
  { name: 'Felix Wagner', title: 'Infrastructure Engineer', unit: 'Engineering/Platform/Infrastructure', manager: 'Sofia Lindqvist' },
  { name: 'Kenji Watanabe', title: 'Staff Engineer', unit: 'Engineering/Platform/Developer Experience', manager: 'Daniel Okafor' },
  { name: 'Chloe Dubois', title: 'Software Engineer', unit: 'Engineering/Platform/Developer Experience', manager: 'Kenji Watanabe' },
  { name: 'Grace Mensah', title: 'Director of Application Engineering', unit: 'Engineering/Applications', manager: 'Priya Raman' },
  { name: 'Lucas Moreau', title: 'Engineering Manager', unit: 'Engineering/Applications/Web', manager: 'Grace Mensah' },
  { name: 'Isabel Garcia', title: 'Senior Frontend Engineer', unit: 'Engineering/Applications/Web', manager: 'Lucas Moreau' },
  { name: 'Noah Schmidt', title: 'Frontend Engineer', unit: 'Engineering/Applications/Web', manager: 'Lucas Moreau' },
  { name: 'Aisha Khan', title: 'Engineering Manager', unit: 'Engineering/Applications/Mobile', manager: 'Grace Mensah' },
  { name: 'Ethan Brooks', title: 'iOS Engineer', unit: 'Engineering/Applications/Mobile', manager: 'Aisha Khan' },
  { name: 'Lina Haddad', title: 'Android Engineer', unit: 'Engineering/Applications/Mobile', manager: 'Aisha Khan' },
  { name: 'Viktor Novak', title: 'Head of Security', unit: 'Engineering/Security', manager: 'Priya Raman' },
  { name: 'Zara Ahmed', title: 'Security Engineer', unit: 'Engineering/Security', manager: 'Viktor Novak' },
  // Product & Design
  { name: 'Hannah Becker', title: 'VP Product', unit: 'Product & Design', manager: 'Morgan Hale' },
  { name: 'Omar Haddad', title: 'Group Product Manager', unit: 'Product & Design/Product Management', manager: 'Hannah Becker' },
  { name: 'Emily Clarke', title: 'Product Manager', unit: 'Product & Design/Product Management', manager: 'Omar Haddad' },
  { name: 'Mei Lin', title: 'Design Lead', unit: 'Product & Design/Design', manager: 'Hannah Becker' },
  { name: 'Diego Alvarez', title: 'Product Designer', unit: 'Product & Design/Design', manager: 'Mei Lin' },
  // Sales
  { name: 'Carlos Mendez', title: 'VP Sales', unit: 'Sales', manager: 'Morgan Hale' },
  { name: 'Jordan Ellis', title: 'Regional Sales Director', unit: 'Sales/North America', manager: 'Carlos Mendez' },
  { name: 'Ava Thompson', title: 'Account Executive', unit: 'Sales/North America', manager: 'Jordan Ellis' },
  { name: 'Ryan O’Connor', title: 'Sales Engineer', unit: 'Sales/North America', manager: 'Jordan Ellis' },
  { name: 'Elena Rossi', title: 'Regional Sales Director', unit: 'Sales/EMEA', manager: 'Carlos Mendez' },
  { name: 'Lars Eriksen', title: 'Account Executive', unit: 'Sales/EMEA', manager: 'Elena Rossi' },
  { name: 'Arjun Mehta', title: 'Regional Sales Director', unit: 'Sales/APAC', manager: 'Carlos Mendez' },
  { name: 'Hana Kim', title: 'Account Executive', unit: 'Sales/APAC', manager: 'Arjun Mehta' },
  // Marketing
  { name: 'Nadia Petrova', title: 'VP Marketing', unit: 'Marketing', manager: 'Morgan Hale' },
  { name: 'Olivia Martin', title: 'Brand Designer', unit: 'Marketing/Brand', manager: 'Nadia Petrova' },
  { name: 'Ben Carter', title: 'Growth Lead', unit: 'Marketing/Growth', manager: 'Nadia Petrova' },
  { name: 'Samira Ali', title: 'Content Marketer', unit: 'Marketing/Growth', manager: 'Ben Carter' },
  // People & Operations
  { name: 'Rachel Adams', title: 'VP People & Operations', unit: 'People & Operations', manager: 'Morgan Hale' },
  { name: 'Tomás Silva', title: 'Recruiting Lead', unit: 'People & Operations/Recruiting', manager: 'Rachel Adams' },
  { name: 'Fatima Noor', title: 'Technical Recruiter', unit: 'People & Operations/Recruiting', manager: 'Tomás Silva' },
  { name: DEMO_ADMIN.name, title: DEMO_ADMIN.title, unit: DEMO_ADMIN.unit, manager: 'Rachel Adams' },
  // Finance
  { name: 'William Chen', title: 'Chief Financial Officer', unit: 'Finance', manager: 'Morgan Hale' },
  { name: 'Sarah Wilson', title: 'Controller', unit: 'Finance/Accounting', manager: 'William Chen' },
  { name: 'David Kowalski', title: 'Financial Analyst', unit: 'Finance/FP&A', manager: 'William Chen' },
  // New hires, not placed yet.
  { name: 'Leo Fischer', title: 'Software Engineer', unit: null, manager: null },
  { name: 'Maya Patel', title: 'Account Executive', unit: null, manager: null },
];

/** "Ryan O’Connor" -> "ryan.oconnor@lumen.example" */
const emailFor = (name: string) =>
  `${name
    .normalize('NFD')
    .replace(/[\u0300-\u036f’']/g, '')
    .toLowerCase()
    .replace(/[^a-z]+/g, '.')}@${DEMO_DOMAIN}`;

async function main() {
  const config = loadConfig();
  const services = await createServices(config, createLogger('warn'));
  try {
    const { auth, orgs, structure, db } = services;
    if (db.prepare('SELECT 1 FROM users WHERE email = ? COLLATE NOCASE').get(DEMO_ADMIN.email)) {
      console.log(`The demo organization is already in ${config.dataDir}. Sign in as ${DEMO_ADMIN.email} / ${DEMO_PASSWORD}`);
      return;
    }

    // The admin registers the organization; everyone else joins by invitation, as in the app.
    const { user } = await auth.signUp({ organizationName: DEMO_ORG, name: DEMO_ADMIN.name, email: DEMO_ADMIN.email, password: DEMO_PASSWORD });
    const admin: Principal = { id: user.id, email: user.email, name: user.name, orgId: user.organization.id, role: 'admin' };
    const ids = new Map<string, string>([[DEMO_ADMIN.name, user.id]]);
    for (const p of PEOPLE) {
      if (ids.has(p.name)) continue;
      const { token } = orgs.createInvitation(admin, { email: emailFor(p.name), role: 'member' });
      const joined = await auth.acceptInvitation(token, { name: p.name, password: DEMO_PASSWORD });
      ids.set(p.name, joined.user.id);
    }
    const id = (name: string) => {
      const found = ids.get(name);
      if (!found) throw new Error(`Unknown person in demo data: ${name}`);
      return found;
    };

    const units = new Map<string, string>();
    for (const u of UNITS) {
      const parts = u.path.split('/');
      const created = structure.createUnit(admin, {
        name: parts[parts.length - 1]!,
        description: u.description,
        parentId: parts.length > 1 ? units.get(parts.slice(0, -1).join('/'))! : null,
        leadId: u.lead ? id(u.lead) : null,
      });
      units.set(u.path, created.id);
    }

    for (const p of PEOPLE) {
      structure.updatePosition(admin, id(p.name), {
        title: p.title,
        unitId: p.unit ? units.get(p.unit)! : null,
        managerId: p.manager ? id(p.manager) : null,
      });
    }

    console.log(`Seeded "${DEMO_ORG}" in ${config.dataDir}: ${UNITS.length} units, ${PEOPLE.length} people.`);
    console.log(`Sign in as ${DEMO_ADMIN.email} (admin) / ${DEMO_PASSWORD}, then open Organization settings → Structure.`);
    console.log(`Everyone else signs in as firstname.lastname@${DEMO_DOMAIN} with the same password.`);
  } finally {
    services.close();
  }
}

await main();
