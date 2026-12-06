"""Project the mOS component roles and palettes into Riosoma's theme contract."""

import argparse
import csv
from hashlib import sha256
import json
import os
from pathlib import Path
import re

import font_policy
import mos_components
import remote_fonts
import semantic

LOCK = Path(__file__).with_name('mos-theme-lock.json')
CONFIG = Path(__file__).with_name('mos-theme-adapter.json')
SCHEME_MAP = Path(__file__).with_name('mos-scheme-map.tsv')
VARIABLE = re.compile(r'var\(\s*(--[\w-]+)')
FONT_PART = re.compile(r'''var\(--[\w-]+\)|"[^"]+"|'[^']+'|[^,]+''')
IDENTIFIER = re.compile(r'[a-z0-9][a-z0-9-]*')

ON_COLORS = {f'on-{name}': f'--ds-{role}-text' for name, role in
             [('success', 'ok'), ('warning', 'warn'), ('danger', 'bad'), ('info', 'info')]}

ROLES = {
    'border-width': 'border-width', 'control-radius': 'control-radius',
    'panel-radius': 'r-md', 'overlay-radius': 'r-lg', 'check-radius': 'r-xs',
    'height': 'control-h', 'height-sm': 'control-h-sm', 'height-lg': 'control-h-lg',
    'control-type': 'fs-control', 'heading-weight': 'title-weight', 'ui-weight': 'ui-weight',
    'line-height': 'lh-body', 'eyebrow-size': 'eyebrow-size', 'eyebrow-weight': 'eyebrow-weight',
    'eyebrow-tracking': 'eyebrow-tracking', 'eyebrow-font': 'eyebrow-font',
    'shadow-panel': 'elevation-2', 'shadow-popover': 'shadow-pop', 'shadow-dialog': 'shadow-sheet',
    'shadow-button': 'elevation-1', 'shadow-press': 'elevation-1', 'shadow-field': 'elevation-1',
    'shadow-toast': 'shadow-2', 'sidebar': 'sidebar-surface', 'chrome': 'menubar',
    'table-header': 'sunken', 'line': 'divider', 'scrim': 'scrim',
    'press': 'press-transform', 'duration': 't-fast', 'duration-overlay': 't-base', 'ease': 'ease-out',
    'field-surface': 'sunken', 'overlay-surface': 'overlay-solid', 'raised-surface': 'raised',
    'canvas': 'canvas',
    'menubar': 'menubar', 'chrome-ink': 'menubar-text',
    'hover': 'hover', 'pressed': 'pressed', 'selection': 'selection',
    'selection-ink': 'text-selected', 'accent-hover': 'accent-hover', 'accent-pressed': 'accent-pressed',
    'font-chrome': 'font-chrome', 'font-serif': 'font-serif', 'title-weight': 'title-weight',
    'title-size': 'fs-h1', 'figure-size': 'fs-figure', 'figure-font': 'font-mono',
    'figure-weight': 'figure-weight', 'figure-tracking': 'figure-tracking', 'line-height-tight': 'lh-tight',
    'press-filter': 'press-filter', 'surface-radius-sm': 'r-sm', 'surface-radius-xl': 'r-xl',
    **{f'elevation-{n}': f'elevation-{n}' for n in range(1, 11)},
    **{f'space-{n}': f'sp-{n}' for n in range(1, 11)},
    **{f'shadow-{name}': f'shadow-{name}' for name in ('1', '2', 'hard', 'lift', 'pop', 'sheet')},
    **{f'duration-{name}': f't-{name}' for name in ('instant', 'fast', 'base', 'slow', 'deliberate')},
    'ease-in': 'ease-in', 'ease-in-out': 'ease-in-out', 'stagger': 'stagger',
}
FONT_ROLES = {'--ds-' + semantic.MOS_TOKENS[role] for role in ('font-body', 'font-display', 'font-mono')} | {
    '--ds-font-serif', '--ds-font-chrome', '--ds-eyebrow-font',
}

PROFILE_DEFAULTS = {
    'button-font': 'var(--ds-font-sans)', 'tracking': 'normal', 'case': 'none',
    'accent-font': 'var(--ds-font-display)',
    'field': 'var(--ds-panel-solid)', 'button': 'var(--ds-panel-solid)',
    'panel-frame': 'var(--rio-skin-shadow-panel)', 'press-bg': 'var(--rio-surface)',
    'press-ink': 'var(--rio-text)', 'chrome-image': 'none', 'chrome-size': '100% 4px',
    'active-rule': '3px', 'control-padding': 'var(--ds-sp-2)',
    'check-cross': 'none', 'check-tick': 'block', 'check-size': '18px', 'switch-radius': 'var(--ds-r-xs)',
    'switch-width': '40px', 'switch-height': '20px', 'switch-knob': '14px',
    'switch-on': 'var(--rio-accent)', 'switch-ink': 'var(--rio-aa-on-accent)',
    'toast-width': '3px', 'toast-bg': 'var(--rio-surface)', 'toast-ink': 'var(--rio-text)',
    'toast-muted': 'var(--rio-aa-text-muted)', 'toast-use-ink': 'var(--rio-aa-accent-text)',
    'primary-outline': '0px', 'dialog-image': 'var(--rio-skin-chrome-image)',
}


def declarations(css, selector):
    """Read exact root token blocks, excluding conditional and component rules."""
    pattern = rf'^{re.escape(selector)}\s*\{{([^{{}}]*)\}}'
    result = {}
    for block in re.findall(pattern, css, flags=re.M):
        for prop, value in re.findall(r'(--[\w-]+|color-scheme)\s*:\s*([^;]+)', block):
            result[prop] = re.sub(r'\s+', ' ', value).strip()
    return result


def block(selectors, values):
    return ', '.join(selectors) + ' {\n' + ''.join(
        f'  {name}: {value};\n' for name, value in values.items()) + '}\n'


def roles(profile):
    return {
        **{f'--rio-skin-{name}': f'var(--ds-{role})' for name, role in ROLES.items()},
        **{f'--rio-skin-{name}': value for name, value in (PROFILE_DEFAULTS | profile).items()},
    }


def palette_roles(config):
    return {palette: {f'--rio-skin-{name}': value for name, value in overrides.items()}
            for palette, overrides in config.get('paletteRoles', {}).items()}


def compact_rgb(value):
    # Trim surplus upstream precision while keeping sub-byte channel values for CSS compositing.
    return re.sub(r'\brgb\([\d. /]+\)', lambda rgb: re.sub(
        r'\d+\.\d{5,}', lambda channel: f'{float(channel[0]):.4f}'.rstrip('0').rstrip('.'), rgb[0]), value)


def select_roles(values, used):
    selected = {'color-scheme': values['color-scheme']}
    while used:
        name = used.pop()
        if name in selected or name.startswith('--rio-'):
            continue
        if name not in values:
            raise ValueError(f'Missing projected mOS role {name}')
        value = values[name]
        if 'url(' in value.lower() or '!important' in value.lower():
            raise ValueError(f'Unsupported asset or priority in mOS role {name}')
        selected[name] = compact_rgb(value)
        used.update(VARIABLE.findall(value))
    return dict(sorted(selected.items()))


def font_stacks(values, substitutions, role_aliases):
    """Apply only reviewed family substitutions, including indirect eyebrow and chrome stacks."""
    stacks, families = {}, set()
    pending = FONT_ROLES | {var for name, value in role_aliases.items() if name.endswith('-font')
                            for var in VARIABLE.findall(value)}
    while pending:
        role = pending.pop()
        if role in stacks:
            continue
        stack = []
        for part in FONT_PART.findall(values[role]):
            part = part.strip().strip('"\'')
            if ref := VARIABLE.fullmatch(part.removesuffix(')')):
                pending.add(ref[1])
                stack.append(part)
                continue
            family = substitutions.get(part, font_policy.SYSTEM_FALLBACKS.get(part, part))
            if family in font_policy.GENERICS:
                stack.append(family)
            elif family in font_policy.FAMILIES:
                families.add(family)
                stack.append(json.dumps(family, ensure_ascii=False))
            else:
                raise ValueError(f'Unreviewed mOS font family {part!r} in {role}')
        stacks[role] = ', '.join(dict.fromkeys(stack))
    return stacks, families


def aliases_for(theme, variants, rows):
    by_palette = {data['palette']: scheme for scheme, data in variants.items()}
    aliases, modes = {}, {}
    for row in rows:
        old, mode, palette = (row[key] for key in ('scheme', 'mode', 'palette'))
        if not IDENTIFIER.fullmatch(old):
            raise ValueError(f'{theme}: invalid legacy scheme ID {old!r}')
        if palette not in by_palette:
            raise ValueError(f'{theme}: legacy {old}/{mode} targets missing palette {palette}')
        target = by_palette[palette]
        if row.get('appearance') and row['appearance'] != variants[target]['mode'] and row['selection'] not in {
            'nearest swatches (mode unavailable)', 'explicit CRT palette',
        }:
            raise ValueError(f'{theme}: {old}/{mode} would change appearance without review')
        if mode != 'default':
            modes.setdefault(old, {})[mode] = target
        elif old != target:
            if old in variants:
                raise ValueError(f'{theme}: {old} collides with a canonical scheme')
            aliases[old] = target
    return aliases, modes


def read_schemes():
    grouped = {}
    seen = set()
    with SCHEME_MAP.open(encoding='utf-8', newline='') as source:
        for row in csv.DictReader(source, delimiter='\t'):
            key = tuple(row[name] for name in ('theme', 'scheme', 'mode'))
            if key in seen:
                raise ValueError(f'Duplicate legacy scheme mapping: {key}')
            seen.add(key)
            grouped.setdefault(row['theme'], []).append(row)
    return grouped


def font_faces(theme, specs, subsets=None):
    rules, files = [], {}
    for url, families in specs:
        css, sources = remote_fonts.cached_faces(url)
        for face in remote_fonts.FACE_RE.finditer(css):
            family = re.search(r'font-family:\s*([^;]+)', face[1])[1].strip('"\' ')
            if family not in families:
                continue
            style = re.search(r'font-style:\s*([^;]+)', face[1])[1]
            weights = [int(w) for w in re.search(r'font-weight:\s*([^;]+)', face[1])[1].split()]
            if not any(style == wanted_style and weights[0] <= weight <= weights[-1]
                       for wanted_style, weight in families[family]):
                continue
            matches = [source for source in sources if f'url({source["path"]})' in face[1]]
            if subsets is not None and not any(
                remote_fonts.subsets(url).get(source['sourceUrl'], set()) & set(subsets.get(family, ['latin', 'latin-ext']))
                for source in matches
            ):
                continue
            rules.append(face[0])
            for source in sources:
                if f'url({source["path"]})' in face[1]:
                    files[source['path']] = source
    missing = {family for _, families in specs for family in families} - {f['family'] for f in files.values()}
    if missing:
        raise ValueError(f'{theme}: missing reviewed faces for {sorted(missing)}')
    return '\n\n'.join(rules), [files[path] for path in sorted(files)]


def recipe(adapter):
    """Pin the integration inputs also available to an offline build."""
    stylesheets = sorted({url for config in adapter.values() for url, _ in config['fontSources']})
    local = [CONFIG, SCHEME_MAP, Path(__file__), Path(semantic.__file__), Path(font_policy.__file__),
             Path(remote_fonts.__file__)]
    local.extend((Path(mos_components.__file__), mos_components.DATA / 'profiles.json',
                  mos_components.DATA / 'paint.json'))
    local.extend(remote_fonts.CACHE / remote_fonts.cache_name(url) for url in stylesheets)
    return {str(path.relative_to(CONFIG.parent)): sha256(path.read_bytes()).hexdigest() for path in local}


def snapshot(payload):
    files = {}

    def source(path):
        data = (payload / path).read_bytes()
        files[path] = sha256(data).hexdigest()
        return data.decode('utf-8')

    def css(path):
        return re.sub(r'/\*.*?\*/', '', source(path), flags=re.S)

    neutral = css('core/tokens.css')
    # Changes to the shared component rules also need a review of the Riosoma adapters.
    source('core/ds.css')
    source('core/ds-shell.css')
    source('core/ds-style-loader.js')
    source('showcase/principles.json')
    normal = declarations(neutral, ':root')
    dark = declarations(neutral, ':root[data-ds-mode="dark"]')
    styles = {style['id']: style for style in json.loads(source('palettes/styles.json'))}
    palettes = {palette['id']: palette for palette in json.loads(source('palettes/palettes.json'))}
    themes = {}
    adapter = json.loads(CONFIG.read_text())
    legacy = read_schemes()
    if set(adapter) != set(legacy):
        raise ValueError('mOS allowlist and legacy scheme map disagree')
    for theme, config in adapter.items():
        style = styles[config.get('style', theme)]
        selector = f':root[data-ds-style="{style["id"]}"]'
        sheets = [css(path) for path in style['css']['style']]
        for path in style['css']['fonts'] + style['css']['media']:
            source(path)
        specific = {}
        for sheet in sheets:
            specific.update(declarations(sheet, selector))
        used = {'--ds-' + value for value in semantic.MOS_TOKENS.values()} | set(ON_COLORS.values()) | FONT_ROLES
        role_aliases = roles(config['profile'])
        for value in role_aliases.values():
            used.update(VARIABLE.findall(value))
        per_palette = palette_roles(config)
        if set(per_palette) - set(style['palettes']):
            raise ValueError(f'{theme}: component role override applies to an unknown palette')
        varying_roles = {name for overrides in per_palette.values() for name in overrides}
        for overrides in per_palette.values():
            for value in overrides.values():
                used.update(VARIABLE.findall(value))
        variants = {}
        families = set()
        panel_canvas = set(config.get('panelCanvas', []))
        if panel_canvas - set(style['palettes']):
            raise ValueError(f'{theme}: unknown palette in the application canvas overrides')
        for palette_id in style['palettes']:
            palette = palettes[palette_id]
            palette_selector = selector + f'[data-ds-palette="{palette_id}"]'
            palette_tokens = declarations(css(f'palettes/{palette_id}.css'), palette_selector)
            if palette['style'] != style['id'] or palette_tokens.get('color-scheme') != palette['mode']:
                raise ValueError(f'{palette_id}: palette stylesheet and registry disagree')
            values = normal | (dark if palette['mode'] == 'dark' else {}) | specific
            mode_selector = selector + f'[data-ds-mode="{palette["mode"]}"]'
            for sheet in sheets:
                values.update(declarations(sheet, mode_selector))
                values.update(declarations(sheet, palette_selector))
            values.update(palette_tokens)
            values.update(config.get('fontRoles', {}))
            component_roles = mos_components.profile_roles(style['id'], palette_id)
            projected = select_roles(values, used.copy())
            supplemental = select_roles(values, component_roles & values.keys())
            extra = {name: value for name, value in supplemental.items() if name not in projected}
            values = projected
            stacks, named = font_stacks(values, config.get('fontSubstitutions', {}), role_aliases)
            values.update(stacks)
            values.update({name: per_palette.get(palette_id, {}).get(name, role_aliases[name])
                           for name in sorted(varying_roles)})
            if panel_canvas:
                # Some mOS desktops put a saturated desk behind an opposite-ink app window.
                # Riosoma has one text contract for the page and panels, so extend the window face.
                values['--rio-mos-page'] = 'var(--ds-panel-solid)' if palette_id in panel_canvas else 'var(--ds-canvas)'
            families.update(named)
            scheme = config.get('schemeIds', {}).get(palette_id, palette_id.removeprefix(f'{style["id"]}-'))
            if scheme in variants or not IDENTIFIER.fullmatch(scheme):
                raise ValueError(f'{theme}: invalid or duplicate scheme {scheme!r}')
            variants[scheme] = {'palette': palette_id, 'name': palette['name'], 'mode': palette['mode'],
                                'tokens': values, 'componentRoles': extra}
        by_palette = {data['palette']: scheme for scheme, data in variants.items()}
        default = by_palette[style['defaultPalette']]
        registry_defaults = style['defaultPalettes'].copy()
        for mode, palette in config.get('unavailableDefaults', {}).items():
            if registry_defaults.pop(mode) != palette or palettes[palette]['mode'] == mode:
                raise ValueError(f'{theme}: reviewed registry exception has changed')
        defaults = {mode: by_palette[palette] for mode, palette in registry_defaults.items()}
        if set(defaults) != {v['mode'] for v in variants.values()} or any(
            variants[scheme]['mode'] != mode for mode, scheme in defaults.items()
        ):
            raise ValueError(f'{theme}: registry defaults do not cover the available appearances')
        legacy_rows = legacy[theme]
        if legacy_rows[0]['mode'] != 'default':
            raise ValueError(f'{theme}: first scheme map row must record the legacy default')
        aliases, modes = aliases_for(theme, variants, legacy_rows)
        common = {name: value for name, value in variants[default]['tokens'].items()
                  if all(p['tokens'].get(name) == value for p in variants.values())}
        varying = sorted({name for variant in variants.values() for name in variant['tokens']} - common.keys())
        for variant in variants.values():
            # A dependency used by only some palettes must never inherit the parent's value.
            variant['tokens'] = {name: variant['tokens'].get(name, 'initial') for name in varying}
        themes[theme] = {'style': style['id'], 'name': style['name'], 'default': default,
                         'defaultSchemes': defaults, 'legacyDefaultScheme': legacy_rows[0]['scheme'], 'common': common, 'schemes': variants, 'aliases': aliases,
                         'legacyModes': modes, 'fontFamilies': sorted(families)}
    return {'inputs': [{'path': path, 'sha256': digest} for path, digest in sorted(files.items())],
            'recipe': recipe(adapter), 'themes': themes}


def load_lock(adapter):
    locked = json.loads(LOCK.read_text(encoding='utf-8'))
    if set(adapter) != set(locked['themes']) or locked['recipe'] != recipe(adapter):
        raise ValueError('mOS theme recipe changed. Review and update the projection with tools/mos_themes.py.')
    payload = os.environ.get('RIOSOMA_MOS_PAYLOAD')
    if payload and locked != snapshot(Path(payload)):
        raise ValueError(f'mOS source drift in {payload}. Review and update the theme lock.')
    return locked['themes']


def build(theme_id, source, config, prose_references, scope_prose):
    font_css, fonts = font_faces(theme_id, config['fontSources'], config.get('fontSubsets', {}))
    if set(source['fontFamilies']) != {font['family'] for font in fonts}:
        raise ValueError(f'{theme_id}: selected font stacks and reviewed assets disagree')
    common_selectors, selectors = mos_components.scheme_selectors(source)
    # Standalone theme consumers can use the body font even without the packaged faces.
    legacy_fonts = {'--font-body': 'var(--ds-font-sans, system-ui, sans-serif)'}
    defaults = source['schemes'][source['default']]['tokens']
    theme_css = block([f':where({", ".join(common_selectors)})'], defaults)
    varying = {name for overrides in palette_roles(config).values() for name in overrides}
    common_roles = {name: value for name, value in roles(config['profile']).items() if name not in varying}
    theme_css += block(common_selectors, source['common'] | common_roles | legacy_fonts)
    schemes = []
    for scheme, palette in source['schemes'].items():
        delta = {name: value for name, value in palette['tokens'].items() if defaults.get(name) != value}
        if delta:
            theme_css += block(selectors[scheme], delta)
        schemes.append({'id': scheme, 'name': palette['name'], 'palette': palette['palette'],
                        'appearance': palette['mode']})
    mapping = {token: '--ds-' + role for token, role in semantic.MOS_TOKENS.items()}
    if config.get('panelCanvas'):
        mapping['bg'] = '--rio-mos-page'
    theme_css += semantic.css_block(mapping)
    prose = (
        'body { color: var(--ds-text-primary); font-family: var(--ds-font-sans); }\n'
        'h1, h2, h3 { font-family: var(--ds-font-display); }\n'
        'code, pre, kbd { font-family: var(--ds-font-mono); }\n'
        'a { color: var(--rio-aa-link, var(--ds-accent-ink)); }\n'
    )
    prose_references[theme_id] = f'@layer rio.theme {{\n{font_css}\n{theme_css}{prose}}}\n'
    css = (f'/* {source["name"]}. Generated from the mOS theme lock by tools/build_themes.py. */\n'
           f'@layer rio.theme {{\n{font_css}\n{theme_css}{scope_prose(prose)}}}\n')
    manifest = {
        'id': theme_id, 'name': source['name'], 'css': 'theme.css', 'skin': 'mos',
        'defaultScheme': source['default'], 'defaultSchemes': source['defaultSchemes'],
        'legacyDefaultScheme': source['legacyDefaultScheme'], 'schemes': schemes, 'schemeAliases': source['aliases'], 'legacyModeAliases': source['legacyModes'],
        'modes': [], 'defaultMode': None, 'surfaces': [], 'otherAttributes': [],
        'externalImports': [], 'remoteFonts': fonts, 'droppedImports': [],
        'removedImportant': 0, 'removedMotionRules': 0,
        'semantic': {f'--rio-{token}': role for token, role in mapping.items()},
        'legibilityOnColors': ON_COLORS, 'assets': [], 'unresolvedUrls': [],
        'source': {'designSystem': 'mOS 2.0', 'style': source['style'],
                   'lock': 'tools/mos-theme-lock.json'},
    }
    return css, manifest, []


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('payload', nargs='?', type=Path, help='mOS Design System payload folder')
    parser.add_argument('--check', action='store_true', help='compare with the checked-in projection')
    parser.add_argument('--refresh-fonts', action='store_true', help='fetch the selected Google Fonts stylesheets')
    args = parser.parse_args()
    if not args.payload and (not args.check or args.refresh_fonts):
        parser.error('a payload folder is required to update the lock or fonts')
    if args.check and args.refresh_fonts:
        parser.error('--check cannot refresh reviewed stylesheets')
    adapter = json.loads(CONFIG.read_text(encoding='utf-8'))
    try:
        if not args.payload:
            load_lock(adapter)
            return
        if args.refresh_fonts:
            remote_fonts.refresh((url for config in adapter.values() for url, _ in config['fontSources']),
                                 extend=True)
        projected = snapshot(args.payload)
        if args.check:
            locked = json.loads(LOCK.read_text(encoding='utf-8'))
            if locked != projected:
                old = {item['path']: item['sha256'] for item in locked['inputs']}
                new = {item['path']: item['sha256'] for item in projected['inputs']}
                changed = [name for name in sorted(old.keys() | new.keys()) if old.get(name) != new.get(name)]
                detail = ': ' + ', '.join(changed) if changed else ''
                raise ValueError(f'mOS theme lock is out of date{detail}')
        else:
            LOCK.write_text(json.dumps(projected, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    except (ValueError, OSError) as error:
        parser.exit(1, f'{error}\n')


if __name__ == '__main__':
    main()
