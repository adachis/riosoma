import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';

const { gzip: encodeGzip } = createRequire(import.meta.url)('pako') as {
  gzip: (source: Uint8Array, options: { level: number }) => Uint8Array;
};

export const SHELL_BUDGET = 250_000;
export const PRECACHE_BUDGET = 60_000;

export const RECOVERY_ENTRIES = [
  'src/shell/ToastRegion.tsx',
  'src/shell/FeatureErrorDialog.tsx',
  '../../packages/ui/src/ButtonTooltip.tsx',
];

const NON_STARTUP_CALLEES = new Set([
  'lazy',
  'lazyFeature',
  'lazyRouteComponent',
  'catalogRoute',
  'useEffect',
  'useLayoutEffect',
  'addEventListener',
  'queryOptions',
]);

function resolveLocalModule(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.js`,
    `${base}.mjs`,
    resolve(base, 'index.ts'),
    resolve(base, 'index.tsx'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && !candidate.endsWith('.d.ts')) return candidate;
  }
  return null;
}

interface ParsedModule {
  sourceFile: ts.SourceFile;
  imports: Map<string, { file: string; exportName: string }>;
  reexports: Map<string, { file: string; exportName: string }>;
  decls: Map<string, ts.Node>;
  falseFlags: Set<string>;
}

function parseModule(file: string, cache: Map<string, ParsedModule>): ParsedModule {
  const cached = cache.get(file);
  if (cached) return cached;
  const text = readFileSync(file, 'utf8');
  const sourceFile = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const imports = new Map<string, { file: string; exportName: string }>();
  const reexports = new Map<string, { file: string; exportName: string }>();
  const decls = new Map<string, ts.Node>();
  const falseFlags = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const target = resolveLocalModule(file, statement.moduleSpecifier.text);
      if (!target || !statement.importClause) continue;
      if (statement.importClause.name)
        imports.set(statement.importClause.name.text, { file: target, exportName: 'default' });
      const bindings = statement.importClause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          imports.set(element.name.text, {
            file: target,
            exportName: (element.propertyName ?? element.name).text,
          });
        }
      }
    } else if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      const target = resolveLocalModule(file, statement.moduleSpecifier.text);
      if (!target) continue;
      for (const element of statement.exportClause.elements) {
        reexports.set(element.name.text, {
          file: target,
          exportName: (element.propertyName ?? element.name).text,
        });
      }
    } else if (ts.isFunctionDeclaration(statement) && statement.name) {
      decls.set(statement.name.text, statement);
    } else if (ts.isVariableStatement(statement)) {
      const isConst = Boolean(statement.declarationList.flags & ts.NodeFlags.Const);
      for (const decl of statement.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        decls.set(decl.name.text, decl.initializer);
        if (!isConst && decl.initializer.kind === ts.SyntaxKind.FalseKeyword) falseFlags.add(decl.name.text);
      }
    }
  }
  const parsed = { sourceFile, imports, reexports, decls, falseFlags };
  cache.set(file, parsed);
  return parsed;
}

function containsMountRender(node: ts.Node): boolean {
  let found = false;
  const check = (child: ts.Node) => {
    if (
      ts.isCallExpression(child) &&
      ts.isPropertyAccessExpression(child.expression) &&
      ts.isIdentifier(child.expression.expression) &&
      child.expression.expression.text === 'root' &&
      child.expression.name.text === 'render'
    ) {
      found = true;
      return;
    }
    if (!found) ts.forEachChild(child, check);
  };
  check(node);
  return found;
}

/** Collects dynamic imports awaited on the first-render path before mounting. */
export function collectStartupAwaited(srcDir: string): string[] {
  const webRoot = dirname(srcDir);
  const cache = new Map<string, ParsedModule>();
  const visitedDecls = new Set<ts.Node>();
  const found = new Set<string>();

  const resolveExport = (file: string, name: string, seen = new Set<string>()): [string, ts.Node] | null => {
    const key = `${file}:${name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const parsed = parseModule(file, cache);
    const local = parsed.decls.get(name);
    if (local) return [file, local];
    const reexport = parsed.reexports.get(name);
    if (reexport) return resolveExport(reexport.file, reexport.exportName, seen);
    return null;
  };

  const followName = (file: string, name: string) => {
    const parsed = parseModule(file, cache);
    if (parsed.decls.has(name)) {
      const decl = parsed.decls.get(name)!;
      if (visitedDecls.has(decl)) return;
      visitedDecls.add(decl);
      walk(file, decl, file === resolve(srcDir, 'main.tsx') && name === 'boot');
      return;
    }
    const imp = parsed.imports.get(name);
    if (!imp || !imp.file.startsWith(srcDir)) return;
    const resolved = resolveExport(imp.file, imp.exportName);
    if (!resolved) return;
    const [targetFile, targetDecl] = resolved;
    if (visitedDecls.has(targetDecl)) return;
    visitedDecls.add(targetDecl);
    walk(targetFile, targetDecl, false);
  };

  const isBootVoid = (expr: ts.Expression): boolean => {
    let inner = expr;
    while (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression)) {
      inner = inner.expression.expression;
    }
    return (
      ts.isCallExpression(inner) && ts.isIdentifier(inner.expression) && inner.expression.text === 'boot'
    );
  };

  const walk = (file: string, node: ts.Node, stopAtMount: boolean) => {
    const parsed = parseModule(file, cache);
    const visit = (current: ts.Node | undefined): void => {
      if (!current) return;
      if (
        ts.isIfStatement(current) &&
        ts.isIdentifier(current.expression) &&
        parsed.falseFlags.has(current.expression.text)
      ) {
        visit(current.elseStatement);
        return;
      }
      if (ts.isVoidExpression(current) && !isBootVoid(current.expression)) {
        return;
      }
      if (ts.isCallExpression(current)) {
        if (current.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const specifier = current.arguments[0];
          if (specifier && ts.isStringLiteral(specifier)) {
            const target = resolveLocalModule(file, specifier.text);
            if (target && target.startsWith(srcDir)) found.add(relative(webRoot, target).replace(/\\/g, '/'));
          }
          return;
        }
        const callee = ts.isIdentifier(current.expression)
          ? current.expression.text
          : ts.isPropertyAccessExpression(current.expression)
            ? current.expression.name.text
            : '';
        if (NON_STARTUP_CALLEES.has(callee)) return;
        if (ts.isPropertyAccessExpression(current.expression) && current.expression.name.text === 'catch') {
          visit(current.expression.expression);
          return;
        }
        if (ts.isIdentifier(current.expression)) followName(file, current.expression.text);
        else if (
          ts.isPropertyAccessExpression(current.expression) &&
          ts.isIdentifier(current.expression.expression)
        ) {
          followName(file, current.expression.expression.text);
        }
      }
      if (ts.isBlock(current) && stopAtMount) {
        for (const statement of current.statements) {
          if (containsMountRender(statement)) break;
          visit(statement);
        }
        return;
      }
      ts.forEachChild(current, visit);
    };
    visit(node);
  };

  for (const entry of ['main.tsx', 'shell/firstPaintTheme.ts', 'preferences.ts']) {
    const file = resolve(srcDir, entry);
    if (!existsSync(file)) continue;
    const parsed = parseModule(file, cache);
    for (const statement of parsed.sourceFile.statements) {
      if (ts.isImportDeclaration(statement)) continue;
      if (entry === 'main.tsx' && ts.isFunctionDeclaration(statement)) continue;
      walk(file, statement, false);
    }
  }
  return [...found].sort();
}

/** Dynamic entries awaited before first render, so they ship with the startup shell. */
export const STARTUP_AWAITED = collectStartupAwaited(resolve(import.meta.dirname, '../src'));

export interface ManifestEntry {
  file: string;
  imports?: string[];
  css?: string[];
}
export type Manifest = Record<string, ManifestEntry>;

export function gzipAsset(source: Uint8Array): Uint8Array {
  return encodeGzip(source, { level: 6 });
}

/** Follow only static imports because each locale is a separate possible first screen. */
export function measureShell(
  manifest: Manifest,
  read: (file: string) => Buffer,
  size = (file: string) => gzipAsset(read(file)).length,
  srcDir?: string,
) {
  // The default header paints this mask before any feature opens.
  const common = new Set<string>(['index.html', 'brand/riosoma-wordmark-mask.svg']);
  const visited = new Set<string>();
  const visit = (key: string, files: Set<string>) => {
    if (visited.has(key)) return;
    const entry = manifest[key];
    if (!entry) throw new Error(`Missing manifest entry: ${key}`);
    visited.add(key);
    files.add(entry.file);
    for (const css of entry.css ?? []) files.add(css);
    for (const dependency of entry.imports ?? []) visit(dependency, files);
  };
  visit('index.html', common);
  if (manifest['src/screens/HomeScreen.tsx']) visit('src/screens/HomeScreen.tsx', common);
  for (const key of srcDir ? collectStartupAwaited(srcDir) : STARTUP_AWAITED)
    if (manifest[key]) visit(key, common);
  const html = read('index.html').toString('utf8');
  for (const match of html.matchAll(/(?:src|href)=["']\/?([^"']+\.(?:js|css))["']/g)) common.add(match[1]!);
  const sizes = new Map<string, number>();
  const gzip = (file: string) => {
    let bytes = sizes.get(file);
    if (bytes === undefined) {
      bytes = size(file);
      sizes.set(file, bytes);
    }
    return bytes;
  };
  const locales = Object.keys(manifest).filter((key) =>
    /^src\/locales\/[^/]+\/messages\.po\?shell$/.test(key),
  );
  if (!locales.length) throw new Error('No startup locale catalogs in the manifest');
  const measurements = locales
    .map((key) => {
      const files = new Set(common);
      visited.clear();
      visit(key, files);
      return {
        locale: key.split('/')[2]!,
        gzip: [...files].reduce((sum, file) => sum + gzip(file), 0),
        files: [...files].sort(),
      };
    })
    .sort((a, b) => b.gzip - a.gzip);
  const entryGzip = gzip(manifest['index.html']!.file);
  return {
    budget: SHELL_BUDGET,
    entryGzip,
    commonFiles: [...common].sort(),
    locales: measurements,
    largest: measurements[0]!,
    files: [...sizes].map(([file, gzip]) => ({ file, gzip })).sort((a, b) => b.gzip - a.gzip),
  };
}

/** Keep the worker's recovery graph and its transfer report on the same static imports. */
export function precacheFiles(manifest: Manifest, shell: ReturnType<typeof measureShell>): string[] {
  const files = new Set(shell.commonFiles);
  const visited = new Set<string>();
  const visit = (key: string) => {
    if (visited.has(key)) return;
    visited.add(key);
    const entry = manifest[key];
    if (!entry) throw new Error(`Missing manifest entry: ${key}`);
    files.add(entry.file);
    for (const css of entry.css ?? []) files.add(css);
    for (const dependency of entry.imports ?? []) visit(dependency);
  };
  for (const key of RECOVERY_ENTRIES) visit(key);
  return [...files].sort();
}

/** Recovery assets install in the background and do not count toward any page's shell. */
export function measurePrecache(
  manifest: Manifest,
  read: (file: string) => Buffer,
  shell: ReturnType<typeof measureShell>,
  size = (file: string) => gzipAsset(read(file)).length,
) {
  const common = new Set(shell.commonFiles);
  const files = precacheFiles(manifest, shell).filter((file) => !common.has(file));
  const assets = files.map((file) => ({ file, gzip: size(file) }));
  return {
    budget: PRECACHE_BUDGET,
    gzip: assets.reduce((sum, asset) => sum + asset.gzip, 0),
    files,
    assets: assets.sort((a, b) => b.gzip - a.gzip),
  };
}

function enforceBudget(message: string): void {
  if (process.env.RIOSOMA_ENFORCE_BUDGETS === '1') throw new Error(message);
  console.warn(`${message}.  Set RIOSOMA_ENFORCE_BUDGETS=1 to enforce the budget.`);
}

export function checkShell(
  report: ReturnType<typeof measureShell>,
  precache?: ReturnType<typeof measurePrecache>,
): void {
  console.info(
    `Web shell: ${report.largest.gzip} bytes gzipped (${report.largest.locale}), entry ${report.entryGzip}, budget ${SHELL_BUDGET}` +
      (precache ? `, recovery precache: ${precache.gzip} bytes gzipped, budget ${PRECACHE_BUDGET}` : ''),
  );
  if (report.entryGzip > SHELL_BUDGET || report.largest.gzip > SHELL_BUDGET) {
    enforceBudget(
      `Web shell exceeds ${SHELL_BUDGET} bytes gzipped: ${report.largest.gzip} (${report.largest.locale}), entry ${report.entryGzip}`,
    );
  }
  if (precache && precache.gzip > PRECACHE_BUDGET) {
    enforceBudget(`Web recovery precache exceeds ${PRECACHE_BUDGET} bytes gzipped: ${precache.gzip}`);
  }
}
