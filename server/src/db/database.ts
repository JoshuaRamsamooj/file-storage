import { DatabaseSync } from 'node:sqlite';
import { migrate } from './migrations.js';

export type Db = DatabaseSync;

export function openDatabase(file: string): Db {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
  `);
  migrate(db);
  return db;
}

let savepointSeq = 0;

/**
 * Runs `fn` atomically. Implemented with savepoints so calls can nest safely
 * (an inner failure rolls back only the inner work and re-throws).
 * `fn` must be synchronous: node:sqlite is synchronous and holding a
 * transaction open across awaits would allow interleaving.
 */
export function transaction<T>(db: Db, fn: () => T): T {
  const name = `sp_${++savepointSeq}`;
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = fn();
    if (result instanceof Promise) {
      throw new Error('transaction() callback must be synchronous');
    }
    db.exec(`RELEASE ${name}`);
    return result;
  } catch (err) {
    db.exec(`ROLLBACK TO ${name}`);
    db.exec(`RELEASE ${name}`);
    throw err;
  }
}
