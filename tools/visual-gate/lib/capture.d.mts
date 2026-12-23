import type { Page, Browser } from 'playwright';
export const VIEWPORT: { width: number; height: number };
export function settle(page: Page): Promise<void>;
export function freezePage(page: Page, maskSelectors?: string[], settleMs?: number): Promise<void>;
export function shoot(page: Page): Promise<Buffer>;
export function captureScreens(browser: Browser, config: unknown, baseUrl: string, outDir: string): Promise<Record<string, string>>;
