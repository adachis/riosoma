import { GOOGLE_ADS_SCOPE, GOOGLE_ANALYTICS_READ_SCOPE } from '@riosoma/contracts';
import { googleCalendar } from './calendars.js';
import type { OAuthProvider } from './providers.js';

function googleReportProvider(id: string, scope: string): OAuthProvider {
  // A Google revocation can also remove another integration's grant in the same project.
  return {
    ...googleCalendar,
    id,
    scope: `openid email profile ${scope}`,
  };
}

export const googleAnalytics = googleReportProvider('google-analytics', GOOGLE_ANALYTICS_READ_SCOPE);
export const googleAds = googleReportProvider('google-ads', GOOGLE_ADS_SCOPE);
