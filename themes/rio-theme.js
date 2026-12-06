// Riosoma theme switching. Every theme follows the same contract (see themes/README.md):
// one stylesheet per theme, plus data-scheme, data-mode, and data-surface attributes.
//
//   <script src="themes/rio-theme.js"></script>
//   await RioTheme.setTheme('panic-play', { scheme: 'midnight' });
//   RioTheme.setScheme('lagoon');                    // on <html>
//   RioTheme.setScheme('ember', someContainer);      // just that subtree
//   RioTheme.setMode('dark');                        // only for themes whose theme.json lists modes
(function () {
  let base = new URL('./', (document.currentScript && document.currentScript.src) || location.href).href;
  const manifests = new Map();
  let indexPromise = null;
  let generation = 0;
  let pending = null;
  const RETIRED = {
    'colorful-minimalist': 'london',
    kicks: 'brutalist-neo',
    'maximalist-lite': 'maximalist',
    'pixel-art-game': 'retro-game-manual',
    'shabby-chic': 'victorian',
  };
  /* BEGIN GENERATED THEME RENAMES */
  var THEME_RENAMES = {"industrial-retrofuturism":"industrial","retro-neo-future":"retro-neon-future"};
  /* END GENERATED THEME RENAMES */

  function resolveId(id) {
    if (Object.hasOwn(RETIRED, id)) return RETIRED[id];
    return Object.hasOwn(THEME_RENAMES, id) ? THEME_RENAMES[id] : id;
  }

  async function getJSON(path) {
    const res = await fetch(new URL(path, base));
    if (!res.ok) throw new Error(`Couldn't load ${path} (${res.status})`);
    return res.json();
  }

  function list() {
    if (!indexPromise) {
      const request = getJSON('index.json');
      indexPromise = request;
      request.catch(() => {
        if (indexPromise === request) indexPromise = null;
      });
    }
    return indexPromise;
  }

  async function manifest(themeId) {
    const resolved = resolveId(themeId);
    const key = new URL(`${resolved}/theme.json`, base).href;
    if (!manifests.has(key)) {
      const pending = getJSON(key);
      manifests.set(key, pending);
      pending.catch(() => manifests.delete(key));
    }
    return manifests.get(key);
  }

  function startSwitch() {
    pending?.link.remove();
    pending?.settle(null);
    pending = null;
    return ++generation;
  }

  // Keep the old stylesheet active until the newest choice and its sheet are ready.
  function loadStylesheet(href) {
    const current = document.getElementById('rio-theme');
    if (current?.href === href) return Promise.resolve(null);
    const next = Object.assign(document.createElement('link'), { rel: 'stylesheet', href, media: 'not all' });
    return new Promise((resolve, reject) => {
      pending = { link: next, settle: resolve };
      next.onload = () => resolve(pending?.link === next ? next : null);
      // Browsers also fire error when an @import inside the sheet fails (say, Google Fonts while
      // offline). The theme still applies in that case, so only a missing sheet counts as a failure.
      next.onerror = () => {
        if (next.sheet) return next.onload();
        if (pending?.link !== next) return;
        pending = null;
        next.remove();
        reject(new Error(`Couldn't load ${href}`));
      };
      document.head.append(next);
    });
  }

  function setScheme(schemeId, el = document.documentElement) {
    if (schemeId) el.dataset.scheme = schemeId;
    else delete el.dataset.scheme;
  }

  function setMode(mode, el = document.documentElement) {
    if (mode) el.dataset.mode = mode;
    else delete el.dataset.mode;
  }

  async function setTheme(themeId, { scheme, mode } = {}) {
    const version = startSwitch();
    const retired = Object.hasOwn(RETIRED, themeId);
    const resolved = resolveId(themeId);
    const m = await manifest(resolved);
    if (version !== generation) return m;
    const link = await loadStylesheet(new URL(`${resolved}/${m.css}`, base).href);
    if (version !== generation) return m;
    if (link) {
      pending = null;
      document.getElementById('rio-theme')?.remove();
      link.id = 'rio-theme';
      link.media = 'all';
    }
    const root = document.documentElement;
    root.dataset.theme = resolved;
    if (m.skin === 'mos') root.dataset.themeSkin = m.skin;
    else delete root.dataset.themeSkin;
    const aliases = m.schemeAliases ?? {};
    const modeAliases = m.legacyModeAliases ?? {};
    const legacyScheme = scheme ?? m.legacyDefaultScheme;
    const byMode = Object.hasOwn(modeAliases, legacyScheme) ? modeAliases[legacyScheme] : {};
    const candidate = Object.hasOwn(byMode, mode) ? byMode[mode]
      : Object.hasOwn(aliases, scheme) ? aliases[scheme] : scheme;
    setScheme(!retired && m.schemes.some((s) => s.id === candidate) ? candidate : m.defaultScheme);
    setMode(m.modes.length ? (!retired && m.modes.includes(mode) ? mode : m.defaultMode) : null);
    return m;
  }

  window.RioTheme = {
    setTheme,
    setScheme,
    setMode,
    manifest,
    list,
    setBase(url) {
      startSwitch();
      base = new URL(url, location.href).href;
      indexPromise = null;
    },
  };
})();
