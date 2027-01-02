import type { FilterGroup } from '@riosoma/contracts';
import { DATE_FUNCTIONS } from '@riosoma/formula';
import type { StoredField } from '../types.js';
import { filterTime } from './filters.js';
import { formulaCalls } from './formulas.js';
import { resultType } from './relations.js';

/** What a read's values and records depend on besides what the records hold. */
export interface ReaderTime {
  /** Whether they depend on the reader's time zone */
  zone: boolean;
  /** The time zones whose current day they depend on.  `client` is the reader's. */
  days: Set<string>;
  /** Whether they depend on the moment of the read */
  moment: boolean;
}

const TODAY = new Set(['TODAY']);
const NOW = new Set(['NOW']);
const DATED = new Set([...DATE_FUNCTIONS, 'CREATED_TIME', 'LAST_MODIFIED_TIME']);

/** Whether a field can give a formula a date, whose day and wording follow a time zone. */
function holdsDates(field: StoredField): boolean {
  const seen = new Set<string>();
  while (
    (field.type === 'lookup' || field.type === 'rollup') &&
    field.relation?.target &&
    !seen.has(field.id)
  ) {
    seen.add(field.id);
    field = field.relation.target;
  }
  if (field.type === 'dateRange' || field.type === 'signature') return true;
  if (field.type === 'formula' && field.options.resultType === 'array') return true;
  return ['date', 'datetime'].includes(resultType(field));
}

/** What a read depends on, through its fields, every field those read in turn, and its filter. */
export function readerTime(
  fields: readonly StoredField[],
  filter: FilterGroup | null = null,
  filterFields: ReadonlyMap<string, StoredField> = new Map(),
): ReaderTime {
  const found: ReaderTime = { moment: false, ...filterTime(filter, filterFields) };
  const seen = new Set<string>();
  const visit = (field: StoredField): void => {
    if (seen.has(field.id)) return;
    seen.add(field.id);
    if (field.type === 'formula') {
      const zone = field.options.timeZone;
      const reads = field.formula?.fields ?? [];
      if (zone === 'client' && (formulaCalls(field, DATED) || reads.some(holdsDates))) found.zone = true;
      if (formulaCalls(field, TODAY)) found.days.add(zone);
      if (formulaCalls(field, NOW)) found.moment = true;
      reads.forEach(visit);
    }
    const relation = field.relation;
    if (!relation) return;
    const kept = relation.conditionFields ?? [];
    if (field.type === 'lookup' || field.type === 'rollup' || field.type === 'count')
      filterTime(field.options.filter, new Map(kept.map((item) => [item.id, item])), found);
    for (const read of [relation.target, relation.primary, ...kept]) if (read) visit(read);
  };
  fields.forEach(visit);
  return found;
}
