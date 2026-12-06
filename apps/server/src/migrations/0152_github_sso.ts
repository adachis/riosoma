import type { Migration } from '@riosoma/db';

/**
 * GitHub OAuth sign-in providers.
 */
export const m0152: Migration = {
  id: '0152_github_sso',
  sql: `
DO $migration$
DECLARE
  original text;
  definition text;
  allowed boolean;
BEGIN
  LOCK TABLE {{app}}.sso_providers IN ACCESS EXCLUSIVE MODE;
  SELECT pg_get_expr(conbin, conrelid) INTO STRICT original
    FROM pg_constraint
    WHERE conrelid = '{{app}}.sso_providers'::regclass AND conname = 'sso_providers_kind_check';
  definition := original;
  -- Preserve any kinds added by newer out-of-order migrations when extending the check.
  EXECUTE format('SELECT %s FROM (SELECT %L::text AS kind) AS candidate', definition, 'github')
    INTO allowed;
  IF allowed IS NOT TRUE THEN
    definition := format('(%s) OR kind = %L::text', definition, 'github');
  END IF;
  IF definition IS DISTINCT FROM original THEN
    ALTER TABLE {{app}}.sso_providers DROP CONSTRAINT sso_providers_kind_check;
    EXECUTE format('ALTER TABLE {{app}}.sso_providers ADD CONSTRAINT sso_providers_kind_check CHECK (%s)', definition);
  END IF;
END
$migration$;
`,
};
