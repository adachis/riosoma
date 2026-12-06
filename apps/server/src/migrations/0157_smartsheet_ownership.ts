import type { Migration } from '@riosoma/db';

export const m0157: Migration = {
  id: '0157_smartsheet_ownership',
  sql: `
ALTER TABLE {{app}}.outbound_sync_rows ADD COLUMN insert_marker text;
ALTER TABLE {{app}}.outbound_syncs ADD COLUMN sheet_create_pending boolean NOT NULL DEFAULT false;

-- A previous run with no saved sheet ID may have created a sheet whose response was lost.
UPDATE {{app}}.outbound_syncs AS sync SET sheet_create_pending = true
WHERE sync.kind = 'smartsheet' AND sync.destination->'table'->>'id' IS NULL
  AND EXISTS (SELECT 1 FROM {{app}}.outbound_sync_runs AS run WHERE run.sync_id = sync.id);
`,
};
