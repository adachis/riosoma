import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { diffPngs } from './diff.mjs';
import { reviewScreen } from './p4.mjs';
import { captureScreens } from './capture.mjs';
import { launch } from './browser.mjs';

export async function loadConfig(path) {
  const abs = resolve(path);
  const config = JSON.parse(await readFile(abs, 'utf8'));
  config.configDir = dirname(abs);
  if (!Array.isArray(config.screens) || config.screens.length === 0) throw new Error(`${path}: no screens`);
  return config;
}

/** Compare two folders of <screenId>.png files and review the differences. */
export async function compareDirs({ browser, config, beforeDir, afterDir, outDir, intent = '', review = true, env, fetchImpl }) {
  await mkdir(outDir, { recursive: true });
  const page = await browser.newPage();
  const results = [];
  try {
    await page.setContent('<!doctype html><title>diff</title>');
    for (const screen of config.screens) {
      const before = await readFile(join(beforeDir, `${screen.id}.png`));
      const after = await readFile(join(afterDir, `${screen.id}.png`));
      const diff = await diffPngs(page, before, after, config.diff || {});
      const base = join(outDir, screen.id);
      await mkdir(base, { recursive: true });
      await writeFile(join(base, 'before.png'), before);
      await writeFile(join(base, 'after.png'), after);
      await writeFile(join(base, 'annotated.png'), diff.annotated);
      for (const c of diff.crops) {
        await writeFile(join(base, `box${c.id}-before.png`), c.before);
        await writeFile(join(base, `box${c.id}-after.png`), c.after);
      }
      let verdict;
      if (!review) {
        verdict = { verdict: diff.boxes.length ? 'unreviewed' : 'pass', source: 'no-llm', summary: '', boxes: [] };
      } else {
        verdict = await reviewScreen({ screenId: screen.id, before, diff, noise: config.noise, intent, env, fetchImpl });
      }
      results.push({
        screen: screen.id,
        verdict: verdict.verdict,
        source: verdict.source,
        summary: verdict.summary,
        changedPixels: diff.changedPixels,
        boxes: diff.boxes.map((b) => ({ ...b, review: (verdict.boxes || []).find((x) => x.id === b.id) || null })),
        primary: verdict.primary || null,
        escalation: verdict.escalation || null,
      });
    }
  } finally {
    await page.close();
  }
  const status = results.some((r) => r.verdict === 'error')
    ? 'error'
    : results.some((r) => r.verdict === 'fail' || r.verdict === 'unreviewed')
      ? 'fail'
      : 'pass';
  const report = { app: config.app, intent, status, results };
  await writeFile(join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  await writeFile(join(outDir, 'report.md'), renderMarkdown(report));
  return report;
}

export function renderMarkdown(report) {
  const lines = [`## Visual gate: ${report.status.toUpperCase()} (${report.app})`, ''];
  if (report.intent) lines.push(`Stated intent: ${report.intent}`, '');
  lines.push('| Screen | Verdict | Reviewer | Changed boxes |', '|---|---|---|---|');
  for (const r of report.results) lines.push(`| ${r.screen} | ${r.verdict} | ${r.source} | ${r.boxes.length} |`);
  for (const r of report.results.filter((x) => x.verdict !== 'pass')) {
    lines.push('', `### ${r.screen}`, r.summary || '');
    for (const b of r.boxes) {
      lines.push(`- Box ${b.id} (${b.x},${b.y} ${b.w}x${b.h}): ${b.review ? `${b.review.class}: ${b.review.reason}` : 'not reviewed'}`);
    }
  }
  return lines.join('\n') + '\n';
}

/** Capture before and after from two running copies of the app, then compare. */
export async function runGate({ config, beforeUrl, afterUrl, outDir, ...rest }) {
  const browser = await launch();
  try {
    // The first page a fresh browser renders can pick different fallback fonts than later pages,
    // which would show up as a diff on the first side captured.  Render once and throw it away.
    // Both sides get the visit, so any state a visit changes (read marks, counters) changes on both.
    await captureScreens(browser, config, beforeUrl, join(outDir, 'shots', 'warmup-before'));
    await captureScreens(browser, config, afterUrl, join(outDir, 'shots', 'warmup-after'));
    const beforeDir = join(outDir, 'shots', 'before');
    const afterDir = join(outDir, 'shots', 'after');
    await captureScreens(browser, config, beforeUrl, beforeDir);
    await captureScreens(browser, config, afterUrl, afterDir);
    return await compareDirs({ browser, config, beforeDir, afterDir, outDir, ...rest });
  } finally {
    await browser.close();
  }
}
