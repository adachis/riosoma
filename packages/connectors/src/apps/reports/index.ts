import { registerAppCatalog } from '@riosoma/contracts';
import { ga4 } from './ga4.js';
import { googleAds } from './google-ads.js';

export const REPORT_APPS = [ga4, googleAds] as const;
registerAppCatalog(REPORT_APPS.map(({ catalog }) => catalog));
