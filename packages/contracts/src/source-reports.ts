import { z } from 'zod';

export const GOOGLE_ANALYTICS_READ_SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';
export const GOOGLE_ADS_SCOPE = 'https://www.googleapis.com/auth/adwords';

const field = z
  .string()
  .max(160)
  .regex(/^[a-zA-Z][a-zA-Z0-9_.:]*$/);

/** The provider supplies the daily date and, for ads, the report level's identity columns. */
export const SourceReport = z
  .object({
    name: z.string().trim().min(1).max(120),
    level: field.optional(),
    dimensions: z.array(field).max(7),
    metrics: z.array(field).min(1).max(10),
  })
  .strict()
  .refine(
    ({ dimensions, metrics }) =>
      new Set([...dimensions, ...metrics]).size === dimensions.length + metrics.length,
    'sources.report.fields',
  );
export type SourceReport = z.infer<typeof SourceReport>;

export const ReportSetupOperation = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('accounts') }),
  z.object({ kind: z.literal('fields'), level: field.optional() }),
  z.object({ kind: z.literal('validate'), report: SourceReport }),
]);
export type ReportSetupOperation = z.infer<typeof ReportSetupOperation>;

export interface ReportField {
  name: string;
  label?: string;
  description?: string;
}

export type ReportSetupResult =
  | { kind: 'accounts'; accounts: { value: string; label: string }[] }
  | { kind: 'fields'; dimensions: ReportField[]; metrics: ReportField[] }
  | { kind: 'validate' };
