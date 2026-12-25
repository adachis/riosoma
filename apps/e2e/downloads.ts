import { expect, type Download, type Locator, type Page, type Response } from './accessibility';

export async function downloadNamedBlob(page: Page, press: Locator, name: string): Promise<Download> {
  const clicked = await page.evaluateHandle(() => {
    const names = new Map<string, string>();
    const listener = new AbortController();
    document.addEventListener(
      'click',
      (event) => {
        if (!(event.target instanceof Element)) return;
        const anchor = event.target.closest<HTMLAnchorElement>('a[download]');
        if (anchor?.protocol === 'blob:') names.set(anchor.href, anchor.download);
      },
      { capture: true, signal: listener.signal },
    );
    return { names, listener };
  });
  const dispositions: string[] = [];
  const origin = new URL(page.url()).origin;
  const record = (response: Response) => {
    const disposition = response.headers()['content-disposition'];
    if (disposition && response.url().startsWith(`${origin}/api/`)) dispositions.push(disposition);
  };
  page.on('response', record);
  try {
    const [file] = await Promise.all([page.waitForEvent('download'), press.click()]);
    expect(await clicked.evaluate(({ names }, url) => names.get(url), file.url())).toBe(name);
    expect(dispositions).toHaveLength(1);
    expect(dispositions[0]?.split('; ').slice(1)).toEqual([
      `filename="${name}"`,
      `filename*=UTF-8''${encodeURIComponent(name)}`,
    ]);
    expect(file.suggestedFilename()).toBe(name);
    return file;
  } finally {
    page.off('response', record);
    await clicked.evaluate(({ listener }) => listener.abort());
    await clicked.dispose();
  }
}
