import type { Migration } from '@riosoma/db';

export const m0154: Migration = {
  id: '0154_apple_sign_in',
  sql: `
DO $migration$
DECLARE
  previous text;
BEGIN
  LOCK TABLE {{app}}.sso_providers IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = '{{app}}.sso_providers'::regclass AND conname = 'sso_apple_credentials'
  ) THEN
    RETURN;
  END IF;

  -- Keep provider kinds added by other migrations, regardless of when they ran.
  SELECT pg_get_expr(conbin, conrelid) INTO STRICT previous FROM pg_constraint
    WHERE conrelid = '{{app}}.sso_providers'::regclass AND conname = 'sso_providers_kind_check';
  ALTER TABLE {{app}}.sso_providers DROP CONSTRAINT sso_providers_kind_check;
  EXECUTE format(
    'ALTER TABLE {{app}}.sso_providers ADD CONSTRAINT sso_providers_kind_check CHECK ((%s) OR kind = %L)',
    previous, 'apple'
  );
  ALTER TABLE {{app}}.sso_providers
    ADD COLUMN apple_team_id text,
    ADD COLUMN apple_key_id text,
    ADD CONSTRAINT sso_apple_credentials CHECK (
      kind <> 'apple' OR (apple_team_id IS NOT NULL AND apple_key_id IS NOT NULL AND client_id <> '' AND sealed_secret <> '')
    );

  -- Existing identities keep their issuer and subject with both Apple scope columns empty.
  ALTER TABLE {{app}}.sso_identities
    DROP CONSTRAINT sso_identities_pkey,
    ADD COLUMN apple_org_id text NOT NULL DEFAULT '',
    ADD COLUMN apple_team_id text NOT NULL DEFAULT '',
    ADD CONSTRAINT sso_identity_apple_scope CHECK ((apple_org_id = '') = (apple_team_id = '')),
    ADD PRIMARY KEY (issuer, subject, apple_org_id, apple_team_id);
END
$migration$;
`,
};
