// @vitest-environment node
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RTL_PSEUDO_LOCALE } from '../../../packages/i18n/src/available';
import { enabledLocales } from '../../../tools/locales';
import {
  checkShell,
  collectStartupAwaited,
  gzipAsset,
  measurePrecache,
  measureShell,
  PRECACHE_BUDGET,
  RECOVERY_ENTRIES,
  SHELL_BUDGET,
  STARTUP_AWAITED,
  type Manifest,
} from './shell-budget';

const manifest: Manifest = {
  'index.html': { file: 'entry.js', imports: ['shared'], css: ['app.css'] },
  shared: { file: 'shared.js', imports: ['index.html'] },
  'src/screens/HomeScreen.tsx': { file: 'home.js', imports: ['shared'], css: ['app.css'] },
  'src/locales/en-US/messages.po?shell': { file: 'english.js', imports: ['shared'] },
  'src/locales/fr/messages.po?shell': { file: 'french.js' },
  'src/locales/en-US/messages.po': { file: 'full-catalog.js' },
  map: { file: 'map.js' },
};

describe('shell budget', () => {
  it('keeps the built recovery shell within the transfer budget', () => {
    const report = JSON.parse(
      readFileSync(resolve(import.meta.dirname, '../dist/bundle-report.json'), 'utf8'),
    );
    expect(report.shell.largest.gzip).toBeLessThanOrEqual(SHELL_BUDGET);
    expect(report.shell.entryGzip).toBeLessThanOrEqual(SHELL_BUDGET);
    expect(report.precache.gzip).toBeLessThanOrEqual(PRECACHE_BUDGET);
  });

  it('counts stylesheets awaited before first render in the shell transfer budget', () => {
    const output = resolve(import.meta.dirname, '../dist');
    const read = (file: string) => readFileSync(resolve(output, file));
    const { shell } = JSON.parse(read('bundle-report.json').toString('utf8')) as {
      shell: ReturnType<typeof measureShell>;
    };
    const manifest = JSON.parse(read('.vite/manifest.json').toString('utf8')) as Manifest;
    const files = new Set(shell.largest.files);
    const visit = (entry: Manifest[string]) => {
      files.add(entry.file);
      for (const file of entry.css ?? []) files.add(file);
      for (const key of entry.imports ?? []) visit(manifest[key]!);
    };
    // main.tsx awaits firstPaintTheme, which awaits the prepare hook for every shipped theme.
    for (const key of STARTUP_AWAITED) if (manifest[key]) visit(manifest[key]!);
    const gzip = [...files].reduce((bytes, file) => bytes + gzipAsset(read(file)).length, 0);
    expect(gzip, `${shell.largest.locale} before first render`).toBeLessThanOrEqual(shell.budget);
  });

  it('keeps the startup shell within budget for every test locale', async () => {
    const root = resolve(import.meta.dirname, '..');
    const scratch = resolve(root, '.unit-logs');
    mkdirSync(scratch, { recursive: true });
    const output = mkdtempSync(resolve(scratch, 'shell-build-'));
    try {
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        NODE_ENV: 'production',
        BABEL_ENV: 'production',
        CI: '1',
        TZ: 'UTC',
        LC_ALL: 'C',
        RIOSOMA_LOCALES: 'en-US', // Test mode always builds all checked-in catalogs.
        RIOSOMA_ENFORCE_BUDGETS: '0', // Assert on the finished artifacts below.
      };
      await promisify(execFile)(
        process.execPath,
        [
          'node_modules/vite/bin/vite.js',
          'build',
          '--mode',
          'test',
          '--outDir',
          output,
          '--logLevel',
          'error',
        ],
        { cwd: root, env, timeout: 360_000 },
      );
      const { shell } = JSON.parse(readFileSync(resolve(output, 'bundle-report.json'), 'utf8')) as {
        shell: ReturnType<typeof measureShell>;
      };
      // The RTL pseudo-locale shares the stretched pseudo-locale's catalog.
      expect(shell.locales.map(({ locale }) => locale).sort()).toEqual(
        enabledLocales(false)
          .filter((locale) => locale !== RTL_PSEUDO_LOCALE)
          .sort(),
      );
      // Production serves .gz siblings via apps/server/src/app.ts:499. The build uses Pako gzip
      // level 6, also used for the live HTML body in apps/server/src/http/shell.ts:35.
      for (const locale of shell.locales) {
        const bytes = locale.files.reduce(
          (sum, file) => sum + statSync(resolve(output, `${file}.gz`)).size,
          0,
        );
        expect(bytes, locale.locale).toBe(locale.gzip);
        expect(bytes, locale.locale).toBeLessThanOrEqual(SHELL_BUDGET);
      }
    } finally {
      rmSync(output, { recursive: true, force: true });
    }
  }, 380_000);

  it('keeps appearance pickers, specimens and logo previews out of startup', () => {
    const output = resolve(import.meta.dirname, '../dist');
    const report = JSON.parse(readFileSync(resolve(output, 'bundle-report.json'), 'utf8'));
    const startup = new Set(report.shell.largest.files);
    const appearance = report.chunks.filter((chunk: { modules: { id: string }[] }) =>
      chunk.modules.some(({ id }) =>
        /\/(?:QuickAppearance|AppearanceSettings|OrganizationAppearanceSettings|OrganizationLogoPreviews|ThemeSpecimen|OrganizationLogo)\.tsx$/.test(
          id,
        ),
      ),
    );
    expect(appearance.length).toBeGreaterThan(0);
    for (const { file } of appearance) expect(startup.has(file), file).toBe(false);
    const catalog = report.shell.largest.files.find((file: string) => /\/messages-/.test(file));
    expect(readFileSync(resolve(output, catalog), 'utf8')).not.toContain('shell.appearance.forced');
  });

  it('precaches deferred notices and recovery controls with every static dependency', () => {
    const output = resolve(import.meta.dirname, '../dist');
    const built = JSON.parse(readFileSync(resolve(output, '.vite/manifest.json'), 'utf8')) as Manifest;
    const worker = readFileSync(resolve(output, 'sw.js'), 'utf8');
    const report = JSON.parse(readFileSync(resolve(output, 'bundle-report.json'), 'utf8'));
    const visited = new Set<string>();
    const check = (key: string) => {
      if (visited.has(key)) return;
      visited.add(key);
      const entry = built[key];
      expect(entry).toBeDefined();
      expect(worker).toContain(entry!.file);
      for (const css of entry!.css ?? []) expect(worker).toContain(css);
      for (const dependency of entry!.imports ?? []) check(dependency);
    };
    for (const key of RECOVERY_ENTRIES) {
      check(key);
      expect(report.shell.commonFiles).not.toContain(built[key]!.file);
    }
    const precache = measurePrecache(built, (file) => readFileSync(resolve(output, file)), report.shell);
    expect(report.precache).toEqual(precache);
    for (const file of precache.files) {
      expect(worker).toContain(file);
      expect(report.shell.commonFiles).not.toContain(file);
      expect(file).not.toMatch(/\/(?:Dialog|Modal|Autocomplete)-/);
    }
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('counts shared files once, includes home and boot assets, and measures one locale at a time', () => {
    const assets = new Map<string, Buffer>();
    const read = (file: string) => assets.get(file) ?? Buffer.from(file);
    assets.set('index.html', Buffer.from('<script src="/boot.js"></script><link href="/layers.css">'));
    const report = measureShell({ ...manifest, 'src/mos.css': { file: 'mos.css' } }, read);
    const expected = [
      'index.html',
      'entry.js',
      'shared.js',
      'home.js',
      'app.css',
      'mos.css',
      'boot.js',
      'layers.css',
      'brand/riosoma-wordmark-mask.svg',
    ];
    for (const locale of report.locales) {
      const catalog = locale.locale === 'fr' ? 'french.js' : 'english.js';
      expect(locale.files).toEqual([...expected, catalog].sort());
      expect(locale.gzip).toBe(
        [...expected, catalog].reduce((sum, file) => sum + gzipAsset(read(file)).length, 0),
      );
    }
    expect(report.commonFiles).toEqual(expected.sort());
    expect(() => checkShell(report)).not.toThrow();
  });

  it('rejects a first screen whose visible wordmark takes it over budget', () => {
    vi.stubEnv('RIOSOMA_ENFORCE_BUDGETS', '1');
    const artwork = Buffer.alloc(SHELL_BUDGET);
    // Incompressible artwork makes the logo itself cross the transfer budget.
    let state = 42;
    for (let index = 0; index < artwork.length; index++) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      artwork[index] = state & 255;
    }
    const report = measureShell(manifest, (file) =>
      file === 'brand/riosoma-wordmark-mask.svg' ? artwork : Buffer.from(file),
    );
    expect(() => checkShell(report)).toThrow(/exceeds/);
  });

  it('fails for an oversized first screen even with a small entry', () => {
    vi.stubEnv('RIOSOMA_ENFORCE_BUDGETS', '1');
    const report = measureShell(manifest, (file) => Buffer.from(file));
    expect(() => checkShell({ ...report, largest: { ...report.largest, gzip: SHELL_BUDGET + 1 } })).toThrow(
      /exceeds/,
    );
    expect(() => checkShell({ ...report, entryGzip: SHELL_BUDGET + 1 })).toThrow(/entry/);
  });

  it('counts shared recovery dependencies and CSS once without shell or dynamic feature assets', () => {
    const built: Manifest = {
      ...manifest,
      [RECOVERY_ENTRIES[0]!]: { file: 'toast.js', imports: ['recovery', 'shared'], css: ['toast.css'] },
      [RECOVERY_ENTRIES[1]!]: { file: 'error.js', imports: ['shared'] },
      [RECOVERY_ENTRIES[2]!]: { file: 'tooltip.js', imports: ['recovery'], css: ['toast.css'] },
      recovery: { file: 'recovery.js', imports: [RECOVERY_ENTRIES[0]!] },
    };
    const read = (file: string) => Buffer.from(file);
    const shell = measureShell(built, read);
    const report = measurePrecache(built, read, shell);
    const files = ['toast.js', 'toast.css', 'error.js', 'tooltip.js', 'recovery.js'].sort();
    expect(report.files).toEqual(files);
    expect(report.gzip).toBe(files.reduce((sum, file) => sum + gzipAsset(read(file)).length, 0));
    expect(report.budget).toBe(PRECACHE_BUDGET);
    expect(() => measurePrecache(manifest, read, shell)).toThrow(/Missing manifest entry/);
  });

  it('rejects oversized recovery precaches while the page shell stays within budget', () => {
    vi.stubEnv('RIOSOMA_ENFORCE_BUDGETS', '1');
    const shell = measureShell(manifest, (file) => Buffer.from(file));
    const recovery = Buffer.alloc(PRECACHE_BUDGET);
    let state = 42;
    for (let index = 0; index < recovery.length; index++) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      recovery[index] = state & 255;
    }
    const built = {
      ...manifest,
      ...Object.fromEntries(RECOVERY_ENTRIES.map((key) => [key, { file: 'recovery.js' }])),
    };
    const precache = measurePrecache(built, () => recovery, shell);
    expect(precache.gzip).toBeGreaterThan(PRECACHE_BUDGET);
    expect(() => checkShell(shell, precache)).toThrow(/recovery precache exceeds 60000/);
    expect(() => checkShell(shell, { ...precache, gzip: PRECACHE_BUDGET })).not.toThrow();
  });

  it('warns about oversized recovery precaches without enforcement', () => {
    vi.stubEnv('RIOSOMA_ENFORCE_BUDGETS', '0');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const summary = vi.spyOn(console, 'info').mockImplementation(() => {});
    const shell = measureShell(manifest, (file) => Buffer.from(file));
    const precache = { budget: PRECACHE_BUDGET, gzip: PRECACHE_BUDGET + 1, files: [], assets: [] };
    expect(() => checkShell(shell, precache)).not.toThrow();
    expect(warning).toHaveBeenCalledWith(
      expect.stringMatching(/recovery precache exceeds.*60000.*RIOSOMA_ENFORCE_BUDGETS=1/),
    );
    expect(summary).toHaveBeenCalledWith(expect.stringMatching(/Web shell:.*recovery precache:.*60000/));
  });

  it.each([undefined, '0', 'true'])(
    'warns about oversized shells without enforcement set to 1 (%s)',
    (enforcement) => {
      vi.stubEnv('RIOSOMA_ENFORCE_BUDGETS', enforcement);
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const size = vi.spyOn(console, 'info').mockImplementation(() => {});
      const report = measureShell(manifest, (file) => Buffer.from(file));
      for (const oversized of [
        { ...report, largest: { ...report.largest, gzip: SHELL_BUDGET + 1 } },
        { ...report, entryGzip: SHELL_BUDGET + 1 },
      ]) {
        expect(() => checkShell(oversized)).not.toThrow();
      }
      expect(warning).toHaveBeenCalledTimes(2);
      expect(warning).toHaveBeenCalledWith(
        expect.stringMatching(/exceeds.*250000.*RIOSOMA_ENFORCE_BUDGETS=1/),
      );
      expect(size).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['0', '1'])('reports an in-budget shell without a warning in mode %s', (enforcement) => {
    vi.stubEnv('RIOSOMA_ENFORCE_BUDGETS', enforcement);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const size = vi.spyOn(console, 'info').mockImplementation(() => {});
    const report = measureShell(manifest, (file) => Buffer.from(file));
    expect(() => checkShell(report)).not.toThrow();
    expect(size).toHaveBeenCalledWith(expect.stringContaining(String(report.largest.gzip)));
    expect(warning).not.toHaveBeenCalled();
  });

  it('derives awaited startup imports from the first-render path and catches uncounted ones', () => {
    expect(STARTUP_AWAITED).toEqual(collectStartupAwaited(resolve(import.meta.dirname, '../src')));
    expect(STARTUP_AWAITED).toContain('src/mos.css');
    const scratch = resolve(import.meta.dirname, '../.unit-logs');
    mkdirSync(scratch, { recursive: true });
    const root = mkdtempSync(resolve(scratch, 'awaited-'));
    try {
      const src = join(root, 'src');
      mkdirSync(join(src, 'shell'), { recursive: true });
      writeFileSync(join(src, 'mos.css'), '');
      writeFileSync(join(src, 'extra.css'), '');
      writeFileSync(join(src, 'boot-extra.ts'), 'export const extra = 1;\n');
      writeFileSync(join(src, 'transitive.ts'), 'export const transitive = 1;\n');
      writeFileSync(join(src, 'after-mount.ts'), 'export const after = 1;\n');
      writeFileSync(join(src, 'unawaited.ts'), 'export const unawaited = 1;\n');
      writeFileSync(join(src, 'lazy.tsx'), 'export const Lazy = () => null;\n');
      writeFileSync(
        join(src, 'preferences.ts'),
        `export const themes = new ThemeController('/themes/', undefined, undefined, {}, ({ skin }) =>
          skin === 'mos' ? import('./mos.css') : import('./extra.css'),
        );\n`,
      );
      writeFileSync(
        join(src, 'helper.ts'),
        `export async function loadHelper() {
  return import('./transitive.ts');
}\n`,
      );
      writeFileSync(
        join(src, 'shell/firstPaintTheme.ts'),
        `import { themes } from '../preferences';
import { loadHelper } from '../helper';
export async function firstPaintTheme(choice: unknown) {
  await loadHelper();
  await themes.apply(choice);
}\n`,
      );
      writeFileSync(
        join(src, 'main.tsx'),
        `import { firstPaintTheme } from './shell/firstPaintTheme';
const LazyScreen = lazy(() => import('./lazy.tsx'));
async function boot() {
  void import('./unawaited.ts');
  await import('./boot-extra.ts');
  await firstPaintTheme({});
  root.render(LazyScreen);
  void import('./after-mount.ts');
}
void boot().catch(() => {});\n`,
      );
      const built: Manifest = {
        ...manifest,
        'src/mos.css': { file: 'mos.css' },
        'src/extra.css': { file: 'extra.css' },
        'src/boot-extra.ts': { file: 'boot-extra.js' },
        'src/transitive.ts': { file: 'transitive.js' },
        'src/after-mount.ts': { file: 'after-mount.js' },
        'src/unawaited.ts': { file: 'unawaited.js' },
        'src/lazy.tsx': { file: 'lazy.js' },
      };
      const report = measureShell(built, (file) => Buffer.from(file), undefined, src);
      expect(report.commonFiles).toContain('mos.css');
      expect(report.commonFiles).toContain('extra.css');
      expect(report.commonFiles).toContain('boot-extra.js');
      expect(report.commonFiles).toContain('transitive.js');
      expect(report.commonFiles).not.toContain('after-mount.js');
      expect(report.commonFiles).not.toContain('unawaited.js');
      expect(report.commonFiles).not.toContain('lazy.js');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails if a startup dependency or the active locale measurement is missing', () => {
    expect(() =>
      measureShell({ 'index.html': manifest['index.html']! }, (file) => Buffer.from(file)),
    ).toThrow(/Missing manifest entry/);
    expect(() => measureShell({ 'index.html': { file: 'entry.js' } }, (file) => Buffer.from(file))).toThrow(
      /No startup locale/,
    );
  });
});
