import { expect, it } from 'vitest';
import { MIGRATIONS } from './index.js';
import { migrationsBefore, migrationsThrough } from './migrations.test-helpers.js';

it('returns the migrations up to and including the named one', () => {
  expect(migrationsThrough('0003_links').map((migration) => migration.id)).toEqual([
    '0001_foundation',
    '0002_data_core',
    '0003_links',
  ]);
  const through = migrationsThrough('0151_retire_five_themes');
  expect(through.at(-1)!.id).toBe('0151_retire_five_themes');
  expect(through).toEqual(MIGRATIONS.filter((migration) => migration.id <= '0151_retire_five_themes'));
  expect(migrationsThrough(MIGRATIONS.at(-1)!.id)).toEqual(MIGRATIONS);
});

it('returns the migrations strictly before the named one', () => {
  expect(migrationsBefore('0003_links').map((migration) => migration.id)).toEqual([
    '0001_foundation',
    '0002_data_core',
  ]);
  const before = migrationsBefore('0151_retire_five_themes');
  expect(before.map((migration) => migration.id)).not.toContain('0151_retire_five_themes');
  expect(before).toEqual(MIGRATIONS.filter((migration) => migration.id < '0151_retire_five_themes'));
  expect(migrationsBefore('0001_foundation')).toEqual([]);
});

it('equals migrationsThrough without its last entry', () => {
  for (const id of ['0003_links', '0151_retire_five_themes', MIGRATIONS.at(-1)!.id]) {
    expect(migrationsBefore(id)).toEqual(migrationsThrough(id).slice(0, -1));
  }
});

it('throws a clear error when the id is not in MIGRATIONS', () => {
  expect(() => migrationsThrough('9999_not_a_migration')).toThrow(
    'No migration with id "9999_not_a_migration"',
  );
  expect(() => migrationsBefore('9999_not_a_migration')).toThrow(
    'No migration with id "9999_not_a_migration"',
  );
});
