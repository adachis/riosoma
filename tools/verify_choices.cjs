const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { contrastRatio, mix } = require('./legibility.cjs');

const ui = join(__dirname, '../packages/ui/src');
const styles = ['ChoiceField', 'Checkbox', 'Checkbox.mos', 'Radio', 'Switch', 'SegmentedControl', 'ChoicePill']
  .map((name) => readFileSync(join(ui, name + '.css'), 'utf8').replace(/^@import .*;\n/m, ''));
const base = readFileSync(join(__dirname, '../packages/tokens/src/base.css'), 'utf8');

const field = (name, part, attrs, inner = '') => `
  <div class="rio-choice-field rio-${name}">
    <label class="rio-choice-field__control rio-${name}__control" ${attrs}>
      <span class="rio-choice-field__indicator rio-${name}__${part}">${inner}</span>
    </label>
  </div>`;
const checkMarks = '<span class="rio-checkbox__tick"></span><span class="rio-checkbox__dash"></span>';
const switchThumb = '<span class="rio-switch__thumb"></span>';
const fixture = `
  ${field('checkbox', 'box', 'data-selected data-focus-visible', checkMarks)}
  ${field('checkbox', 'box', 'data-selected data-indeterminate', checkMarks)}
  ${field('checkbox', 'box', 'data-invalid', checkMarks)}
  ${field('radio', 'box', 'data-selected')}
  ${field('switch', 'track', '', switchThumb)}
  ${field('switch', 'track', 'data-selected', switchThumb)}
  <div class="rio-segmented-control">
    <button class="rio-segmented-control__segment"></button>
    <button class="rio-segmented-control__segment" data-selected>
      <span class="rio-segmented-control__indicator"></span>
    </button>
  </div>
  <span class="rio-choice-pill" data-color="green"><button class="rio-choice-pill__remove"></button></span>`;

// Inspect the shipped CSS in Chromium.  The semantic tier checks every choice tint and
// palette boundary separately.  Here the pairs follow actual component state paint.
async function checkChoices(page, manifest, result) {
  const css = [base, ...styles, '* { transition: none !important; }'].join('\n');
  const observations = await page.evaluate(({ css, fixture, schemes }) => {
    // Declare the layer order before the theme stylesheet in the standalone prose fixture.
    const style = document.createElement('style');
    style.textContent = css;
    document.head.prepend(style);
    document.documentElement.dataset.themeSkin = 'mos';
    document.body.innerHTML = fixture;
    const ctx = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d');
    const hex = (color, bed) => {
      ctx.clearRect(0, 0, 1, 1);
      for (const paint of [bed, color]) {
        if (!paint) continue;
        ctx.fillStyle = 'transparent';
        ctx.fillStyle = paint;
        ctx.fillRect(0, 0, 1, 1);
      }
      return '#' + Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3),
        (channel) => channel.toString(16).padStart(2, '0')).join('');
    };
    const read = (selector, pseudo) => getComputedStyle(document.querySelector(selector), pseudo);
    const selectedCheck = '.rio-checkbox__control[data-selected]:not([data-indeterminate]) .rio-checkbox__box';
    const mixedCheck = '.rio-checkbox__control[data-indeterminate] .rio-checkbox__box';
    const offTrack = '.rio-switch__control:not([data-selected]) .rio-switch__track';
    const onTrack = '.rio-switch__control[data-selected] .rio-switch__track';
    const stops = (style, bed) => {
      const fill = hex(style.backgroundColor, bed);
      const colors = style.backgroundImage.match(/(?:rgba?|color)\([^)]*\)|#[\da-f]+|transparent/g);
      return colors ? colors.map((color) => hex(color, fill)) : [fill];
    };
    const cases = [];
    for (const scheme of schemes) {
      document.documentElement.dataset.scheme = scheme;
      for (const surface of ['bg', 'surface']) {
        document.body.style.backgroundColor = 'var(--rio-' + surface + ')';
        const bed = hex(getComputedStyle(document.body).backgroundColor);
        const expect = (part, inks, backgrounds, target, interpolate = false) => {
          cases.push({ scheme, surface, part, inks, backgrounds, target, interpolate });
        };

        for (const selector of [selectedCheck, mixedCheck, '.rio-checkbox__control[data-invalid] .rio-checkbox__box',
          '.rio-radio__box', offTrack, onTrack, '.rio-segmented-control']) {
          const style = read(selector);
          expect(selector + ' edge', [hex(style.borderTopColor, bed)], [bed], 3);
        }
        expect('checkbox focus', [hex(read(selectedCheck).outlineColor, bed)], [bed], 3);
        const tick = read(selectedCheck + ' .rio-checkbox__tick');
        const custom = read(selectedCheck, '::after');
        const paintedCheck = stops(read(selectedCheck), bed);
        if (tick.display !== 'none' || custom.display !== 'none') {
          expect('checked mark', [hex(tick.color)], paintedCheck, 3, true);
        } else {
          expect('checked pattern', paintedCheck, paintedCheck, 3);
        }
        expect('mixed mark', [hex(read(mixedCheck + ' .rio-checkbox__dash').color)], stops(read(mixedCheck), bed), 3);
        expect('radio dot', [hex(read('.rio-radio__box', '::after').backgroundColor)], stops(read('.rio-radio__box'), bed), 3);

        for (const selector of [offTrack, onTrack]) {
          const track = read(selector);
          const thumb = read(selector + ' .rio-switch__thumb');
          const fills = stops(track, bed);
          for (const fill of fills) {
            const boundary = parseFloat(thumb.borderTopWidth) ? [hex(thumb.borderTopColor, fill)] : [];
            expect(selector + ' thumb', [...boundary, ...stops(thumb, fill)], [fill], 3);
          }
        }

        const rail = read('.rio-segmented-control');
        const inactive = read('.rio-segmented-control__segment:not([data-selected])');
        const selected = read('.rio-segmented-control__segment[data-selected]');
        const indicator = read('.rio-segmented-control__indicator');
        const railFills = stops(rail, bed);
        expect('inactive segment text', [hex(inactive.color)], railFills, 4.5, true);
        for (const fill of railFills) {
          expect('selected segment edge', [hex(indicator.borderTopColor, fill), hex(indicator.backgroundColor, fill)], [fill], 3);
          expect('selected segment text', [hex(selected.color)], stops(indicator, fill), 4.5, true);
        }

        const pill = read('.rio-choice-pill');
        const pillFill = stops(pill, bed);
        expect('choice pill label', [hex(pill.color)], pillFill, 4.5);
        expect('choice pill remove glyph', [hex(read('.rio-choice-pill__remove').color)], pillFill, 3);
      }
    }
    return cases;
  }, { css, fixture, schemes: manifest.schemes });
  for (const { scheme, surface, part, inks, backgrounds, target, interpolate } of observations) {
    const checks = interpolate
      ? backgrounds.concat(backgrounds.slice(1).map((stop, index) => mix(backgrounds[index], stop, 0.5)))
      : backgrounds;
    const passing = part === 'checked pattern'
      ? inks.some((ink) => checks.some((fill) => contrastRatio(ink, fill) >= target))
      : checks.every((fill) => inks.some((ink) => contrastRatio(ink, fill) >= target));
    if (!passing) result.errors.push(`choices ${scheme} on ${surface}: ${part} fails ${target}:1`);
  }
}

async function checkChoiceLayout(page, scheme, result) {
  const failures = await page.evaluate((scheme) => {
    document.documentElement.dataset.scheme = scheme;
    document.body.style.inlineSize = '240px';
    const failures = [];
    const control = document.querySelector('.rio-switch__control');
    control.dir = 'rtl';
    const track = control.querySelector('.rio-switch__track');
    const thumb = track.querySelector('.rio-switch__thumb');
    const label = document.createElement('span');
    label.className = 'rio-choice-field__label rio-switch__label';
    label.textContent = 'A long option label that needs several lines at this width';
    control.append(label);
    const initial = track.getBoundingClientRect();
    const initialThumb = thumb.getBoundingClientRect();
    control.setAttribute('data-hovered', '');
    if (track.getBoundingClientRect().x !== initial.x ||
        track.getBoundingClientRect().width !== initial.width) {
      failures.push('hover changes switch geometry');
    }
    control.setAttribute('data-selected', '');
    if (thumb.getBoundingClientRect().x >= initialThumb.x ||
        track.getBoundingClientRect().width !== initial.width) {
      failures.push('RTL selection must move the thumb left without resizing the track');
    }
    if (label.getBoundingClientRect().height <= parseFloat(getComputedStyle(label).lineHeight) ||
        label.scrollWidth > label.clientWidth) {
      failures.push('the long label must wrap inside the choice');
    }
    return failures;
  }, scheme);
  result.errors.push(...failures);

  await page.emulateMedia({ forcedColors: 'active' });
  try {
    result.errors.push(...await page.evaluate(() => {
      const read = (selector) => getComputedStyle(document.querySelector(selector));
      const box = read('.rio-checkbox__control[data-focus-visible] .rio-checkbox__box');
      const tick = read('.rio-checkbox__control[data-focus-visible] .rio-checkbox__tick');
      const mixed = read('.rio-checkbox__control[data-indeterminate] .rio-checkbox__dash');
      const failures = [];
      if (box.outlineStyle === 'none' || parseFloat(box.outlineWidth) < 2) {
        failures.push('forced colors drops the keyboard focus outline');
      }
      if (tick.display === 'none' || tick.color === box.backgroundColor || mixed.opacity !== '1') {
        failures.push('forced colors drops the checked or mixed mark');
      }
      return failures;
    }));
  } finally {
    await page.emulateMedia({ forcedColors: null });
  }
}

module.exports = { checkChoices, checkChoiceLayout };
