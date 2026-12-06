import type {
  AppCatalogEntry,
  CellValue,
  ReportField,
  ReportSetupResult,
  SourceReport,
} from '@riosoma/contracts';
import type { ReportClient } from './transport.js';

export type ReportPreset = SourceReport & { id: string; labelMessageId: string };

export interface ReportShape {
  keys: string[];
  columns: string[];
  currencyColumn?: string;
}

export type MetricKind = 'decimal' | 'integer' | 'micros';
export interface ReportMetric extends ReportField {
  kind: MetricKind;
}

export interface ReportFields {
  dimensions: ReportField[];
  metrics: ReportMetric[];
}

export interface ReportRange {
  start: string;
  end: string;
}

export interface ReportData {
  rows: Record<string, CellValue>[];
  warnings?: string[];
}

export interface ReportSession {
  fields(level?: string): Promise<ReportFields>;
  validate(report: SourceReport): Promise<void>;
  account(): Promise<{ timeZone: string; currency?: string }>;
  accounts?(): Promise<Extract<ReportSetupResult, { kind: 'accounts' }>['accounts']>;
  pages(report: SourceReport, range: ReportRange, previewLimit?: number): AsyncIterable<ReportData>;
}

export interface ReportApp {
  catalog: AppCatalogEntry;
  presets: readonly ReportPreset[];
  shape(report: SourceReport): ReportShape;
  open(client: ReportClient): Promise<ReportSession>;
}
