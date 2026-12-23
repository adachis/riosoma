// Pixel diff, box clustering, red annotation, and zoomed crops.
//
// The pixel work runs inside a Chromium page (canvas), so the only dependency
// is Playwright itself.  `diffPngs` takes two PNG buffers and returns the
// boxes, an annotated copy of the "after" image, and before/after crops.

export const DEFAULTS = {
  maxBoxes: 10,
  threshold: 24, // per-channel difference (0-255) that counts as changed
  cell: 8, // clustering grid size in pixels
  mergeDistance: 24, // changed cells closer than this join one box
  minBoxArea: 16, // ignore boxes smaller than this many pixels
  cropPad: 16,
  cropScale: 2,
  maxCropSide: 960, // longest side of a zoomed crop after scaling
};

// Runs in the page.  Kept self-contained: it is serialized by page.evaluate.
async function pageDiff({ beforeB64, afterB64, opts }) {
  const load = (b64) =>
    new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('image failed to decode'));
      img.src = 'data:image/png;base64,' + b64;
    });
  const [a, b] = await Promise.all([load(beforeB64), load(afterB64)]);
  const W = Math.max(a.naturalWidth, b.naturalWidth);
  const H = Math.max(a.naturalHeight, b.naturalHeight);
  const mk = (w, h) => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  };
  const read = (img) => {
    const c = mk(W, H);
    const x = c.getContext('2d', { willReadFrequently: true });
    x.fillStyle = '#ff00ff'; // padding color so a size change always shows as a diff
    x.fillRect(0, 0, W, H);
    x.drawImage(img, 0, 0);
    return { c, data: x.getImageData(0, 0, W, H).data };
  };
  const A = read(a);
  const B = read(b);

  const cell = opts.cell;
  const cols = Math.ceil(W / cell);
  const rows = Math.ceil(H / cell);
  const grid = new Uint8Array(cols * rows);
  const t = opts.threshold;
  let changedPixels = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      if (
        Math.abs(A.data[i] - B.data[i]) > t ||
        Math.abs(A.data[i + 1] - B.data[i + 1]) > t ||
        Math.abs(A.data[i + 2] - B.data[i + 2]) > t
      ) {
        grid[Math.floor(y / cell) * cols + Math.floor(x / cell)] = 1;
        changedPixels++;
      }
    }
  }

  // Dilate by the merge distance, then label connected components.
  const r = Math.max(1, Math.round(opts.mergeDistance / cell));
  const dil = new Uint8Array(cols * rows);
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      if (!grid[cy * cols + cx]) continue;
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          const ny = cy + dy;
          const nx = cx + dx;
          if (ny >= 0 && ny < rows && nx >= 0 && nx < cols) dil[ny * cols + nx] = 1;
        }
      }
    }
  }
  const seen = new Uint8Array(cols * rows);
  let boxes = [];
  for (let s = 0; s < cols * rows; s++) {
    if (!dil[s] || seen[s]) continue;
    const stack = [s];
    seen[s] = 1;
    let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1, pixels = 0;
    while (stack.length) {
      const p = stack.pop();
      const cy = Math.floor(p / cols);
      const cx = p % cols;
      if (grid[p]) {
        x0 = Math.min(x0, cx); y0 = Math.min(y0, cy);
        x1 = Math.max(x1, cx); y1 = Math.max(y1, cy);
        pixels++;
      }
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
        const q = ny * cols + nx;
        if (dil[q] && !seen[q]) { seen[q] = 1; stack.push(q); }
      }
    }
    if (x1 < 0) continue;
    boxes.push({
      x: x0 * cell,
      y: y0 * cell,
      w: Math.min(W, (x1 + 1) * cell) - x0 * cell,
      h: Math.min(H, (y1 + 1) * cell) - y0 * cell,
      cells: pixels,
    });
  }
  boxes = boxes.filter((bx) => bx.w * bx.h >= opts.minBoxArea);

  // Over the cap: merge the two closest boxes until the cap is met.
  const gap = (p, q) => {
    const dx = Math.max(0, Math.max(p.x, q.x) - Math.min(p.x + p.w, q.x + q.w));
    const dy = Math.max(0, Math.max(p.y, q.y) - Math.min(p.y + p.h, q.y + q.h));
    return Math.hypot(dx, dy);
  };
  while (boxes.length > opts.maxBoxes) {
    let best = [0, 1, Infinity];
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const g = gap(boxes[i], boxes[j]);
        if (g < best[2]) best = [i, j, g];
      }
    }
    const [i, j] = best;
    const p = boxes[i];
    const q = boxes[j];
    const x = Math.min(p.x, q.x);
    const y = Math.min(p.y, q.y);
    boxes[i] = {
      x, y,
      w: Math.max(p.x + p.w, q.x + q.w) - x,
      h: Math.max(p.y + p.h, q.y + q.h) - y,
      cells: p.cells + q.cells,
    };
    boxes.splice(j, 1);
  }
  // Reading order: top to bottom, then left to right.
  boxes.sort((p, q) => p.y - q.y || p.x - q.x);
  boxes.forEach((bx, k) => { bx.id = k + 1; });

  const toB64 = (c) => c.toDataURL('image/png').split(',')[1];

  // Annotated "after": the after image with numbered red rectangles.
  const ann = mk(W, H);
  const ax = ann.getContext('2d');
  ax.fillStyle = '#ff00ff';
  ax.fillRect(0, 0, W, H);
  ax.drawImage(b, 0, 0);
  ax.lineWidth = 2;
  ax.strokeStyle = '#ff0000';
  ax.font = 'bold 14px sans-serif';
  for (const bx of boxes) {
    ax.strokeRect(bx.x - 1, bx.y - 1, bx.w + 2, bx.h + 2);
    const label = String(bx.id);
    const tw = ax.measureText(label).width + 8;
    const ly = bx.y - 18 >= 0 ? bx.y - 18 : bx.y + bx.h + 1;
    ax.fillStyle = '#ff0000';
    ax.fillRect(bx.x - 1, ly, tw, 17);
    ax.fillStyle = '#ffffff';
    ax.fillText(label, bx.x + 3, ly + 13);
  }

  // Zoomed crops of each box, before and after, with padding.
  const crops = [];
  for (const bx of boxes) {
    const cx0 = Math.max(0, bx.x - opts.cropPad);
    const cy0 = Math.max(0, bx.y - opts.cropPad);
    const cx1 = Math.min(W, bx.x + bx.w + opts.cropPad);
    const cy1 = Math.min(H, bx.y + bx.h + opts.cropPad);
    const cw = cx1 - cx0;
    const ch = cy1 - cy0;
    const scale = Math.min(opts.cropScale, opts.maxCropSide / Math.max(cw, ch));
    const one = (src) => {
      const c = mk(Math.max(1, Math.round(cw * scale)), Math.max(1, Math.round(ch * scale)));
      const x = c.getContext('2d');
      x.imageSmoothingEnabled = false;
      x.drawImage(src.c, cx0, cy0, cw, ch, 0, 0, c.width, c.height);
      // Mark the exact changed region inside the crop.
      x.strokeStyle = '#ff0000';
      x.lineWidth = 2;
      x.strokeRect((bx.x - cx0) * scale, (bx.y - cy0) * scale, bx.w * scale, bx.h * scale);
      return toB64(c);
    };
    crops.push({ id: bx.id, before: one(A), after: one(B), scale });
  }

  return {
    width: W,
    height: H,
    sizeA: [a.naturalWidth, a.naturalHeight],
    sizeB: [b.naturalWidth, b.naturalHeight],
    changedPixels,
    boxes,
    annotated: toB64(ann),
    crops,
  };
}

/**
 * @param {import('playwright').Page} page  any blank page; used only as a canvas host
 * @param {Buffer} before
 * @param {Buffer} after
 */
export async function diffPngs(page, before, after, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const r = await page.evaluate(pageDiff, {
    beforeB64: before.toString('base64'),
    afterB64: after.toString('base64'),
    opts,
  });
  return {
    ...r,
    annotated: Buffer.from(r.annotated, 'base64'),
    crops: r.crops.map((c) => ({
      id: c.id,
      scale: c.scale,
      before: Buffer.from(c.before, 'base64'),
      after: Buffer.from(c.after, 'base64'),
    })),
  };
}
