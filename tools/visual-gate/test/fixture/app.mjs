// A tiny stand-in app for unit tests.  Variants: base, clean (timestamp noise only), regress (badge color + clipped button + banner).
import http from 'node:http';

export function page(variant, stamp) {
  const regress = variant === 'regress';
  return `<!doctype html><html><head><meta charset="utf-8"><style>
body{font:16px sans-serif;margin:0;background:#fff;color:#222}
header{padding:20px 32px;border-bottom:1px solid #ddd;display:flex;justify-content:space-between}
main{padding:32px}
.card{border:1px solid #ccc;border-radius:8px;padding:20px;width:420px;margin-bottom:24px}
.badge{display:inline-block;padding:4px 10px;border-radius:12px;color:#fff;background:${regress ? '#d32f2f' : '#2e7d32'}}
.btn{display:inline-block;padding:10px 18px;background:#1565c0;color:#fff;border-radius:6px;width:${regress ? '60px' : 'auto'};overflow:hidden;white-space:nowrap}
.banner{background:#fff3cd;padding:12px;margin-bottom:16px;width:420px}
.ts{color:#666}
</style></head><body>
<header><strong>Tasks</strong><span class="ts" id="ts">${stamp}</span></header>
<main>${regress ? '<div class="banner">Save failed</div>' : ''}
<div class="card"><h2>Release checklist</h2><p><span class="badge">Active</span></p><p><a class="btn">Save changes</a></p></div>
</main></body></html>`;
}

export function serve(variant, stamp = '12:00:00') {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(page(variant, variant === 'clean' ? '12:00:07' : stamp));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` })));
}
