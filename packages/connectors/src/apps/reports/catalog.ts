import type { AppSetting } from '@riosoma/contracts';
import type { ReportPreset } from './types.js';

export const reportWindow: AppSetting = {
  key: 'windowDays',
  type: 'text',
  required: false,
  maxLength: 3,
  pattern: '^(?:[1-9]|[1-9][0-9]|[12][0-9]{2}|3[0-5][0-9]|36[0-5])$',
  labelMessageId: 'sources.report.window',
  helpMessageId: 'sources.report.windowHelp',
};

export function accountSetting(app: string, key: string, required = true): AppSetting {
  const messageId = `sources.report.${app}.${key}`;
  return {
    key,
    type: 'text',
    required,
    maxLength: 32,
    pattern: '^[0-9]{1,32}$',
    labelMessageId: messageId,
    helpMessageId: `${messageId}Help`,
  };
}

export function preset(
  app: string,
  id: string,
  dimensions: string[],
  metrics: string[],
  level?: string,
): ReportPreset {
  return { id, name: id, labelMessageId: `sources.report.${app}.${id}`, level, dimensions, metrics };
}
