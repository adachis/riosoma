import { LIMITS } from '@riosoma/contracts';
import { describe, expect, it } from 'vitest';
import { asText, valuePlan } from './fields.js';
import type { FieldPlan, SourceSchema, ValuePlan } from './model.js';
import { planBase } from './plan.js';

/** A long-text field the way a reader hands it over, reading each cell as plain text. */
const longText = (id: string, name = id): ValuePlan =>
  valuePlan({ id, name }, { type: 'longText', options: { richText: false } }, asText) as ValuePlan;

const schemaWith = (fields: FieldPlan[], primary: string): SourceSchema => ({
  tables: [{ id: 't', name: 'T', primary, fields, views: [], notes: [] }],
  notes: [],
});

/** The original long-text field, kept beside the text copy that names records. */
const keptLongText = (fields: FieldPlan[], id: string): ValuePlan => {
  const found = fields.find((field) => field.source.id === id);
  if (found?.kind !== 'value') throw new Error('Expected the long-text field to be kept');
  return found;
};

/** A second value field, so the long-text candidate is not the table's only one. */
const countField = (): FieldPlan =>
  valuePlan(
    { id: 'count', name: 'Count' },
    { type: 'number', options: { precision: null, thousands: true, allowNegative: true } },
    (value) => value,
  );

describe('a long-text primary candidate', () => {
  it('names records with the text value and keeps the full long text beside it', () => {
    const table = planBase(schemaWith([longText('note', 'Note')], 'note')).tables[0]!;
    expect(table.primary.spec.type).toBe('text');
    expect(table.primary.read('Hello')).toBe('Hello');
    const kept = keptLongText(table.fields, 'note');
    expect(kept.spec.type).toBe('longText');
    expect(kept.read('Hello')).toBe('Hello');
    expect(table.primary.id).not.toBe(kept.id);
    expect(table.primary.notes.some((note) => note.key === 'import.platform.report.primaryShortened')).toBe(
      false,
    );
  });

  it('cuts an oversized name to the text limit, keeps the full text, and reports the cut', () => {
    const table = planBase(schemaWith([longText('note', 'Note')], 'note')).tables[0]!;
    const big = 'A'.repeat(120_000);
    expect(table.primary.read(big)).toBe('A'.repeat(LIMITS.textLength));
    expect(keptLongText(table.fields, 'note').read(big)).toBe(big);
    expect(table.primary.notes).toContainEqual(
      expect.objectContaining({
        key: 'import.platform.report.primaryShortened',
        params: { max: LIMITS.textLength },
      }),
    );
  });

  it('still names records from the long text when another field could be primary', () => {
    const table = planBase(schemaWith([longText('note', 'Note'), countField()], 'note')).tables[0]!;
    expect(table.primary.spec.type).toBe('text');
    expect(table.primary.read('Ada')).toBe('Ada');
    // The long text becomes the primary itself: no copy is added and no long-text field is kept.
    expect(table.fields).toHaveLength(2);
    expect(table.fields.map((field) => field.source.id).sort()).toEqual(['count', 'note']);
    expect(table.primary.source.id).toBe('note');
    expect(table.primary.name).toBe('Note');
    expect(table.fields.some((field) => field.kind === 'value' && field.spec.type === 'longText')).toBe(
      false,
    );
    const count = table.fields.find((field) => field.source.id === 'count');
    expect(count).toMatchObject({ kind: 'value', spec: { type: 'number' } });
  });

  it('cuts an oversized name to the text limit without a kept field when another field exists', () => {
    const table = planBase(schemaWith([longText('note', 'Note'), countField()], 'note')).tables[0]!;
    const big = 'A'.repeat(120_000);
    expect(table.primary.read(big)).toBe('A'.repeat(LIMITS.textLength));
    expect(table.fields).toHaveLength(2);
    expect(table.fields.some((field) => field.kind === 'value' && field.spec.type === 'longText')).toBe(
      false,
    );
    expect(table.primary.notes).toContainEqual(
      expect.objectContaining({
        key: 'import.platform.report.primaryCut',
        params: { max: LIMITS.textLength },
      }),
    );
    expect(table.primary.notes.some((note) => note.key === 'import.platform.report.primaryShortened')).toBe(
      false,
    );
  });
});
