import { z } from 'zod';
import { ORG_ROLES, SHARE_ROLES, SORT_FIELDS } from '../domain.js';
import { CATEGORIES } from '../lib/mime.js';

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const id = z.string().regex(ID_RE, 'Invalid id');

/** Folder id in a query string; "root" or absent means the root folder. */
const parentIdQuery = z
  .union([z.literal('root'), id])
  .optional()
  .transform((v) => (v === undefined || v === 'root' ? null : v));

/** Folder id in a JSON body; null or absent means the top level of the space. */
const parentIdBody = id.nullable().optional().transform((v) => v ?? null);

/** Space id; required whenever no parent folder is given (the service enforces this). */
const spaceId = id.nullable().optional().transform((v) => v ?? null);

const bool = z
  .enum(['true', 'false', '1', '0'])
  .optional()
  .transform((v) => v === 'true' || v === '1');

/** Accepts an ISO-8601 date/time or epoch milliseconds; yields epoch ms. */
const timestamp = z
  .string()
  .optional()
  .transform((v, ctx) => {
    if (v === undefined || v === '') return undefined;
    const ms = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
    if (!Number.isFinite(ms)) {
      ctx.addIssue({ code: 'custom', message: 'Invalid date' });
      return z.NEVER;
    }
    return ms;
  });

const nonNegInt = z.coerce.number().int().min(0);

export const listQuery = z.object({
  spaceId,
  parentId: parentIdQuery,
  recursive: bool,
  q: z.string().trim().max(255).optional().transform((v) => v || undefined),
  type: z.enum(['file', 'folder']).optional(),
  category: z.enum(CATEGORIES).optional(),
  minSize: nonNegInt.optional(),
  maxSize: nonNegInt.optional(),
  modifiedAfter: timestamp,
  modifiedBefore: timestamp,
  sort: z.enum(SORT_FIELDS).default('name'),
  order: z.enum(['asc', 'desc']).default('asc'),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
  offset: nonNegInt.default(0),
});

const name = z.string().max(1024);

export const createFolderBody = z.object({ spaceId, parentId: parentIdBody, name });
export const ensurePathBody = z.object({ spaceId, parentId: parentIdBody, path: z.array(name).min(1).max(64) });
export const renameBody = z.object({ name });
export const moveBody = z.object({
  ids: z.array(id).min(1).max(1000),
  targetSpaceId: spaceId,
  targetParentId: parentIdBody,
});
export const deleteBody = z.object({ ids: z.array(id).min(1).max(1000) });

const conflictStrategy = z.enum(['rename', 'replace', 'fail']);

export const createUploadBody = z.object({
  spaceId,
  parentId: parentIdBody,
  fileName: name,
  size: z.number().int().min(0),
  mimeType: z.string().max(255).optional(),
  chunkSize: z.number().int().positive().optional(),
  checksumSha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  onConflict: conflictStrategy.optional(),
});

export const completeUploadBody = z.object({ onConflict: conflictStrategy.optional() }).default({});

export const chunkParams = z.object({ id, index: z.coerce.number().int().min(0) });
export const sha256Header = z.string().regex(/^[0-9a-f]{64}$/i).optional();

// ------------------------------------------------------------ accounts & organizations

export const email = z
  .string()
  .trim()
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Enter a valid email address');
// Upper bound keeps hashing cost bounded for hostile input.
export const password = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128, 'Password must be at most 128 characters');
export const personName = z.string().trim().min(1, 'Name is required').max(100, 'Name must be at most 100 characters');
const organizationName = z
  .string()
  .trim()
  .min(1, 'Organization name is required')
  .max(100, 'Organization name must be at most 100 characters');

/** Registers a new organization; the user becomes its first admin. */
export const signUpBody = z.object({ organizationName, name: personName, email, password });
export const acceptInvitationBody = z.object({ name: personName, password });
export const inviteToken = z.string().min(1).max(256);

const role = z.enum(ORG_ROLES);
export const updateOrgBody = z
  .object({
    name: organizationName.optional(),
    sharing: z.object({ publicLinks: z.boolean().optional(), externalSharing: z.boolean().optional() }).optional(),
  })
  .refine((b) => b.name !== undefined || b.sharing !== undefined, 'Nothing to update');
export const memberRoleBody = z.object({ role });
export const createInvitationBody = z.object({ email, role: role.default('member') });
const groupName = z.string().max(1024);
export const createGroupBody = z.object({ name: groupName, memberIds: z.array(id).max(1000).default([]) });
export const renameGroupBody = z.object({ name: groupName });
export const groupMemberParams = z.object({ id, userId: id });

// ------------------------------------------------------------ sharing

export const shareBody = z.object({ email, role: z.enum(SHARE_ROLES).default('viewer') });
export const shareRoleBody = z.object({ role: z.enum(SHARE_ROLES) });
/** `expiresAt`: ISO-8601 date/time, or null/absent for a link that never expires. */
export const linkBody = z
  .object({ expiresAt: z.iso.datetime({ offset: true }).nullable().optional() })
  .default({})
  .transform((b) => ({ expiresAt: b.expiresAt ? Date.parse(b.expiresAt) : null }));
/** Public link tokens are 43 base64url characters; anything else cannot match. */
export const linkToken = z.string().regex(/^[\w-]{16,128}$/, 'Invalid link');
/** Same search, filters, sorting and paging as /nodes; the folder defaults to the linked folder. */
export const publicListQuery = listQuery.omit({ spaceId: true, parentId: true }).extend({ parentId: id.optional() });

// ------------------------------------------------------------ organization structure

/** Omitted = leave unchanged; null = clear. (Exact lengths are checked by the service.) */
const optionalRef = id.nullable().optional();
const unitName = z.string().max(1024);
const unitDescription = z.string().max(4096);
const hasAny = (b: Record<string, unknown>) => Object.values(b).some((v) => v !== undefined);

export const createUnitBody = z.object({
  name: unitName,
  description: unitDescription.optional(),
  parentId: optionalRef,
  leadId: optionalRef,
});
export const updateUnitBody = z
  .object({ name: unitName.optional(), description: unitDescription.optional(), parentId: optionalRef, leadId: optionalRef })
  .refine(hasAny, 'Nothing to update');
export const positionBody = z
  .object({ title: z.string().max(1024).nullable().optional(), unitId: optionalRef, managerId: optionalRef })
  .refine(hasAny, 'Nothing to update');
export const assignBody = z
  .object({ userIds: z.array(id).min(1).max(1000), unitId: optionalRef, managerId: optionalRef })
  .refine((b) => b.unitId !== undefined || b.managerId !== undefined, 'Nothing to assign');

/** Comma-separated ids in a query string (bounded, so URLs stay short). */
const idList = (max: number) =>
  z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (!v) return undefined;
      const ids = v.split(',').filter(Boolean);
      if (ids.length > max || ids.some((x) => !id.safeParse(x).success)) {
        ctx.addIssue({ code: 'custom', message: `Expected up to ${max} comma-separated ids` });
        return z.NEVER;
      }
      return ids;
    });

const search = z.string().trim().max(255).optional().transform((v) => v || undefined);
const pageLimit = (max: number, fallback: number) => z.coerce.number().int().min(1).max(max).default(fallback);

export const peopleQuery = z.object({
  q: search,
  unitId: id.optional(),
  includeSubunits: bool,
  unassigned: bool,
  managerId: id.optional(),
  forManagerOf: idList(50),
  limit: pageLimit(200, 50),
  offset: nonNegInt.max(10_000_000).default(0),
});

export const chartQuery = z.object({
  rootId: id.optional(),
  reveal: id.optional(),
  depth: z.coerce.number().int().min(0).max(12).default(2),
  limit: pageLimit(5000, 1000),
});

export const membersQuery = z.object({ q: search, limit: pageLimit(500, 100), offset: nonNegInt.max(10_000_000).default(0) });
