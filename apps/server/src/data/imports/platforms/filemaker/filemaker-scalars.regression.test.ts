import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LIMITS } from '@riosoma/contracts';
import { expect, it } from 'vitest';
import { asText, valuePlan } from '../fields.js';
import { planBase } from '../plan.js';
import { filemakerReader, parseFileMakerTimestamp } from './reader.js';

async function withExport(
  type: string,
  values: string[],
  test: (source: ReturnType<ReturnType<typeof filemakerReader>['source']>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), 'rio-filemaker-scalars-'));
  try {
    const path = join(dir, 'export.xml');
    await writeFile(
      path,
      `<FMPXMLRESULT><DATABASE NAME="Notes.fmp12" LAYOUT="Notes" RECORDS="${values.length}" DATEFORMAT="M/d/yyyy"/>
        <METADATA><FIELD NAME="Value" TYPE="${type}" MAXREPEAT="1"/></METADATA>
        <RESULTSET FOUND="${values.length}">
          ${values.map((value, i) => `<ROW RECORDID="${i + 1}"><COL><DATA>${value}</DATA></COL></ROW>`).join('')}
        </RESULTSET>
      </FMPXMLRESULT>`,
    );
    const source = filemakerReader({
      platform: 'filemaker',
      address: '',
      client() {
        throw new Error('FileMaker does not use a remote client');
      },
      credential: {
        kind: 'upload',
        upload: {
          id: 'upload',
          platform: 'filemaker',
          orgId: 'org',
          userId: 'user',
          dir,
          files: [{ path, name: 'export.xml', size: 0, role: 'table' }],
          totalBytes: 0,
          createdAt: 0,
          locked: false,
        },
      },
    }).source('upload');
    await test(source);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it.each([
  ['6/15/2025 1:15:00.125 PM', '2025-06-15T13:15:00.125Z'],
  ['6/15/2025 12:15:00.4 AM', '2025-06-15T00:15:00.400Z'],
  ['2025-06-15T13:15:00.125+02:00', '2025-06-15T11:15:00.125Z'],
])('preserves timestamp milliseconds in %s', (raw, expected) => {
  expect(parseFileMakerTimestamp(raw, 'mdy')).toBe(expected);
});

it.each(['1e-350', '1e350', '4e-324'])(
  'preserves an out-of-range NUMBER (%s) as text and reports it',
  async (raw) => {
    await withExport('NUMBER', [raw], async (source) => {
      const [table] = (await source.schema()).tables;
      const [field] = table!.fields;
      if (field?.kind !== 'value') throw new Error('Expected a value field');
      const converted: unknown[] = [];
      for await (const [row] of source.records(table!)) {
        converted.push(field.read(row!.values[field.source.id]));
      }
      expect(converted).toEqual([raw]);
      expect(field.notes).toContainEqual(
        expect.objectContaining({ key: 'import.platform.report.numberPrecisionText' }),
      );
    });
  },
);

it('keeps a sole long-text source column in the final table plan', async () => {
  const body = 'A'.repeat(120_000);
  await withExport('TEXT', [body], async (source) => {
    const [table] = planBase(await source.schema()).tables;
    expect(table!.fields.find((field) => field.source.id === 'col:0')).toMatchObject({
      kind: 'value',
      spec: { type: 'longText' },
    });
  });
});

it('reports overflow even when another NUMBER cell contains nonnumeric text', async () => {
  await withExport('NUMBER', ['unknown', '1e350'], async (source) => {
    const [table] = (await source.schema()).tables;
    const [field] = table!.fields;
    expect(field?.notes.map((note) => note.key)).toEqual([
      'import.platform.report.textNumber',
      'import.platform.report.numberPrecisionText',
    ]);
  });
});

it('keeps a true zero with a large negative exponent numeric', async () => {
  await withExport('NUMBER', ['0e-350'], async (source) => {
    const [table] = (await source.schema()).tables;
    const [field] = table!.fields;
    expect(field).toMatchObject({ kind: 'value', spec: { type: 'number' } });
    if (field?.kind !== 'value') throw new Error('Expected a value field');
    expect(field.read('0e-350')).toBe(0);
  });
});

it('converts a long-text primary in place when the table is at its field limit', () => {
  const longText = (name: string) =>
    valuePlan({ id: name, name }, { type: 'longText', options: { richText: false } }, asText);
  const fields = Array.from({ length: LIMITS.fieldsPerTable - 1 }, (_, i) => longText(`Memo ${i}`));
  const notes = longText('Notes');
  const [table] = planBase({
    tables: [
      {
        id: 'notes',
        name: 'Notes',
        primary: notes.source.id,
        fields: [...fields, notes],
        views: [],
        notes: [],
      },
    ],
    notes: [],
  }).tables;

  expect(table!.primary.spec.type).toBe('text');
  // The candidate becomes the primary itself; no copy is added, so nothing is pushed out.
  expect(table!.fields.find((field) => field.source.id === notes.source.id)).toBe(table!.primary);
  expect(table!.fields).toHaveLength(LIMITS.fieldsPerTable);
  expect(table!.fields.filter((field) => field.kind !== 'omitted')).toHaveLength(LIMITS.fieldsPerTable);
});
