import { ChoiceList, isRecordObject, valueAt } from '../rest/records.js';
import { ConnectorError } from '../types.js';
import type { AppObject } from './types.js';

type Values = NonNullable<AppObject['values']>;

/** Resolve duplicate display names deterministically, including collisions with native field IDs. */
export function fieldLabels(document: unknown, values: Values): Map<string, string> {
  const labels = values.labels!;
  const records = valueAt(document, labels.endpoint.records);
  if (!Array.isArray(records)) throw new ConnectorError('sources.app.discovery');
  const fields = new Map<string, string>();
  const reserved = new Set<string>();
  const pattern = new RegExp(labels.pattern);
  for (const record of records) {
    const id = valueAt(record, labels.id);
    const name = valueAt(record, labels.name);
    if (
      typeof id !== 'string' ||
      !id ||
      typeof name !== 'string' ||
      !name.trim() ||
      Array.from(name).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
    )
      throw new ConnectorError('sources.app.discovery');
    reserved.add(id);
    if (pattern.test(id)) {
      if (fields.has(id)) throw new ConnectorError('sources.app.discovery');
      fields.set(id, name.trim());
    }
  }
  return uniqueFieldNames(fields, reserved, 255 - values.member.length - 1);
}

function uniqueFieldNames(
  fields: ReadonlyMap<string, string>,
  reserved: Set<string>,
  maximum: number,
  unavailable: (name: string) => boolean = () => false,
): Map<string, string> {
  const counts = new Map<string, number>();
  for (const name of fields.values()) {
    const shortened = name.slice(0, maximum);
    counts.set(shortened, (counts.get(shortened) ?? 0) + 1);
  }
  const result = new Map<string, string>();
  for (const [id, name] of [...fields].sort(([a], [b]) => a.localeCompare(b))) {
    let candidate = name.slice(0, maximum);
    let attempt = 0;
    while (reserved.has(candidate) || unavailable(candidate) || (counts.get(candidate) ?? 0) > 1) {
      const suffix = attempt++ === 0 ? ` (${id})` : ` (${id}, ${attempt})`;
      candidate = name.slice(0, Math.max(0, maximum - suffix.length)) + suffix;
    }
    reserved.add(candidate);
    result.set(id, candidate);
  }
  return result;
}

/** Retain the raw value when its option has been removed since the record was saved. */
function optionLabel(value: unknown, options: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'number' || typeof value === 'string') return options.get(String(value)) ?? value;
  if (isRecordObject(value)) return options.get(String(value.id)) ?? value.label ?? value.id ?? null;
  return value;
}

function setLabels(value: unknown, options: ReadonlyMap<string, string>): unknown {
  const ids = typeof value === 'string' ? value.split(',').map((id) => id.trim()) : value;
  if (Array.isArray(ids)) return ChoiceList.from(ids.map((id) => optionLabel(id, options)));
  const label = optionLabel(ids, options);
  return typeof label === 'string' ? new ChoiceList([label], label) : label;
}

/** The list of definitions fixes column names before records arrive and keeps missing fields readable. */
export function customFieldProjection(
  member: string,
  rule: NonNullable<Values['customFields']>,
  definitions: readonly unknown[],
  requestedColumns?: ReadonlySet<string>,
) {
  const pattern = new RegExp(rule.pattern);
  const isFieldKey = (id: string) => /^[a-z0-9_]+$/i.test(id) && pattern.test(id.split('_', 1)[0]!);
  const stableMember = `${member}_by_id`;
  const legacyPrefix = `${member}.`;
  // The original label cannot identify a field after it has been renamed or reused.
  for (const column of requestedColumns ?? []) {
    if (column.startsWith(legacyPrefix) && !isFieldKey(column.slice(legacyPrefix.length)))
      throw new ConnectorError('sources.app.pipedrive.legacyCustomField', undefined, { column });
  }
  const names = new Map<string, string>();
  const fields = new Map<string, { type: unknown; options: Map<string, string>; parts: string[] }>();
  for (const definition of definitions) {
    const id = valueAt(definition, rule.id);
    if (typeof id !== 'string' || !pattern.test(id)) continue;
    if (fields.has(id)) throw new ConnectorError('sources.app.discovery');
    const label = valueAt(definition, rule.name);
    if (typeof label !== 'string' || !label.trim()) continue;
    const type = valueAt(definition, 'field_type');
    const options = new Map<string, string>();
    const rawOptions = valueAt(definition, 'options');
    if (Array.isArray(rawOptions))
      for (const option of rawOptions) {
        const id = valueAt(option, 'id');
        const label = valueAt(option, 'label');
        if ((typeof id === 'number' || typeof id === 'string') && typeof label === 'string')
          options.set(String(id), label);
      }
    const subfields = valueAt(definition, 'subfields');
    const parts = new Set<string>(type === 'monetary' ? ['currency'] : []);
    if (Array.isArray(subfields))
      for (const subfield of subfields) {
        const code = valueAt(subfield, 'field_code');
        if (typeof code === 'string' && /^[a-z][a-z0-9_]*$/.test(code) && code !== 'value') parts.add(code);
      }
    names.set(id, label.trim());
    for (const part of parts) names.set(`${id}_${part}`, `${label.trim()} (${part})`);
    fields.set(id, { type, options, parts: [...parts] });
  }
  const labels = new Map(
    [...uniqueFieldNames(names, new Set(), 255 - member.length - 1, isFieldKey)].map(([id, label]) => [
      `${stableMember}.${id}`,
      `${member}.${label}`,
    ]),
  );
  return Object.assign(
    (record: unknown): unknown => {
      if (!isRecordObject(record)) throw new ConnectorError('sources.app.records');
      const native = { ...record };
      const custom = new Map<string, unknown>();
      const legacy: Array<[string, unknown]> = [];
      const raw = rule.atRoot ? record : record[member];
      if (isRecordObject(raw))
        for (const [id, value] of Object.entries(raw)) {
          if (!rule.atRoot || isFieldKey(id)) {
            custom.set(id, value);
            if (rule.atRoot) delete native[id];
            // Saved tables can still request raw values without exposing duplicate columns.
            if (requestedColumns?.has(`${member}.${id}`)) legacy.push([id, value]);
          }
        }
      for (const [id, { type, options, parts }] of fields) {
        const value = custom.get(id);
        if (type === 'enum') custom.set(id, optionLabel(value, options));
        else if (type === 'set') custom.set(id, setLabels(value, options));
        else if (parts.length) {
          custom.set(id, isRecordObject(value) && Object.hasOwn(value, 'value') ? value.value : value);
          for (const part of parts) {
            const key = `${id}_${part}`;
            custom.set(key, isRecordObject(value) ? (value[part] ?? custom.get(key)) : custom.get(key));
          }
        }
      }
      if (custom.size)
        native[stableMember] = Object.fromEntries([...custom].map(([id, value]) => [id, value ?? null]));
      if (legacy.length) native[member] = Object.fromEntries(legacy);
      else if (custom.size || native[member] == null) delete native[member];
      return native;
    },
    {
      columns: [...labels.keys()],
      labels,
      isCustomColumn: (name: string) => name.startsWith(`${stableMember}.`) || name.startsWith(legacyPrefix),
    },
  );
}

const TEXT_BLOCKS = new Set([
  'paragraph',
  'heading',
  'codeBlock',
  'blockquote',
  'listItem',
  'bulletList',
  'orderedList',
  'table',
  'tableRow',
  'panel',
  'expand',
]);

/** Keep readable text, inline references, and block boundaries from a structured document. */
export function documentText(document: unknown): string {
  const render = (node: unknown): string => {
    if (!isRecordObject(node)) return '';
    if (node.type === 'text') return typeof node.text === 'string' ? node.text : '';
    if (node.type === 'hardBreak') return '\n';
    if (isRecordObject(node.attrs)) {
      if (node.type === 'status') return typeof node.attrs.text === 'string' ? node.attrs.text : '';
      if (node.type === 'date') {
        const timestamp = node.attrs.timestamp;
        if (typeof timestamp !== 'string' || !/^-?\d+$/.test(timestamp)) return '';
        const date = new Date(Number(timestamp));
        // UTC keeps date-only values independent of the sync host's time zone.
        return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : '';
      }
      if (node.type === 'mention' || node.type === 'emoji')
        return String(node.attrs.text ?? node.attrs.shortName ?? '');
      if (node.type === 'inlineCard' || node.type === 'blockCard')
        return typeof node.attrs.url === 'string' ? node.attrs.url : '';
    }
    const text = Array.isArray(node.content) ? node.content.map(render).join('') : '';
    return TEXT_BLOCKS.has(String(node.type)) && !text.endsWith('\n') ? `${text}\n` : text;
  };
  return render(document).replace(/\n+$/, '');
}

function plainValues(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plainValues);
  if (!isRecordObject(value)) return value;
  if (value.type === 'doc' && value.version === 1 && Array.isArray(value.content)) return documentText(value);
  return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, plainValues(inner)]));
}

/** Transform only record values, leaving keys and paging information intact. */
export function projectValues(
  document: unknown,
  recordsPath: string,
  values: Values,
  labels: ReadonlyMap<string, string>,
): unknown {
  const records = valueAt(document, recordsPath);
  if (!Array.isArray(records)) throw new ConnectorError('sources.app.records');
  for (const record of records) {
    if (!isRecordObject(record)) throw new ConnectorError('sources.app.records');
    const member = record[values.member];
    if (!isRecordObject(member)) continue;
    const seen = new Set<string>();
    record[values.member] = Object.fromEntries(
      Object.entries(member).map(([id, value]) => {
        const name = labels.get(id) ?? id;
        // Unlisted fields must never overwrite a discovered field with the same display name.
        if (seen.has(name)) throw new ConnectorError('sources.app.discovery');
        seen.add(name);
        return [name, values.richText ? plainValues(value) : value];
      }),
    );
  }
  return document;
}
