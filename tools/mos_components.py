"""Compile the reviewed mOS profiles into Riosoma component custom properties."""

from collections import defaultdict
from functools import cache
import gzip
import json
from math import hypot, trunc
from pathlib import Path
import re

from font_policy import GENERICS, SYSTEM_FALLBACKS

DATA = Path(__file__).with_name('mos-components')
STYLES = frozenset("""
art-deco art-nouveau bauhaus bitpixel boho brutalist brutalist-neo bubble chillhop destiny
diagram document fashion filigree funos gamer glitch graffiti groovy holographic industrial
japandi jmds kawaii london magazine maximalist midcentury mos museo nature neumorph
optical-illusion palette panic-play persona pop-art psone retro-90s retro-game-manual
retro-neon-future sketch steampunk synthwave system-7 victorian y2k
""".split())

# Profile families and top-level parts mapped to the public CSS names.
PARTS = {
    'buttons': {'primary': 'button-primary', 'secondary': 'button-secondary',
                'quiet': 'button-quiet', 'iconOnly': 'button-icon',
                'disabled': 'button-disabled', 'loading': 'button-loading'},
    'textInputsAndSelects': {'input': 'field', 'select': 'field-select', 'textarea': 'field-area',
                             'invalid': 'field-invalid', 'label': 'field-label'},
    'checkboxRadioSwitch': {'checkbox': 'check', 'radio': 'radio', 'switch': 'switch',
                            'label': 'check-label', 'pill': 'choice'},
    'cardsAndPanels': {'card': 'card', 'panel': 'card-panel', 'header': 'card-heading'},
    'navigationAndTopBar': {'topBar': 'rail', 'sidebar': 'rail-side', 'item': 'rail-item',
                           'selectedItem': 'rail-item-selected', 'hoverItem': 'rail-item-hover',
                           'innerToolbar': 'rail-toolbar'},
    'menusPopoversDialogsDrawers': {'menu': 'overlay-menu', 'popover': 'overlay-popover',
                                    'dialog': 'overlay-dialog', 'drawer': 'overlay-drawer',
                                    'titleRail': 'overlay-rail', 'modalScrim': 'overlay-scrim-fill'},
    'tabsAndSegmentedControls': {'tabs': 'tab', 'segmented': 'segment'},
    'dataGrid': {'frame': 'grid-frame', 'header': 'grid-header', 'rows': 'grid-row',
                 'gridlines': 'grid-line', 'rowNumberGutter': 'grid-gutter', 'frozenColumnEdge': 'grid-seam'},
    'toastsAndStatus': {'toast': 'status-toast', 'ok': 'status-ok', 'warn': 'status-warn',
                       'bad': 'status-bad', 'info': 'status-info'},
    'typography': {name: 'type-' + name for name in ('display', 'title', 'eyebrow', 'body', 'figure', 'mono')},
    'iconsAndIdentityTiles': {'databaseTile': 'identity-tile', 'actionGlyph': 'identity-action'},
    'motion': {name: 'motion-' + part for name, part in (
        ('hover', 'hover'), ('press', 'press'), ('menuPopoverEnter', 'popover-enter'),
        ('menuPopoverExit', 'popover-exit'), ('dialogDrawerEnter', 'dialog-enter'),
        ('dialogDrawerExit', 'dialog-exit'), ('toastEnter', 'toast-enter'), ('toastExit', 'toast-exit'),
    )},
}
PUBLIC_PARTS = {'quote': 'public-quote', 'printRule': 'public-print-rule', 'secondaryAction': 'public-secondary'}

# Use fixed CSS fields.  The source also includes prose, placement guidance and source assets.
PROPERTIES = frozenset("""
fill offFill onFill alternateFill hoverFill selectedFill ink selectedInk glyphInk onFillInk
shadow border radius edge outline offset block blockStart blockEnd inlineStart inlineEnd
separator blockEndRule inlineEndRule paint row column image imageSize imagePosition imageRepeat
inactiveImage decorativeClip borderImage borderImageSlice opacity labelOpacity
glyphSize size trackSize width height frame family case tracking weight style numerals variation
lineHeight duration easing stripe
""".split())
GROUPS = frozenset("""
border separator restFrame focusedCell on off mark layers before after offTrack
onTrack offThumb onThumb type label titlePlate ornament legibleTitleBed
rail inactive selected indicator item itemHover itemFocus focus semanticMarker badge hover press
""".split())
RENAMES = {'border': 'edge', 'image': 'motif', 'decorativeClip': 'clip', 'family': 'font'}
CHART_SERIES = tuple(f'--ds-series-{index}' for index in range(1, 4))
HOVER_PAINT = {'fill', 'ink', 'shadow', 'border', 'image', 'blockStart', 'blockEnd', 'inlineStart', 'inlineEnd'}
ROLE = r'--(?:ds|rio)-[a-z0-9-]+'
VAR = re.compile(r'var\(\s*(' + ROLE + r')\s*\)')
FUNCTIONS = frozenset("""
linear-gradient repeating-linear-gradient radial-gradient repeating-radial-gradient
conic-gradient repeating-conic-gradient color-mix calc min max clamp
polygon inset circle ellipse cubic-bezier steps translate translatex translatey scale rotate skewx skewy

""".split())
# Use the corrected app surfaces for ordinary text/state beds.  Palette identity and
# structural colors still come from the style.  Status tints use the corresponding app tone.
SURFACES = {
    '--ds-panel': '--rio-surface', '--ds-overlay-solid': '--rio-surface',
    '--ds-chrome': '--ds-menubar', '--ds-raised': '--rio-surface-raised',
    '--ds-hover': '--rio-hover', '--ds-pressed': '--rio-pressed', '--ds-selection': '--rio-selected',
    '--ds-accent': '--rio-accent', '--ds-bad-ink': '--rio-aa-danger-text',
}
STATUS_TINTS = {f'var(--ds-{source}-tint)': f'color-mix(in srgb, var(--rio-{status}) 14%, var(--rio-surface))'
                for source, status in (('ok', 'success'), ('warn', 'warning'), ('bad', 'danger'), ('info', 'info'))}
# Casts and artwork colors can cross the palette's reading contrast as the scheme changes.
# Use the palette's interaction beds for toolbar actions that reference those roles.
ACTION_FILLS = {
    'var(--ds-focus-ring)': 'var(--ds-accent-fill)',
    'var(--ds-material-424954)': 'var(--ds-hover)',
    'var(--ds-material-4e555f)': 'var(--ds-pressed)',
    'var(--ds-material-282726-a908)': 'var(--ds-hover)',
    'var(--ds-material-363634-a914)': 'var(--ds-accent-fill)',
    'var(--ds-material-cfd8ed)': 'var(--ds-hover)',
    'var(--ds-material-e9ede4)': 'var(--ds-hover)',
    'var(--ds-material-dee2d9)': 'var(--ds-pressed)',
}
NUMBER = r'[+-]?(?:\d+(?:\.\d+)?|\.\d+)'
LENGTH = re.compile(rf'({NUMBER})px')
FONT = re.compile(r"""(?:"[^"\\;{}]+"|'[^'\\;{}]+'|[\w -]+)(?:\s*,\s*(?:"[^"\\;{}]+"|'[^'\\;{}]+'|[\w -]+))*""")
ORNAMENTAL = re.compile(
    r'pixel|silkscreen|vt323|stencil|sketch|sacramento|shantell|bodoni moda|'
    r'press start|tiny5|bungee|dancing script|cinzel decorative', re.I)
CSS_WORDS = frozenset('''
at auto block block-start bottom center contain currentcolor dashed deg dotted double ease em end
engraved in inline-start inset italic left linear ms no-repeat none normal oklab outlined
pt px rem repeat repeat-x repeat-y right solid srgb tabular-nums to top transparent underline uppercase lowercase
capitalize wght wdth
'''.split())
PLAIN = re.compile(r"""[\w\s.,%+*/()'"-]+""")
SLUG = re.compile(r'[a-z0-9]+(?:-[a-z0-9]+)*')


def kebab(name):
    return re.sub(r'([a-z])([A-Z])', r'\1-\2', name).lower()


@cache
def load_profiles(path=DATA / 'profiles.json'):
    records = json.loads(path.read_text(encoding='utf-8'))
    profiles = {entry['id']: entry for entry in records}
    if set(profiles) != STYLES or len(records) != len(profiles):
        raise ValueError('Component profiles must cover each of the 47 rollout styles exactly once')
    for style, profile in profiles.items():
        for family, parts in PARTS.items():
            values = profile.get(family)
            if not isinstance(values, dict) or set(parts) - values.keys() or any(not values[p] for p in parts):
                raise ValueError(f'{style}: incomplete {family} component profile')
        for palette, overrides in profile.get('paletteOverrides', {}).items():
            if not SLUG.fullmatch(palette) or not isinstance(overrides, dict):
                raise ValueError(f'{style}: invalid component palette override {palette}')
            if overrides.keys() - (PARTS.keys() | {'localMaterialRoles', 'publicSurfaces'}):
                raise ValueError(f'{style}/{palette}: unknown overridden component family')
    return profiles


def merge(base, override):
    """Apply a palette delta.  Null removes a key and arrays replace wholesale."""
    result = dict(base)
    for key, value in override.items():
        if value is None:
            result.pop(key, None)
        elif isinstance(value, dict):
            result[key] = merge(result.get(key, {}) if isinstance(result.get(key), dict) else {}, value)
        else:
            result[key] = value
    return result


def validate_value(value, roles, *, font=False):
    """Accept the component expression vocabulary and check each role at its scheme boundary."""
    if font:
        if not FONT.fullmatch(value):
            raise ValueError(f'invalid component font stack: {value}')
        return
    missing = set(VAR.findall(value)) - roles
    if missing:
        raise ValueError(f'undefined roles: {", ".join(sorted(missing))}')
    expression = VAR.sub('0', value)
    if (not PLAIN.fullmatch(expression) or '/*' in expression or '*/' in expression
            or '--' in expression or re.search(r'\b(?:url|var|env|attr)\b', expression, re.I)):
        raise ValueError(f'unsupported component value: {value}')
    words = set(re.findall(r'[a-z][a-z-]*', expression.lower()))
    if words - (CSS_WORDS | FUNCTIONS):
        raise ValueError(f'unsupported component expression: {value}')
    nesting = 0
    for char in expression:
        nesting += (char == '(') - (char == ')')
        if nesting < 0:
            break
    if nesting:
        raise ValueError(f'unbalanced component value: {value}')


def press_translation(value):
    """Retain a single translation and limit its total travel to two CSS pixels."""
    match = re.fullmatch(rf'translate([XY]?)\(({NUMBER})px(?:,\s*({NUMBER})px)?\)'
                         rf'(?:\s+scale\(({NUMBER})\))?', value)
    if not match:
        return 'none'
    axis, first, second, _ = match.groups()
    x, y = (0, float(first)) if axis == 'Y' else (float(first), float(second or 0))
    scale = max(1, hypot(x, y) / 2)
    # Truncate each axis so formatting cannot push a diagonal past the limit.
    x, y = (trunc(axis / scale * 1000) / 1000 for axis in (x, y))
    return f'translate({x:g}px, {y:g}px)' if x or y else 'none'


def button_press_easing(value):
    """Keep the translation within its endpoints for the whole transition."""
    curve = re.fullmatch(rf'cubic-bezier\(({NUMBER}),\s*({NUMBER}),\s*({NUMBER}),\s*({NUMBER})\)', value)
    if not curve:
        return value
    x1, y1, x2, y2 = map(float, curve.groups())
    return f'cubic-bezier({x1:g}, {max(0, min(1, y1)):g}, {x2:g}, {max(0, min(1, y2)):g})'


def foreground(ink, fill):
    """Use the corresponding contrast-corrected working pair."""
    if ink.startswith('var(--rio-aa-'):
        return ink
    if fill in ('var(--ds-text-primary)', 'var(--rio-ink)'):
        return 'var(--rio-aa-c-inverse)'
    if fill in ('var(--ds-accent-fill)', 'var(--rio-accent)'):
        return 'var(--rio-aa-on-accent)'
    if ink in ('var(--ds-text-secondary)', 'var(--ds-text-muted)'):
        return 'var(--rio-aa-text-muted)'
    for source, status in (('ok', 'success'), ('warn', 'warning'), ('bad', 'danger'), ('info', 'info')):
        if fill == f'var(--ds-{source}-fill)':
            return f'var(--rio-aa-on-{status})'
        if ink == f'var(--ds-{source}-ink)':
            return f'var(--rio-aa-{status}-text)'
    if ink == 'var(--ds-accent-ink)':
        return 'var(--rio-aa-accent-text)'
    return 'var(--rio-aa-text)'


def outline_or_edge(value, *, focus=False):
    if focus:
        return re.sub(r'var\(--(?:ds-focus-ring|rio-focus)\)', 'var(--rio-aa-focus)', value)
    value = re.sub(r'var\(--(?:ds-focus-ring|rio-focus)\)', 'var(--rio-aa-focus)', value)
    return re.sub(r'var\(--(?:ds-(?:border|divider)|rio-border)\)', 'var(--rio-aa-border)', value)


def hover_edge(value):
    match = re.fullmatch(rf'{NUMBER}px\s+(?:solid|double|dashed|dotted)\s+(.+)', value)
    return match[1] if match else 'transparent'


def walk(part, values, roles, tokens, *, reading=False, hover=False):
    """Project property paths into tokens.  Interactive states only carry paint."""
    state = ''
    if part.endswith(('-hover', '-press')) and not part.startswith('motion-'):
        state = part.rsplit('-', 1)[-1]
    for key, raw in values.items():
        if (state or hover) and key not in HOVER_PAINT and not (state == 'press' and key == 'transform'):
            continue
        project_focus = key == 'focus' and part in ('check', 'radio', 'switch', 'segment', 'tab')
        if key == 'focus' and not project_focus:
            continue
        if key not in PROPERTIES and key not in GROUPS and key != 'transform' and not project_focus:
            continue
        name = RENAMES.get(key, kebab(key))
        if part == 'check-on' and key == 'imageSize':
            name = 'motif-size'
        if isinstance(raw, dict):
            if key in GROUPS or project_focus:
                walk(f'{part}-{name}', raw, roles, tokens, reading=reading, hover=(state == 'hover' or hover))
                continue
            raise ValueError(f'invalid object for {part}-{name}')
        if key in GROUPS and key not in PROPERTIES:
            continue
        if not isinstance(raw, (str, int, float)) or isinstance(raw, bool):
            raise ValueError(f'invalid value for {part}-{name}')
        value = str(raw)
        if part == 'identity-action' and key == 'style':
            continue
        if key == 'labelOpacity':
            continue
        if (key == 'style' and value == 'normal') or (key == 'tracking' and value in ('0em', 'normal')):
            continue
        if key in ('imagePosition', 'imageRepeat', 'imageSize') and part.startswith(
            ('button-', 'field', 'tab-', 'segment-', 'switch-', 'overlay-')
        ):
            # Action motifs fit the inert edge and use shared paint-layer geometry.
            continue
        if key in ('lineHeight', 'case', 'tracking', 'style', 'weight') and part.startswith((
            'field-type', 'field-select-type', 'field-area-type'
        )):
            if key != 'weight':
                continue
        if key == 'edge' and part == 'status-toast-semantic-marker':
            # A logical placement keyword, not a border shorthand.
            name = 'placement'
        if key in ('size', 'trackSize') and ' × ' in value:
            inline, block_size = value.split(' × ')
            validate_value(inline, roles)
            validate_value(block_size, roles)
            tokens[f'{part}-{name}-inline'] = inline
            tokens[f'{part}-{name}-block'] = block_size
            continue
        if key == 'transform':
            if state == 'press':
                value = press_translation(value)
            elif part == 'check-on' and re.fullmatch(r'rotate\(-?[0-4](?:\.\d+)?deg\)', value):
                pass
            elif not any(group in part for group in ('-before', '-after', 'motion-')):
                continue
        validate_value(value, roles, font=key == 'family')
        if key == 'family' and (reading or part == 'type-mono') and ORNAMENTAL.search(value):
            value = values.get('denseReadingFamily', 'system-ui, sans-serif' if reading else 'ui-monospace, monospace')
            validate_value(value, roles, font=True)
            if ORNAMENTAL.search(value):
                value = 'system-ui, sans-serif' if reading else 'ui-monospace, monospace'
        if key == 'size' and (reading or 'family' in values):
            length = LENGTH.fullmatch(value)
            minimum = LENGTH.fullmatch(values.get('minimumSize', '0px'))
            if not length or not minimum:
                raise ValueError(f'{part}: typography size must be in pixels')
            value = f'{max(float(length[1]), float(minimum[1]), 16 if reading else 12):g}px'
        if key == 'case' and reading:
            value = 'none'
        if key in ('ink', 'selectedInk', 'glyphInk', 'onFillInk'):
            fill = values.get('selectedFill' if key == 'selectedInk' else 'fill')
            value = foreground(value, fill)
        if key == 'outline':
            value = outline_or_edge(value, focus=not part.endswith('-rest-frame'))
        if key in ('border', 'edge', 'block', 'blockStart', 'blockEnd', 'inlineStart', 'inlineEnd'):
            value = outline_or_edge(value)
            if state or hover:
                value = hover_edge(value)
                name += '-color'
        target = f'{part[:-(len(state) + 1)]}-{name}-{state}' if state else f'{part}-{name}'
        tokens[target] = value


INHERITS = {
    'field-select': 'field', 'field-area': 'field', 'card-panel': 'card',
    'overlay-drawer': 'overlay-dialog', 'overlay-menu': 'overlay-popover',
}
FALLBACK_PAINT = ('fill', 'ink', 'shadow', 'radius', 'edge', 'motif', 'type-font', 'type-size', 'type-weight')
OVERLAY_SHADOWS = {f'overlay-{part}-shadow' for part in ('menu', 'popover', 'dialog', 'drawer')}
OVERLAY_SHADOWS.add('status-toast-shadow')


def normalize_surface(value):
    value = STATUS_TINTS.get(value, value)
    return VAR.sub(lambda match: f'var({SURFACES.get(match[1], match[1])})', value)


@cache
def app_paint():
    return json.loads((DATA / 'paint.json').read_text(encoding='utf-8'))


def profile_roles(style, palette):
    profile = load_profiles()[style]
    values = merge(profile, profile.get('paletteOverrides', {}).get(palette, {}))
    roles = set(VAR.findall(json.dumps([values, app_paint().get(style, {})])))
    if uses_chart_series(values, palette):
        roles.update(CHART_SERIES)
    return roles


def uses_chart_series(profile, palette):
    palettes = profile['dataGrid'].get('chartSeriesPalettes')
    return palettes is None or palette in palettes


CHOICE_EDGES = ('check-off', 'radio', 'switch-off-track', 'segment-rail', 'segment-indicator')
CHOICE_DEFAULTS = {
    **{f'{part}-focus-outline': '2px solid var(--rio-aa-focus)'
       for part in ('check', 'radio', 'switch', 'segment')},
    **{f'{part}-focus-offset': '2px' for part in ('check', 'radio', 'switch', 'segment')},
    **{f'{part}-edge': '1px solid var(--rio-aa-border)' for part in CHOICE_EDGES},
    'check-size-inline': '16px', 'check-size-block': '16px',
    'check-mark-size': '12px', 'check-mark-ink': 'var(--rio-aa-on-accent)',
    'check-off-fill': 'var(--rio-surface)', 'check-on-fill': 'var(--ds-accent-fill)',
    'check-label-weight': '400',
    'radio-size-inline': '16px', 'radio-size-block': '16px', 'radio-radius': '50%',
    'radio-mark-size': '8px', 'radio-mark-fill': 'var(--rio-aa-accent-text)',
    'radio-off-fill': 'var(--ds-panel-solid)', 'radio-on-fill': 'var(--ds-panel-solid)',
    'switch-track-edge-width': '1px', 'switch-off-thumb-radius': '50%',
    'switch-on-thumb-fill': 'var(--rio-aa-on-accent)',
    'switch-on-track-fill': 'var(--ds-accent-fill)',
    'segment-rail-offset': '2px', 'segment-label-size': '16px',
    'segment-inactive-fill': 'transparent', 'segment-fill-hover': 'transparent',
    'choice-mark-radius': '50%', 'choice-offset': '12px', 'choice-height': '26px',
    'choice-edge': '1px solid var(--rio-aa-border)', 'choice-type-weight': '500',
}


def project_choices(profile, tokens):
    """Use fixed boundaries and keep decorative paint out of the label and focus layers."""
    for part in CHOICE_EDGES:
        key = f'{part}-edge'
        width = max(1, float(tokens.get(key, '0px').split('px', 1)[0]))
        tokens[key] = f'{width:g}px solid var(--rio-aa-border)'
        if part == 'switch-off-track':
            tokens['switch-track-edge-width'] = f'{width:g}px'
    for part in ('check', 'radio', 'switch', 'segment'):
        key = f'{part}-focus-outline'
        if key in tokens:
            width, style, _ = tokens[key].split(maxsplit=2)
            tokens[key] = f'{max(2, float(width[:-2])):g}px {style} var(--rio-aa-focus)'

    check = profile['checkboxRadioSwitch']['checkbox']['mark']
    glyph = check.get('glyph', '')
    fill = tokens['check-on-fill']
    if fill == 'var(--ds-text-primary)':
        tokens['check-on-fill'] = 'var(--rio-aa-text)'
        tokens['check-mark-ink'] = 'var(--rio-aa-c-inverse)'
    elif fill == 'var(--ds-accent-fill)':
        tokens['check-mark-ink'] = 'var(--rio-aa-on-accent)'
    elif fill in ('var(--ds-panel-solid)', 'transparent'):
        tokens['check-mark-ink'] = 'var(--rio-aa-accent-text)'
    else:
        tokens['check-mark-ink'] = 'var(--rio-aa-on-accent)'
    if check.get('ink', '').startswith('var(--rio-'):
        tokens['check-mark-ink'] = check['ink']
    if glyph.startswith('X '):
        tokens['check-mark-custom'] = 'block'
        tokens['check-mark-tick'] = 'none'
        tokens['check-mark-motif'] = (
            'linear-gradient(45deg, transparent 44%, currentcolor 44% 56%, transparent 56%), '
            'linear-gradient(-45deg, transparent 44%, currentcolor 44% 56%, transparent 56%)'
        )
    elif glyph == '8px × 8px filled square':
        tokens['check-mark-custom'] = 'block'
        tokens['check-mark-tick'] = 'none'
    elif glyph == '4 × 4 checkerboard':
        tokens['check-mark-tick'] = 'none'
        tokens['check-on-motif-offset'] = '2px'
        tokens.pop('check-mark-motif', None)

    tokens['radio-mark-fill'] = 'var(--rio-aa-accent-text)'
    if tokens.get('switch-on-thumb-fill') == 'var(--ds-on-accent)':
        tokens['switch-on-thumb-fill'] = 'var(--rio-aa-on-accent)'
    selected = profile['tabsAndSegmentedControls']['segmented']
    tokens['segment-label-size'] = '16px'
    fill = selected['selected']['fill']
    if fill == 'transparent':
        fill = tokens.get('segment-indicator-fill', 'var(--ds-panel-solid)')
    ink = selected['selected']['ink']
    tokens['segment-selected-ink'] = ink if ink == 'var(--rio-bg)' else foreground(ink, fill)
    tokens['segment-indicator-fill'] = 'var(--rio-aa-text)' if fill == 'var(--ds-text-primary)' else fill

    # The indicator paints underneath the segments.  Off-state geometry owns the dimensions
    # of each choice, and the thumb's logical inset owns travel in both directions.
    for key in tuple(tokens):
        if key.startswith(('check-mark-layers-', 'segment-selected-', 'switch-on-thumb-size-')) and key != 'segment-selected-ink':
            del tokens[key]
    for key in (
        'check-on-edge', 'check-on-radius', 'check-on-image-position', 'check-mark-image-position',
        'switch-on-track-edge', 'switch-on-track-radius', 'switch-on-thumb-radius', 'switch-on-thumb-clip',
        'segment-indicator-height', 'segment-indicator-ink', 'segment-rail-clip',
        'switch-off-track-clip', 'switch-on-track-clip', 'segment-inactive-motif',
        'segment-ink-hover', 'segment-shadow-hover', 'segment-edge-color-hover', 'check-mark-width',
    ):
        tokens.pop(key, None)
    for part, props in {
        'check': ('shadow',),
        'switch': ('track-shadow', 'thumb-edge', 'thumb-shadow', 'thumb-motif'),
    }.items():
        for prop in props:
            on, off = f'{part}-on-{prop}', f'{part}-off-{prop}'
            if tokens.get(on) == tokens.get(off):
                tokens.pop(on, None)
            elif prop == 'thumb-motif' and on not in tokens:
                tokens[on] = 'none'
            elif prop.endswith('shadow') and tokens.get(on) == 'none':
                tokens[on] = '0 0 transparent'


def overlay_paint(tokens, profile):
    for part in ('menu', 'popover', 'dialog', 'drawer'):
        key = f'overlay-{part}-fill'
        if tokens.get(key) in ('var(--ds-museo-raised)', 'var(--ds-pal-raised)'):
            tokens[key] = 'var(--rio-surface-raised)'
        elif key in tokens:
            tokens[key] = 'var(--rio-surface)'

    # Keep rail patterns on the edge and give both the title and the close button checked stock.
    for key in ('overlay-rail-fill', 'overlay-rail-title-plate-fill'):
        if key in tokens:
            tokens[key] = ('var(--rio-surface)' if tokens[key] == 'var(--ds-panel-solid)'
                           else 'var(--rio-skin-chrome)')
    if tokens.get('overlay-rail-title-plate-fill') == tokens.get('overlay-rail-fill'):
        tokens.pop('overlay-rail-title-plate-fill', None)
    if profile['menusPopoversDialogsDrawers']['titleRail'].get('labelAlignment') == 'center':
        tokens['overlay-rail-title-align'] = 'center'

    item_fill = 'overlay-menu-item-fill-hover'
    item_ink = 'overlay-menu-item-ink-hover'
    if tokens.get(item_fill) == 'var(--ds-text-primary)':
        tokens[item_fill] = 'var(--rio-aa-text)'
        tokens[item_ink] = 'var(--rio-aa-c-inverse)'
    elif item_fill in tokens and tokens[item_fill] != 'var(--ds-accent-fill)':
        tokens[item_fill] = 'var(--rio-surface-sunken)'
        tokens.pop(item_ink, None)
    for key in ('overlay-menu-item-focus-outline', 'tab-focus-outline'):
        if key in tokens:
            tokens[key] = re.sub(VAR, 'var(--rio-aa-focus)', tokens[key])
            if tokens[key] == '2px solid var(--rio-aa-focus)':
                del tokens[key]
    if 'overlay-menu-separator' in tokens:
        tokens['overlay-menu-separator'] = outline_or_edge(tokens['overlay-menu-separator'])
    if tokens.get('tab-indicator-fill') == 'var(--ds-accent-fill)':
        tokens['tab-indicator-fill'] = 'var(--rio-aa-accent-text)'

    # Inverted notifications use the inverse working pair.  Keep every other text bed opaque.
    toast = 'status-toast'
    if tokens.get(f'{toast}-fill') == 'var(--ds-text-primary)':
        tokens[f'{toast}-fill'] = 'var(--rio-aa-text)'
    elif tokens.get(f'{toast}-fill') in ('var(--ds-panel-solid)', 'var(--ds-overlay-solid)'):
        tokens[f'{toast}-fill'] = 'var(--rio-surface)'
    elif f'{toast}-fill' in tokens:
        tokens[f'{toast}-fill'] = 'var(--rio-surface-raised)'
    if tokens.pop(f'{toast}-semantic-marker-placement', None) == 'block-start':
        tokens[f'{toast}-marker-block'] = tokens.get(f'{toast}-semantic-marker-width', '3px')
        tokens[f'{toast}-marker-inline'] = '0px'
    if f'{toast}-ornament-before-motif' not in tokens:
        tokens.pop(f'{toast}-ornament-before-width', None)

    # The components own clipping, focus inset, and the layout of edge ornaments.
    # Omit profile values unused by these components, including their palette roles.
    for key in tuple(tokens):
        if key.startswith(('overlay-', 'tab-', 'status-toast-')) and (
            key.endswith(('-clip', '-focus-offset', '-inactive-image'))
            or key.startswith(('overlay-rail-ornament-', 'overlay-rail-title-plate-'))
            and not key.endswith('-motif') and '-type-' not in key and not key.endswith('-fill')
            or key in ('overlay-rail-ink', 'overlay-rail-title-plate-ink', 'status-toast-edge-inline-start',
                       'tab-indicator-ink')
        ):
            del tokens[key]


def project(profile, roles):
    """Return one palette's normalized declarations without CSS selectors."""
    materials = profile.get('localMaterialRoles', {})
    roles = set(roles) | materials.keys()
    paint = app_paint().get(profile['id'], {})
    tokens = {}
    for family, parts in PARTS.items():
        values_for_family = profile.get(family)
        if not isinstance(values_for_family, dict) or not values_for_family:
            raise ValueError(f'{profile["id"]}: incomplete {family} component profile')
        for key, part in parts.items():
            values = values_for_family.get(key)
            if values is None:
                continue
            if isinstance(values, str):
                validate_value(values, roles)
                tokens[part] = values
                continue
            if family == 'buttons' and 'label' in values:
                if key == 'primary':
                    walk('button-label', values['label'], roles, tokens)
                values = {prop: value for prop, value in values.items() if prop != 'label'}
            if family == 'buttons' and 'press' in values and key == 'primary':
                tokens['button-press-transform'] = press_translation(values['press'].get('transform', 'none'))
            if part == 'button-quiet' and 'textDecoration' in values:
                tokens['button-quiet-decoration'] = values['textDecoration']
                if 'textDecorationThickness' in values:
                    tokens['button-quiet-decoration-thickness'] = values['textDecorationThickness']
            walk(part, values, roles, tokens, reading=part == 'type-body' or
                 (family == 'textInputsAndSelects' and key in ('input', 'select', 'textarea')))

    press_easing = tokens.get('motion-press-easing')
    if press_easing and (bounded := button_press_easing(press_easing)) != press_easing:
        tokens['button-press-easing'] = bounded

    for part, focus in (('button', profile['buttons']['primary'].get('focus', {})),
                        ('field', profile['textInputsAndSelects']['input'].get('focus', {}))):
        outline = focus.get('outline', '').split()
        if len(outline) == 3 and outline[:2] not in (['1px', 'solid'], ['2px', 'solid']):
            tokens[f'{part}-focus-outline'] = f'{outline[0]} {outline[1]} var(--rio-aa-focus)'
        if focus.get('offset', '2px') != '2px':
            tokens[f'{part}-focus-offset'] = focus['offset']

    # A structural edge needs the checked boundary color.  The original
    # bevels, material colors and gradients still supply decorative paint.
    def control_edge(edge):
        color = '--rio-aa-text' if hover_edge(edge) == 'var(--ds-text-primary)' else '--rio-aa-border'
        return re.sub(r'^((?:[\d.]+)px (?:solid|dashed|dotted|double)) .+$',
                      rf'\1 var({color})', edge)

    # These profiles use a common frame with an optional different block-end
    # edge.  An underline leaves the other three sides at zero width.
    for part in ('field', 'field-select', 'field-area'):
        block_end = tokens.get(f'{part}-edge-block-end')
        if block_end:
            tokens[f'{part}-block-end'] = control_edge(block_end)
            tokens[f'{part}-edge'] = tokens[f'{part}-edge-block-start']
            for side in ('block-start', 'block-end', 'inline-start', 'inline-end'):
                del tokens[f'{part}-edge-{side}']
        elif tokens.get(f'{part}-edge') == '0px none':
            # A recessed well still needs a visible boundary.
            tokens[f'{part}-edge'] = '1px solid var(--rio-aa-border)'
        if f'{part}-edge' in tokens:
            tokens[f'{part}-edge'] = control_edge(tokens[f'{part}-edge'])
        tokens.pop(f'{part}-edge-color-hover', None)

    # On phones a text field's frame holds a fingertip-sized button between its top and bottom
    # borders, so the frame grows by however much those borders take beyond the usual 2px.
    start = tokens.get('field-edge', '1px solid')
    widths = [LENGTH.match(edge) for edge in (start, tokens.get('field-block-end', start))]
    block_edges = sum(float(width[1]) if width else 1 for width in widths)
    if block_edges != 2:
        tokens['field-block-edges'] = f'{block_edges:g}px'

    # The picker uses a real glyph at logical inline-end.  The reference's
    # native select paints the same triangle as paired background gradients.
    tokens.pop('field-select-motif', None)
    if 'field-motif' in tokens:
        tokens['field-motif-content'] = '""'
        tokens['field-motif'] = tokens['field-motif'].replace('var(--ds-accent-ink)', 'var(--rio-aa-accent-text)')
    if 'image' in profile['textInputsAndSelects']['select']:
        tokens['field-select-marker'] = 'block'
        tokens['field-select-chevron'] = 'none'

    for unused in ('button-disabled-opacity', 'button-disabled-ink', 'button-disabled-edge',
                   'button-loading-opacity', 'field-invalid-edge'):
        tokens.pop(unused, None)

    project_choices(profile, tokens)

    # Media styles can override the shared quote and print rules without changing app cards.
    for key, values in profile.get('publicSurfaces', {}).items():
        if key not in PUBLIC_PARTS:
            raise ValueError(f'{profile["id"]}: unknown public surface part {key}')
        walk(PUBLIC_PARTS[key], values, roles, tokens)

    rail = profile['navigationAndTopBar'].get('topBar', {})
    motif = rail.get('edgeMotif', {})
    if 'segments' in motif:
        segments = motif['segments']
        stops = [f'{color} {100 * i / len(segments):.4g}% {100 * (i + 1) / len(segments):.4g}%'
                 for i, color in enumerate(segments)]
        tokens['rail-motif'] = f'linear-gradient(90deg, {", ".join(stops)})'
        tokens['rail-motif-size'] = f'100% {motif["height"]}'
        tokens['rail-motif-position'] = 'center bottom'
    if 'image' in motif:
        tokens['rail-motif'] = motif['image']
        tokens['rail-motif-size'] = '100% 15px'
        tokens['rail-motif-position'] = 'center'
    if 'titleBacking' in motif:
        tokens['rail-title-fill'] = motif['titleBacking']
        tokens['rail-title-ink'] = foreground(motif['titleInk'], motif['titleBacking'])
        tokens['rail-title-align'] = 'center'
        tokens['rail-title-flex'] = '1'

    overlay_paint(tokens, profile)
    for key in paint.get('omit', ()):
        tokens.pop(key, None)
    tokens.update(paint.get('tokens', {}))

    # Pair the opaque action fill with checked ink.  Any motif stays on the paint edge.
    for part in ('primary', 'secondary', 'quiet', 'icon'):
        button = f'button-{part}'
        fill = tokens.get(f'{button}-fill', 'var(--ds-panel-solid)')
        edge = tokens.get(f'{button}-edge')
        block_end = tokens.pop(f'{button}-edge-block-end', None)
        if block_end:
            block_start = tokens.pop(f'{button}-edge-block-start')
            tokens.pop(f'{button}-edge-inline-start')
            tokens.pop(f'{button}-edge-inline-end')
            tokens[f'{button}-edge'] = '0px solid currentColor'
            tokens[f'{button}-block-start'] = block_start if block_start != '0px none' else '0px solid transparent'
            tokens[f'{button}-block-end'] = block_end
            tokens[f'{button}-edge-color'] = hover_edge(block_end)
        elif part in ('primary', 'secondary'):
            tokens[f'{button}-edge'] = control_edge(edge) if edge and edge != '0px none' else '1px solid var(--rio-aa-border)'
            color = hover_edge(tokens[f'{button}-edge'])
            if color != 'var(--rio-aa-border)':
                tokens[f'{button}-edge-color'] = color
            for state in ('-hover', '-press'):
                if tokens.get(f'{button}-edge-color{state}') != 'var(--rio-aa-focus)':
                    tokens.pop(f'{button}-edge-color{state}', None)
        elif edge:
            tokens[f'{button}-edge-color'] = hover_edge(edge)
        if part == 'icon' and 'titleBacking' in motif and fill == 'var(--ds-hover)':
            fill = tokens[f'{button}-fill'] = rail['fill']
        for state in ('', '-hover', '-press'):
            state_fill = tokens.get(f'{button}-fill{state}', fill)
            if state_fill in ACTION_FILLS:
                state_fill = ACTION_FILLS[state_fill]
                tokens[f'{button}-fill{state}'] = state_fill
            if state_fill in ('var(--ds-accent-hover)', 'var(--ds-accent-pressed)', 'var(--ds-accent-ink)'):
                state_fill = 'var(--ds-accent-fill)'
            if state_fill in ('var(--ds-text-primary)', 'var(--ds-psn-ink)'):
                tokens[f'{button}-fill{state}'] = 'var(--rio-aa-text)'
                tokens[f'{button}-ink{state}'] = 'var(--rio-aa-c-inverse)'
            elif state_fill in ('var(--ds-identity-fill)', 'var(--ds-ambient-fill)'):
                tokens[f'{button}-ink{state}'] = state_fill.replace('--ds-', '--ds-on-').replace('-fill)', ')')
            else:
                if state_fill == 'var(--ds-accent-fill)':
                    tokens[f'{button}-fill{state}'] = state_fill
                tokens[f'{button}-ink{state}'] = foreground('var(--ds-text-primary)', state_fill)
    if tokens.get('identity-tile-fill') == 'var(--ds-identity-fill)':
        # Derive the glyph against the final palette fill, with a verified fallback pair.
        tokens['identity-tile-ink'] = 'var(--rio-aa-on-accent)'
        tokens['identity-tile-fill'] = 'var(--rio-accent)'
    if tokens.get('identity-tile-fill') == 'var(--ds-text-primary)':
        tokens['identity-tile-fill'] = 'var(--rio-aa-text)'
    # Absent optional ink, effect and logical-edge declarations use component defaults.
    # Omit repeated state paint only where the state falls back to the resting token.
    tokens = {
        key: value if key == 'segment-indicator-fill' and value == 'var(--ds-selection)'
        else normalize_surface(value)
        for key, value in tokens.items()
    }
    # The app's header uses the page text pair.  The projected chrome role already
    # substitutes an opaque panel in palettes whose desktop menubar uses different ink.
    if 'rail-fill' in tokens:
        tokens['rail-fill'] = tokens['rail-fill'].replace('var(--ds-menubar)', 'var(--rio-skin-chrome)')
    if tokens.get('rail-side-fill') == 'var(--ds-menubar)':
        tokens['rail-side-fill'] = 'var(--rio-skin-sidebar)'

    # A single inset stripe is a logical selection edge.  Keep bevels and glow as shadows.
    stripe = re.fullmatch(r'inset (\d+px) 0(?: 0)? (color-mix\(.+\))',
                          tokens.get('rail-item-selected-shadow', ''))
    if stripe and tokens.get('rail-item-selected-edge') == '0px none':
        tokens['rail-item-selected-edge-inline-start'] = f'{stripe[1]} solid var(--rio-aa-focus)'
        del tokens['rail-item-selected-shadow']

    # Keep inverse rails paired with their fills, and use readable text on selection tints.
    if tokens.get('rail-item-selected-fill') in ('var(--ds-museo-inverse)', 'var(--ds-border)'):
        tokens['rail-item-selected-fill'] = 'var(--rio-aa-text)'
        tokens['rail-item-selected-ink'] = 'var(--rio-aa-c-inverse)'
    if tokens.get('rail-item-selected-ink') == 'var(--rio-aa-accent-text)' and (
            tokens.get('rail-item-selected-fill') != 'transparent'):
        tokens['rail-item-selected-ink'] = 'var(--rio-aa-text)'

    # Borderless cards must override the consuming component's fallback edge.
    for part in ('card', 'card-panel'):
        edge = f'{part}-edge'
        if tokens.get(edge) == '0px none':
            tokens[edge] = '0px solid transparent'

    # The frozen boundary separates moving content from stationary content.
    tokens['grid-seam-paint'] = outline_or_edge(tokens['grid-seam-paint']).replace(
        'var(--ds-text-primary)', 'var(--rio-aa-text)')
    for part in ('grid-header', 'grid-gutter'):
        if tokens.get(f'{part}-fill') == 'var(--ds-psn-ink)':
            tokens[f'{part}-ink'] = 'var(--rio-aa-c-inverse)'
    # The grid falls back to the header paint on its gutter and to the base fill on even rows.
    for part, parent in (
        ('grid-gutter-fill', 'grid-header-fill'), ('grid-gutter-ink', 'grid-header-ink'),
        ('grid-row-alternate-fill', 'grid-row-fill'), ('grid-gutter-inline-end-rule', 'grid-line-column'),
        ('grid-line-column', 'grid-line-row'),
    ):
        if part in tokens and tokens[part] == tokens.get(parent):
            del tokens[part]
    for key, default in (
        ('grid-row-focused-cell-outline', '2px solid var(--rio-aa-focus)'),
        ('grid-row-focused-cell-offset', '-2px'),
        ('grid-gutter-type-numerals', 'tabular-nums'),
    ):
        if tokens.get(key) == default:
            del tokens[key]
    if 'grid-header-block-end-rule' in tokens:
        tokens.pop('grid-header-edge-block-end', None)
    for part, parent in INHERITS.items():
        for prop in FALLBACK_PAINT:
            key = f'{part}-{prop}'
            if key in tokens and tokens[key] == tokens.get(f'{parent}-{prop}'):
                del tokens[key]
    result = {}
    for key, value in tokens.items():
        if value == CHOICE_DEFAULTS.get(key):
            continue
        if key.endswith('-ink') and key != 'check-mark-ink' and value == 'var(--rio-aa-text)':
            continue
        if (value == '0px none' and not key.startswith('field-')) or (
                value == 'none' and key.endswith(('-shadow', '-motif', '-case', '-transform-press'))
                and not key.startswith(('button-', 'field-'))
                and key != 'switch-on-thumb-motif' and key not in OVERLAY_SHADOWS
        ):
            continue
        if key.endswith('-transform-press') and value == tokens.get('button-press-transform'):
            continue
        # The app renders the actual field edges, toast markers and identity tile instead of
        # consuming the profile's descriptive field frames, status badges or desktop glyph.
        if key in ('field-frame', 'field-select-frame', 'field-area-frame', 'button-icon-glyph-size',
                   'identity-tile-size-inline', 'identity-tile-size-block', 'check-on-ink'):
            continue
        if key.startswith(('status-ok-', 'status-warn-', 'status-bad-', 'status-info-')) and not (
                key.endswith('-stripe') or key == 'status-info-badge-radius'):
            continue
        if key.startswith('identity-action-'):
            continue
        if key.startswith('button-') and key.endswith(('-hover', '-press')):
            rest = key.rsplit('-', 1)[0]
            if value == tokens.get(rest) and not key.endswith('-shadow-press'):
                continue
        validate_value(value, roles | {'--rio-aa-c-inverse'}, font=key.endswith('-font'))
        result[f'--rio-c-{key}'] = value
    if 'var(--rio-aa-c-inverse)' in result.values():
        result['--rio-aa-c-inverse'] = 'var(--rio-bg)'
    for name in sorted(set(VAR.findall(' '.join(result.values()))) & materials.keys()):
        if not re.fullmatch(r'--ds-material-[a-z0-9-]+', name):
            raise ValueError(f'invalid local material role: {name}')
        value = materials[name]
        if not re.fullmatch(rf'rgb\({NUMBER} {NUMBER} {NUMBER}(?: / {NUMBER})?\)', value):
            raise ValueError(f'invalid local material color: {name}')
        result[name] = value
    return result


def scheme_selectors(source):
    """Use identical boundaries for semantic, component, and contrast palette values."""
    selectors = {scheme: [] for scheme in source['schemes']}
    legacy_modes = source.get('legacyModes', {})
    by_target_and_mode = defaultdict(list)
    for scheme, canonical in [(scheme, scheme) for scheme in selectors] + list(source['aliases'].items()):
        modes = {mode: target for mode, target in legacy_modes.get(scheme, {}).items()
                 if target != canonical}
        if any(not SLUG.fullmatch(identifier) for identifier in (scheme, *modes)):
            raise ValueError(f'invalid component scheme or mode: {scheme}, {modes}')
        selector = f'[data-scheme="{scheme}"]'
        # Exclude matching tuples so properties missing from the target delta use the house values.
        exclusions = ','.join(f'[data-mode="{mode}"]' for mode in modes)
        selectors[canonical].append(selector + (f':not(:where({exclusions}))' if exclusions else ''))
        for mode, target in modes.items():
            by_target_and_mode[target, mode].append(selector)
    for (target, mode), group in by_target_and_mode.items():
        selector = group[0] if len(group) == 1 else f':is({",".join(group)})'
        selectors[target].append(selector + f'[data-mode="{mode}"]')
    hosts = [':root', '[data-scheme]']
    for mode, target in legacy_modes.get(source.get('legacyDefaultScheme'), {}).items():
        selector = f'[data-mode="{mode}"]:where(:not([data-scheme]))'
        hosts.append(selector)
        selectors[target].append(selector)
    return hosts, selectors


def reviewed_font_stack(value, families):
    available = set(families) | GENERICS
    faces = [part.strip().strip('"\'') for part in value.split(',')]
    faces = [SYSTEM_FALLBACKS.get(face, face) for face in faces]
    return ', '.join(face if face in GENERICS else json.dumps(face)
                     for face in dict.fromkeys(faces) if face in available) or 'system-ui'


def accent_selection(roles):
    def luminance(role):
        color = re.fullmatch(rf'rgb\(({NUMBER}) ({NUMBER}) ({NUMBER})\)', roles.get(role, ''))
        if not color:
            return None
        channels = (float(channel) / 255 for channel in color.groups())
        linear = (channel / 12.92 if channel <= 0.04045 else ((channel + 0.055) / 1.055) ** 2.4
                  for channel in channels)
        return sum(channel * weight for channel, weight in zip(linear, (0.2126, 0.7152, 0.0722)))

    fill = luminance('--ds-accent-fill')
    ink = luminance('--ds-on-accent')
    if fill is not None and ink is not None and (max(fill, ink) + 0.05) / (min(fill, ink) + 0.05) >= 4.5:
        return {'--rio-c-listbox-selected-fill': 'var(--rio-accent)',
                '--rio-c-listbox-selected-ink': 'var(--rio-aa-on-accent)'}
    return {}


def compact_color(value):
    color = re.fullmatch(rf'rgb\(({NUMBER}) ({NUMBER}) ({NUMBER})\)', value)
    if not color or any(not 0 <= float(channel) <= 255 for channel in color.groups()):
        raise ValueError(f'invalid component series color: {value}')
    hex_color = ''.join(f'{round(float(channel)):02x}' for channel in color.groups())
    return '#' + re.sub(r'^([0-9a-f])\1([0-9a-f])\2([0-9a-f])\3$', r'\1\2\3', hex_color)


def component_css(profile, source, rio_roles, *, compact_order=False):
    """Emit shared tokens and palette deltas, including nested scheme resets."""
    style = source['style']
    variants = source['schemes']
    override_ids = set(profile.get('paletteOverrides', {}))
    palette_ids = {entry['palette'] for entry in variants.values()}
    if profile['defaultPalette'] not in palette_ids or override_ids - palette_ids:
        raise ValueError(f'{style}: profile palettes are missing from the theme projection')

    resolved = {}
    for scheme, entry in variants.items():
        palette = entry['palette']
        available = source['common'] | entry['tokens']
        extra = {k: v for k, v in entry.get('componentRoles', {}).items() if k not in available}
        profile_for_palette = merge(profile, profile.get('paletteOverrides', {}).get(palette, {}))
        try:
            tokens = project(profile_for_palette, available.keys() | rio_roles | extra.keys())
            tokens.update(accent_selection(available))
            # The showcase's series and distribution specimens both use these three swatches.
            if uses_chart_series(profile_for_palette, palette) and all(
                    name in available or name in extra for name in CHART_SERIES):
                tokens['--rio-c-grid-chart-series'] = ' '.join(
                    compact_color(available.get(name) or extra[name]) for name in CHART_SERIES)
            if 'fontFamilies' in source:
                tokens = {key: reviewed_font_stack(value, source['fontFamilies']) if key.endswith('-font') else value
                          for key, value in tokens.items()}
            needed = set(VAR.findall(' '.join(tokens.values()))) & extra.keys()
            selected = {}
            while needed:
                name = needed.pop()
                selected[name] = re.sub(
                    r'\brgb\((\d{1,3}) (\d{1,3}) (\d{1,3})\)',
                    lambda color: '#' + ''.join(f'{int(channel):02x}' for channel in color.groups()),
                    extra[name],
                )
                selected[name] = re.sub(r'#([0-9a-f])\1([0-9a-f])\2([0-9a-f])\3\b',
                                        r'#\1\2\3', selected[name])
                needed.update(set(VAR.findall(extra[name])) & (extra.keys() - selected.keys()))
            resolved[scheme] = selected | tokens
        except ValueError as error:
            raise ValueError(f'{style}/{palette}: {error}') from error
    # Reset all component properties at every scheme boundary.  Only palettes with a
    # different value need a selector, even when a palette uses an explicit reset.
    properties = set().union(*(values.keys() for values in resolved.values()))
    defaults = resolved[source['default']]
    shared = {key: defaults.get(key, 'initial') for key in sorted(properties, reverse=compact_order)}
    hosts, palette_selectors = scheme_selectors(source)
    grouped = defaultdict(list)
    for scheme, values in resolved.items():
        delta = tuple((key, values.get(key, 'initial')) for key, default in shared.items()
                      if values.get(key, 'initial') != default)
        if delta:
            grouped[delta].extend(palette_selectors[scheme])

    def compact(selectors, declarations):
        return ','.join(selectors) + '{\n' + ''.join(
            f'{key}:{value};\n' for key, value in declarations.items()) + '}\n'

    css = compact([f':where({", ".join(hosts)})'], shared)
    rules = sorted(grouped.items(), key=lambda entry: len(entry[1]), reverse=True) if compact_order else grouped.items()
    for delta, selectors in rules:
        css += compact(selectors, dict(delta))
    motion = {name: '0ms' for name in sorted(properties)
              if name.startswith('--rio-c-') and name.endswith('-duration')}
    motion['--rio-c-button-press-transform'] = 'none'
    for name in sorted(properties):
        if name.endswith('-transform-press'):
            motion[name] = 'none'
    css += '@media (prefers-reduced-motion: reduce) {\n'
    css += compact([':root:root', '[data-scheme][data-scheme]', *[host + '[data-mode]' for host in hosts[2:]]], motion)
    css += '}\n'
    result = '/* Component tokens */\n@layer rio.theme {\n' + css + '}\n'
    return result


def append(css, source):
    """Build hook for themes already projected by the mOS palette generator."""
    style = source['style']
    profiles = load_profiles()
    if style not in profiles:
        raise ValueError(f'{style}: missing mOS component profile')
    base = (DATA.parent.parent / 'packages/tokens/src/base.css').read_text(encoding='utf-8')
    rio_roles = set(re.findall(r'(--rio-[a-z0-9-]+)\s*:', css + base)) | {'--rio-aa-text'}
    character = component_css(profiles[style], source, rio_roles)
    layer = '@layer rio.theme {\n'
    _, _, body = character.partition(layer)
    head, delimiter, remainder = css.partition(layer)
    with_character = head + delimiter + body.rstrip()[:-1] + remainder
    base_bytes = len(gzip.compress(css.encode(), mtime=0))
    added_bytes = len(gzip.compress(with_character.encode(), mtime=0)) - base_bytes
    if added_bytes > 3 * 1024:
        # Keeping legacy palette selectors near each other can compress better.
        with_character = css.rstrip()[:-1] + body
        added_bytes = len(gzip.compress(with_character.encode(), mtime=0)) - base_bytes
    if added_bytes > 3 * 1024:
        # The component variables and palette rules use distinct names.  Try colocating
        # them so shared values and selectors can use the same compression dictionary.
        _, _, compact = component_css(profiles[style], source, rio_roles, compact_order=True).partition(layer)
        with_character = css.rstrip()[:-1] + compact
        added_bytes = len(gzip.compress(with_character.encode(), mtime=0)) - base_bytes
    if added_bytes > 3 * 1024:
        raise ValueError(f'{style}: component CSS adds {added_bytes} gzip bytes (limit is 3072)')
    return with_character
