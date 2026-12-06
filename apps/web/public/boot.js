// Paint the saved theme before first render and disable Zod's eval probe under CSP.
(window.__zod_globalConfig ??= {}).jitless = true;

(function () {
  // See packages/contracts/src/retired-themes.ts.
  var RETIRED = {
    'colorful-minimalist': 'london',
    kicks: 'brutalist-neo',
    'maximalist-lite': 'maximalist',
    'pixel-art-game': 'retro-game-manual',
    'shabby-chic': 'victorian',
  };
  /* BEGIN GENERATED THEME RENAMES */
  var THEME_RENAMES = { 'industrial-retrofuturism': 'industrial', 'retro-neo-future': 'retro-neon-future' };
  /* END GENERATED THEME RENAMES */
  var has = Object.prototype.hasOwnProperty;
  var slug = /^[a-z0-9-]{1,64}$/;

  var choice = { theme: 'nature', scheme: 'grove' };
  try {
    var saved = JSON.parse(localStorage.getItem('rio.theme') || 'null');
    if (saved && typeof saved.theme === 'string' && slug.test(saved.theme)) {
      choice = has.call(RETIRED, saved.theme) ? { theme: RETIRED[saved.theme] } : saved;
      if (has.call(THEME_RENAMES, choice.theme)) choice.theme = THEME_RENAMES[choice.theme];
    }
  } catch (e) {
    // Keep the default when storage is unavailable.
  }
  var root = document.documentElement;
  root.dataset.theme = choice.theme;
  if (typeof choice.scheme === 'string' && slug.test(choice.scheme)) root.dataset.scheme = choice.scheme;
  if (typeof choice.mode === 'string' && slug.test(choice.mode)) root.dataset.mode = choice.mode;
  var link = document.createElement('link');
  link.id = 'rio-theme';
  link.setAttribute('data-rio-theme', '');
  link.setAttribute('data-rio-theme-boot', 'true');
  link.setAttribute('blocking', 'render');
  link.rel = 'stylesheet';
  link.href = '/themes/' + choice.theme + '/theme.css';
  document.head.appendChild(link);
})();
