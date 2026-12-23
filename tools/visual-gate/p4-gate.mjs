#!/usr/bin/env node
// P4 visual diff gate.  See README.md.
//   p4-gate.mjs run     --config C --before-url U --after-url U --out DIR [--intent TEXT] [--no-llm]
//   p4-gate.mjs capture --config C --url U --out DIR
//   p4-gate.mjs compare --config C --before DIR --after DIR --out DIR [--intent TEXT] [--no-llm]
// Exit code: 0 pass, 1 regression found, 2 the gate itself failed.
import { parseArgs } from 'node:util';
import { compareDirs, loadConfig, runGate } from './lib/gate.mjs';
import { captureScreens } from './lib/capture.mjs';
import { launch } from './lib/browser.mjs';

const [cmd, ...rest] = process.argv.slice(2);
const { values: v } = parseArgs({
  args: rest,
  options: {
    config: { type: 'string' }, url: { type: 'string' }, out: { type: 'string' },
    'before-url': { type: 'string' }, 'after-url': { type: 'string' },
    before: { type: 'string' }, after: { type: 'string' },
    intent: { type: 'string', default: '' }, 'no-llm': { type: 'boolean', default: false },
  },
});

function need(...names) {
  for (const n of names) if (!v[n]) { console.error(`missing --${n}`); process.exit(2); }
}

try {
  need('config', 'out');
  const config = await loadConfig(v.config);
  if (cmd === 'capture') {
    need('url');
    const browser = await launch();
    try { console.log(JSON.stringify(await captureScreens(browser, config, v.url, v.out), null, 2)); } finally { await browser.close(); }
  } else if (cmd === 'compare' || cmd === 'run') {
    let report;
    const common = { config, outDir: v.out, intent: v.intent, review: !v['no-llm'] };
    if (cmd === 'run') {
      need('before-url', 'after-url');
      report = await runGate({ ...common, beforeUrl: v['before-url'], afterUrl: v['after-url'] });
    } else {
      need('before', 'after');
      const browser = await launch();
      try { report = await compareDirs({ ...common, browser, beforeDir: v.before, afterDir: v.after }); } finally { await browser.close(); }
    }
    console.log(`visual gate: ${report.status}`);
    for (const r of report.results) console.log(`  ${r.screen}: ${r.verdict} (${r.source}, ${r.boxes.length} boxes)`);
    process.exit(report.status === 'pass' ? 0 : report.status === 'fail' ? 1 : 2);
  } else {
    console.error('usage: p4-gate.mjs run|capture|compare ...');
    process.exit(2);
  }
} catch (e) {
  console.error(`visual gate error: ${e.stack || e}`);
  process.exit(2);
}
