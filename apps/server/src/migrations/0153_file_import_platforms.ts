import type { Migration } from '@riosoma/db';

/**
 * Adds Microsoft Access and FileMaker to the shared `platform_imports` table check constraint
 * while preserving any platforms added by other migrations.
 */
export const m0153: Migration = {
  id: '0153_file_import_platforms',
  sql: `
DO $migration$
DECLARE
  constraint_name text;
  original text;
  definition text;
  platform_name text;
  allowed boolean;
BEGIN
  LOCK TABLE {{app}}.platform_imports IN ACCESS EXCLUSIVE MODE;
  SELECT c.conname, pg_get_expr(c.conbin, c.conrelid)
    INTO STRICT constraint_name, original
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    WHERE c.conrelid = '{{app}}.platform_imports'::regclass
      AND c.contype = 'c'
      AND c.conname = format('%s_platform_check', t.relname);

  definition := original;
  FOREACH platform_name IN ARRAY ARRAY['access', 'filemaker']
  LOOP
    EXECUTE format('SELECT %s FROM (SELECT %L::text AS platform) AS candidate', definition, platform_name)
      INTO allowed;
    IF allowed IS NOT TRUE THEN
      definition := format('(%s) OR platform = %L::text', definition, platform_name);
    END IF;
  END LOOP;
  IF definition IS DISTINCT FROM original THEN
    EXECUTE format('ALTER TABLE {{app}}.platform_imports DROP CONSTRAINT %I', constraint_name);
    EXECUTE format(
      'ALTER TABLE {{app}}.platform_imports ADD CONSTRAINT %I CHECK (%s)',
      constraint_name,
      definition
    );
  END IF;
END
$migration$;
`,
};
