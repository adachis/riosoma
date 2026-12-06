import type { Migration } from '@riosoma/db';
import { MIGRATIONS } from './index.js';

/**
 * The migrations up to and including the one with this id, in order.  Tests that set up a database
 * at a particular migration use this instead of slicing MIGRATIONS by hand, so a renumbered or
 * missing migration fails loudly here instead of quietly changing what runs.
 */
export function migrationsThrough(id: string): Migration[] {
  const index = MIGRATIONS.findIndex((migration) => migration.id === id);
  if (index === -1) throw new Error(`No migration with id "${id}" in MIGRATIONS.`);
  return MIGRATIONS.slice(0, index + 1);
}

/**
 * The migrations strictly before the one with this id, in order—everything that runs before it.
 * A "just before X" setup names X itself, not the migration that happens to precede it today, so a
 * migration inserted ahead of X later still runs in the setup.  An unknown id throws the same
 * error as migrationsThrough.
 */
export function migrationsBefore(id: string): Migration[] {
  const index = MIGRATIONS.findIndex((migration) => migration.id === id);
  if (index === -1) throw new Error(`No migration with id "${id}" in MIGRATIONS.`);
  return MIGRATIONS.slice(0, index);
}
