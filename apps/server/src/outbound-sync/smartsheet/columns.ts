import type { SyncOutWrite } from '@riosoma/contracts';
import { z } from 'zod';
import { SmartsheetId } from '../../data/imports/platforms/smartsheet/api.js';
import type { ColumnPlan, OutboundCell, OutsideColumn } from '../destination.js';

export const Column = z.object({
  id: SmartsheetId,
  title: z.string(),
  index: z.number().int().nonnegative(),
  type: z.string(),
  primary: z.boolean().optional(),
  description: z.string().nullish(),
  lockedForUser: z.boolean().optional(),
  systemColumnType: z.string().nullish(),
  autoNumberFormat: z.unknown().optional(),
  formula: z.string().nullish(),
  symbol: z.string().nullish(),
  tags: z.array(z.string()).optional(),
});

const WRITABLE = new Set(['TEXT_NUMBER', 'CHECKBOX', 'DATE', 'PICKLIST', 'MULTI_PICKLIST', 'CONTACT_LIST']);

export function outsideColumn(column: z.infer<typeof Column>): OutsideColumn {
  return {
    id: column.id,
    name: column.title,
    type: column.type,
    primary: column.primary ?? false,
    ...(column.description ? { description: column.description } : {}),
    writable:
      WRITABLE.has(column.type) &&
      !column.lockedForUser &&
      !column.formula &&
      !column.systemColumnType &&
      !column.autoNumberFormat &&
      !column.symbol &&
      !column.tags?.length,
  };
}

export function columnType(plan: ColumnPlan): string {
  if (plan.primary) return 'TEXT_NUMBER';
  switch (plan.kind) {
    case 'checkbox':
      return 'CHECKBOX';
    case 'date':
      return 'DATE';
    case 'singleSelect':
      return 'PICKLIST';
    case 'multipleSelect':
      return 'MULTI_PICKLIST';
    case 'email':
      return 'CONTACT_LIST';
    default:
      return 'TEXT_NUMBER';
  }
}

export function fit(plan: ColumnPlan, column: OutsideColumn): SyncOutWrite | null {
  if (!column.writable) return null;
  // A primary field still fits its native type if its destination column has that type.
  if (column.type === columnType({ ...plan, primary: false })) return 'typed';
  if (column.type === 'TEXT_NUMBER') return 'text';
  return null;
}

export function columnSpec(plan: ColumnPlan) {
  const type = columnType(plan);
  return {
    title: plan.name,
    type,
    ...(plan.description ? { description: plan.description } : {}),
    ...(plan.primary ? { primary: true } : {}),
    ...(type === 'PICKLIST' || type === 'MULTI_PICKLIST'
      ? { options: (plan.choices ?? []).map((choice) => choice.name) }
      : {}),
  };
}

const MAX_NUMBER = 2 ** 53;

export function usesNumberText(column: OutsideColumn, write: SyncOutWrite, cell: OutboundCell): boolean {
  return (
    column.type === 'TEXT_NUMBER' &&
    write === 'typed' &&
    cell.number !== undefined &&
    Math.abs(cell.number) > MAX_NUMBER
  );
}

/** Expand the stored number's decimal representation without locale formatting or display rounding. */
function decimalText(number: number): string {
  const [mantissa, exponent] = Math.abs(number).toString().split('e');
  if (exponent === undefined) return number.toString();
  const [whole, fraction = ''] = mantissa!.split('.');
  const digits = whole! + fraction;
  // Only large magnitudes reach this path, so the exponent moves beyond the last decimal digit.
  return (number < 0 ? '-' : '') + digits.padEnd(whole!.length + Number(exponent), '0');
}

export function cellValue(column: OutsideColumn, write: SyncOutWrite, cell: OutboundCell) {
  const columnId = Number(column.id);
  if (cell.text === '' && cell.number === undefined && cell.boolean === undefined && !cell.date)
    return { columnId, value: null };
  if (write === 'text') return { columnId, value: cell.text };
  switch (column.type) {
    case 'CHECKBOX':
      return { columnId, value: cell.boolean ?? cell.text };
    case 'DATE':
      return { columnId, value: cell.date ?? cell.text };
    case 'PICKLIST':
      // The source may have gained choices since the destination column was created.
      return { columnId, value: cell.choices?.[0] ?? cell.text, strict: false };
    case 'MULTI_PICKLIST':
      return { columnId, objectValue: { objectType: 'MULTI_PICKLIST', values: cell.choices ?? [cell.text] } };
    default:
      // CONTACT_LIST uses the email address as its scalar value.  Datetimes are kept as text.
      return {
        columnId,
        value: usesNumberText(column, write, cell) ? decimalText(cell.number!) : (cell.number ?? cell.text),
      };
  }
}
