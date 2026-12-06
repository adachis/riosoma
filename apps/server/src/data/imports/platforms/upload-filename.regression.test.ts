import { basename } from 'node:path';
import { Readable } from 'node:stream';
import { expect, it } from 'vitest';
import type { Actor } from '../../../http/policy.js';
import { PlatformUploadStore } from './uploads.js';

it.each(['a'.repeat(249), '顧'.repeat(83)])(
  'stages a 253-byte filename and retains its name',
  async (stem) => {
    const actor: Actor = {
      kind: 'owner',
      orgId: 'org',
      userId: 'user',
      sessionId: 'session',
      adminRoles: [],
      csrfToken: 'csrf',
    };
    const name = `${stem}.xml`;
    const store = new PlatformUploadStore();
    try {
      const response = await store.receive(
        actor,
        'filemaker',
        { rawName: encodeURIComponent(name), role: 'table' },
        Readable.from([Buffer.from('<FMPXMLRESULT><METADATA/><RESULTSET FOUND="0"/></FMPXMLRESULT>')]),
      );
      expect(response.files).toMatchObject([{ name, role: 'table' }]);
      const [file] = store.get(actor, 'filemaker', response.uploadId).files;
      expect(Buffer.byteLength(basename(file!.path))).toBeLessThanOrEqual(255);
    } finally {
      await store.close();
    }
  },
);
