import { fixedTimeZone } from '../data/physical/relations.js';
import {
  AppError,
  checkCondition,
  isDateOnly,
  type FilterCondition,
  type FilterGroup,
} from '@riosoma/contracts';
import { z } from 'zod';
import { resultType } from '../data/physical/relations.js';
import type { StoredField } from '../data/types.js';

export const DATE_PERIODS = [
  'today',
  'yesterday',
  'thisWeek',
  'lastWeek',
  'thisMonth',
  'lastMonth',
  'thisQuarter',
  'lastQuarter',
  'thisYear',
  'lastYear',
  'monthToDate',
  'quarterToDate',
  'yearToDate',
  'lastDays',
] as const;

export const DatePeriod = z.enum(DATE_PERIODS);
export type DatePeriod = z.infer<typeof DatePeriod>;

export const DateFilterArgs = z.object({
  field: z.string().min(1).max(200),
  period: DatePeriod.optional(),
  days: z.number().int().min(1).max(100_000).optional(),
  from: z.string().optional(),
  to: z.string().optional(),
});
export type DateFilterInput = z.infer<typeof DateFilterArgs>;

export interface ResolvedDateRange {
  field: string;
  from: string | null;
  to: string | null;
}

export interface ResolvedDateFilter {
  conditions: FilterCondition[];
  dates: ResolvedDateRange;
}

/** Returns today's YYYY-MM-DD calendar date and English weekday name in the given IANA time zone. */
export function currentCalendarDate(timeZone: string, now = new Date()): { date: string; weekday: string } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'long',
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)!.value;
  return {
    date: `${part('year')}-${part('month')}-${part('day')}`,
    weekday: part('weekday'),
  };
}

/** The zone a field shows its days in, which is the viewer's unless the field fixes its own. */
function fieldTimeZone(field: StoredField, viewer: string): string {
  const own = fixedTimeZone(field);
  return own === 'client' ? viewer : own;
}

function parseYmd(ymd: string): [number, number, number] {
  const [y, m, d] = ymd.split('-').map(Number);
  return [y!, m!, d!];
}

function formatYmd(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Pure calendar arithmetic in UTC so DST changes never add or drop a day. */
function shiftCalendarDays(ymd: string, delta: number): string {
  const [year, month, day] = parseYmd(ymd);
  const date = new Date(Date.UTC(year, month - 1, day + delta));
  return formatYmd(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

function lastDayOfMonth(year: number, month: number): string {
  const date = new Date(Date.UTC(year, month, 0));
  return formatYmd(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

function mondayOfWeek(ymd: string): string {
  const [year, month, day] = parseYmd(ymd);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  // Match Postgres date_trunc('week', ...), where weeks start on Monday.
  return shiftCalendarDays(ymd, -((weekday + 6) % 7));
}

function periodBounds(
  period: DatePeriod,
  days: number | undefined,
  today: string,
): { from: string; to: string } {
  const [year, month] = parseYmd(today);
  const quarterStartMonth = Math.floor((month - 1) / 3) * 3 + 1;
  switch (period) {
    case 'today':
      return { from: today, to: today };
    case 'yesterday': {
      const day = shiftCalendarDays(today, -1);
      return { from: day, to: day };
    }
    case 'thisWeek': {
      const from = mondayOfWeek(today);
      return { from, to: shiftCalendarDays(from, 6) };
    }
    case 'lastWeek': {
      const thisMonday = mondayOfWeek(today);
      return { from: shiftCalendarDays(thisMonday, -7), to: shiftCalendarDays(thisMonday, -1) };
    }
    case 'thisMonth':
      return { from: formatYmd(year, month, 1), to: lastDayOfMonth(year, month) };
    case 'lastMonth': {
      const prevYear = month === 1 ? year - 1 : year;
      const prevMonth = month === 1 ? 12 : month - 1;
      return { from: formatYmd(prevYear, prevMonth, 1), to: lastDayOfMonth(prevYear, prevMonth) };
    }
    case 'thisQuarter':
      return {
        from: formatYmd(year, quarterStartMonth, 1),
        to: lastDayOfMonth(year, quarterStartMonth + 2),
      };
    case 'lastQuarter': {
      const prevYear = quarterStartMonth === 1 ? year - 1 : year;
      const prevStartMonth = quarterStartMonth === 1 ? 10 : quarterStartMonth - 3;
      return {
        from: formatYmd(prevYear, prevStartMonth, 1),
        to: lastDayOfMonth(prevYear, prevStartMonth + 2),
      };
    }
    case 'thisYear':
      return { from: formatYmd(year, 1, 1), to: formatYmd(year, 12, 31) };
    case 'lastYear':
      return { from: formatYmd(year - 1, 1, 1), to: formatYmd(year - 1, 12, 31) };
    case 'monthToDate':
      return { from: formatYmd(year, month, 1), to: today };
    case 'quarterToDate':
      return { from: formatYmd(year, quarterStartMonth, 1), to: today };
    case 'yearToDate':
      return { from: formatYmd(year, 1, 1), to: today };
    case 'lastDays':
      return { from: shiftCalendarDays(today, -(days! - 1)), to: today };
  }
}

/** Resolves a `dates` argument into inclusive filter conditions and reported calendar days. */
export function resolveDateFilter(
  fields: readonly StoredField[],
  input: DateFilterInput | undefined,
  timeZone: string,
  findField: (fields: ReadonlyArray<{ id: string; name: string }>, reference: string) => string,
  now = new Date(),
): ResolvedDateFilter | undefined {
  if (!input) return undefined;
  // Resolve through visible fields first so hidden fields fail with data.field.unknown and leak nothing.
  const fieldId = findField(fields, input.field);
  const target = fields.find((field) => field.id === fieldId)!;
  const hasPeriod = input.period !== undefined;
  const hasRange = input.from !== undefined || input.to !== undefined;
  if (hasPeriod && hasRange) throw new AppError('validation_failed', 'data.dates.periodAndRange');
  if (!hasPeriod && !hasRange) throw new AppError('validation_failed', 'data.dates.missingRange');
  if (input.period === 'lastDays' && input.days === undefined)
    throw new AppError('validation_failed', 'data.dates.daysRequired');
  if (input.period !== 'lastDays' && input.days !== undefined)
    throw new AppError('validation_failed', 'data.dates.daysUnexpected');
  if (input.from !== undefined && !isDateOnly(input.from))
    throw new AppError('validation_failed', 'data.dates.invalidDate');
  if (input.to !== undefined && !isDateOnly(input.to))
    throw new AppError('validation_failed', 'data.dates.invalidDate');
  if (input.from !== undefined && input.to !== undefined && input.from > input.to)
    throw new AppError('validation_failed', 'data.dates.invertedRange');

  const resolved = hasPeriod
    ? periodBounds(input.period!, input.days, currentCalendarDate(fieldTimeZone(target, timeZone), now).date)
    : { from: input.from ?? null, to: input.to ?? null };
  const day = (id: string, operator: FilterCondition['operator'], date: string): FilterCondition => ({
    id,
    fieldId,
    operator,
    value: { mode: 'exactDate', date },
  });
  const oneDay = resolved.from !== null && resolved.from === resolved.to;
  const conditions = oneDay
    ? [day('dates_on', 'is', resolved.from!)]
    : [
        ...(resolved.from ? [day('dates_from', 'isOnOrAfter', resolved.from)] : []),
        ...(resolved.to ? [day('dates_to', 'isOnOrBefore', resolved.to)] : []),
      ];
  // The filters themselves decide which fields hold dates, since they skip a condition they can't use.
  if (!conditions.every((condition) => checkCondition(target, condition).usable))
    throw new AppError('validation_failed', 'data.dates.notDate', { params: { field: target.name } });
  // Each condition on a lookup asks whether any of its dates fits, so one date before the range and
  // another after it would pass for a date inside it.
  if (conditions.length > 1 && (target.type === 'lookup' || resultType(target) === 'array'))
    throw new AppError('validation_failed', 'data.dates.several', { params: { field: target.name } });
  return {
    conditions,
    dates: { field: target.name, from: resolved.from, to: resolved.to },
  };
}

/** ANDs resolved date conditions with an existing filter, keeping `any` conditions grouped in an OR. */
export function mergeFilterWithDates(
  whereFilter: FilterGroup | undefined,
  dateConditions: readonly FilterCondition[] | undefined,
): FilterGroup | undefined {
  if (!dateConditions?.length) return whereFilter;
  if (!whereFilter || !whereFilter.conditions.length)
    return { conjunction: 'and', conditions: [...dateConditions] };
  if (whereFilter.conjunction === 'and')
    return { conjunction: 'and', conditions: [...whereFilter.conditions, ...dateConditions] };
  return { conjunction: 'and', conditions: [whereFilter, ...dateConditions] };
}
