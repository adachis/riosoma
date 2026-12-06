import type { Migration } from '@riosoma/db';

/**
 * Google Cloud Storage joins the stores a file can name.  Every column that checks the store's
 * name learns `gcs`, so attachments, their moves, their resumable uploads, and ingest originals
 * can all be kept in a bucket through the JSON API.
 */
export const m0155: Migration = {
  id: '0155_gcs_storage',
  sql: `
ALTER TABLE {{app}}.files DROP CONSTRAINT files_storage_check;
ALTER TABLE {{app}}.files ADD CONSTRAINT files_storage_check
  CHECK (storage IN ('postgres', 'local', 's3', 'azure-blob', 'gcs'));
ALTER TABLE {{app}}.file_moves DROP CONSTRAINT file_moves_storage_check;
ALTER TABLE {{app}}.file_moves ADD CONSTRAINT file_moves_storage_check
  CHECK (storage IN ('postgres', 'local', 's3', 'azure-blob', 'gcs'));
ALTER TABLE {{app}}.file_uploads DROP CONSTRAINT file_uploads_storage_check;
ALTER TABLE {{app}}.file_uploads ADD CONSTRAINT file_uploads_storage_check
  CHECK (storage IN ('postgres', 'local', 's3', 'azure-blob', 'gcs'));
ALTER TABLE {{app}}.ingest_original_deletions DROP CONSTRAINT ingest_original_deletions_storage_check;
ALTER TABLE {{app}}.ingest_original_deletions ADD CONSTRAINT ingest_original_deletions_storage_check
  CHECK (storage IN ('local', 's3', 'azure-blob', 'gcs'));
`,
};
