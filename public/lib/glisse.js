/**
 * Vanilla ES Module port of 0kzh/glisse (Apple Liquid Glass for the web)
 * Adapted from https://github.com/0kzh/glisse (MIT License)
 *
 * Provides:
 * - Procedural diagonal / edge specular rim maps (--lg-rim)
 * - Optical Snell's-law squircle bezel refraction with RGB dispersion via SVG filters (--lg-filter)
 * - Analytical damped harmonic spring press physics & radial pointer sheen
 * - Automatic DOM mutation, resize, nesting (Glass-on-Glass), and Light/Dark theme tracking
 */

const GLASS = {
  strength: 2,
  strengthProperty: '--lg-glass-bend',
  dispersion: 0.6,
  dispersionProperty: '--lg-glass-dispersion',
  depth: 0.3,
  maxDepth: 36,
  dome: 0,
  splay: 1,
  relative: true,
  bezel: true,
  paintsLight: true,
};

const RIM_WIDTH = 1.22;
const EDGE_WIDTH = 0.5;
const GLOW = 0.31;
const GLOW_FALL = 2.1;
const GLOW_REACH = 7;
const PAST = 3;
const BETWEEN = 2;
const VAST = 260000;
const STILL_MS = 120;
const SPARE_MS = 90;
const BURST_MS = 1000;

const POINTER_FEEL = { grow: 6, press: [417.6, 29.2], release: [230, 23.7] };
const TOUCH_FEEL = { grow: 15, press: [515, 27.3], release: [250, 11.8] };
const HELD_MIN_MS = 120;

const SVG_NS = 'http://www.w3.org/2000/svg';
const REFRACTION_ATTR = 'data-glisse-refraction';

const GLASS_SELECTOR = [
  '.lg-glass',
  '.sidebar',
  '.lg-toolbar-group',
  '.card',
  '.entity-card',
  '.msg-bubble',
  '.chat-composer',
  '.chat-empty-hero',
  '.permission-card',
  '.queue-banner',
  '.autocomplete-menu',
  '.auth-card',
  '.toast',
  '.btn:not(.btn-ghost):not(.icon-btn)',
].join(', ');

const PRESS_SELECTOR = '.lg-glass[data-interactive], .btn:not(.btn-ghost):not(.icon-btn), .lg-toolbar-group';

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const refractsBackdrop = () =>
  typeof navigator !== 'undefined' && /Chrom(?:e|ium)\//.test(navigator.userAgent);

const prefersReducedMotion = () =>
  typeof window !== 'undefined' &&
  typeof matchMedia === 'function' &&
  matchMedia('(prefers-reduced-motion: reduce)').matches;

const isQuiet = () =>
  typeof document !== 'undefined' &&
  (document.hidden ||
    (typeof matchMedia === 'function' &&
      matchMedia('(prefers-reduced-transparency: reduce), (prefers-contrast: more)').matches));

const flat = (el) =>
  isQuiet() || el.closest(`[${REFRACTION_ATTR}]`)?.getAttribute(REFRACTION_ATTR) === 'off';

/* ---- SVG Defs Registry (ported from src/internal/svg.ts) ---- */

let defsEl = null;

function createSvg(name, attributes = {}) {
  const el = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attributes)) {
    el.setAttribute(key, String(value));
  }
  return el;
}

function defsContainer() {
  if (defsEl?.isConnected) return defsEl;
  const root = createSvg('svg', { width: 0, height: 0, 'aria-hidden': 'true' });
  root.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
  defsEl = createSvg('defs');
  root.append(defsEl);
  document.body.append(root);
  return defsEl;
}

/* ---- Geometry & Specular Rim Maps (ported from src/internal/refraction.ts) ---- */

function distance(x, y, halfWidth, halfHeight, radius) {
  const qx = Math.abs(x) - halfWidth + radius;
  const qy = Math.abs(y) - halfHeight + radius;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
}

function shapeOf(el, style = getComputedStyle(el)) {
  const width = el.offsetWidth;
  const height = el.offsetHeight;
  if (!width || !height) return null;
  const corner = style.borderTopLeftRadius || '0px';
  const parsed = corner.endsWith('%')
    ? (Math.min(width, height) * parseFloat(corner)) / 100
    : parseFloat(corner) || 0;
  const radius = clamp(parsed, 0, Math.min(width / 2, height / 2));
  return { width, height, radius };
}

function rimMap(shape, shine, density, edge = [0, 0, 0, 0]) {
  const { width, height, radius } = shape;
  const columns = Math.max(1, Math.round(width * density));
  const rows = Math.max(1, Math.round(height * density));
  const data = new Uint8ClampedArray(columns * rows * 4);
  const halfWidth = width / 2;
  const halfHeight = height / 2;
  const corner = clamp(radius, 0, Math.min(halfWidth, halfHeight));
  const half = 0.5 / density;
  const band = 2 * RIM_WIDTH + 2 / density;

  for (let row = 0; row < rows; row++) {
    const y = ((row + 0.5) / rows) * height - halfHeight;
    const down = halfHeight - Math.abs(y);
    const inner = down > band ? halfWidth - Math.max(band, down < corner ? corner : 0) : 0;
    const from = inner > 0 ? Math.ceil(((halfWidth - inner) / width) * columns) : columns;
    const to = columns - from;
    for (let column = 0; column < columns; column++) {
      if (column === from && to > from) column = to;
      const x = ((column + 0.5) / columns) * width - halfWidth;
      const depth = -distance(x, y, halfWidth, halfHeight, corner);
      if (depth < -half || depth > 2 * RIM_WIDTH) continue;

      const qx = Math.abs(x) - halfWidth + corner;
      const qy = Math.abs(y) - halfHeight + corner;
      let nx = 0;
      let ny = 0;
      if (qx > 0 && qy > 0) {
        const length = Math.hypot(qx, qy);
        nx = (Math.sign(x) * qx) / length;
        ny = (Math.sign(y) * qy) / length;
      } else if (qx > qy) {
        nx = Math.sign(x);
      } else {
        ny = Math.sign(y);
      }
      const facing = Math.abs(nx + ny);
      const along = Math.max(0, depth) / (RIM_WIDTH * Math.sqrt(Math.max(1, facing)));
      const cover = clamp((depth + half) * density, 0, 1);
      const lined = clamp(
        (Math.min(EDGE_WIDTH, depth + half) - Math.max(0, depth - half)) * density,
        0,
        1
      );
      const light =
        along < 1 ? shine * Math.min(1, facing) ** 1.5 * (1 - along ** 1.5) * cover : 0;
      const line = edge[3] * lined * (1 - light);
      const alpha = light + line;
      if (alpha <= 0) continue;
      const i = (row * columns + column) * 4;
      for (let channel = 0; channel < 3; channel++) {
        data[i + channel] = Math.round((255 * light + edge[channel] * line) / alpha);
      }
      data[i + 3] = Math.round(255 * alpha);
    }
  }
  return { columns, rows, data };
}

function alongRimMap(shape, shine, density) {
  const { width, height, radius } = shape;
  const columns = Math.max(1, Math.round(width * density));
  const rows = Math.max(1, Math.round(height * density));
  const data = new Uint8ClampedArray(columns * rows * 4);
  const halfWidth = width / 2;
  const halfHeight = height / 2;
  const corner = clamp(radius, 0, Math.min(halfWidth, halfHeight));
  const half = 0.5 / density;
  const band = GLOW_REACH + 2 / density;

  for (let row = 0; row < rows; row++) {
    const y = ((row + 0.5) / rows) * height - halfHeight;
    if (halfHeight - Math.abs(y) > band) continue;
    for (let column = 0; column < columns; column++) {
      const x = ((column + 0.5) / columns) * width - halfWidth;
      const depth = -distance(x, y, halfWidth, halfHeight, corner);
      if (depth < -half || depth > GLOW_REACH) continue;

      const qx = Math.abs(x) - halfWidth + corner;
      const qy = Math.abs(y) - halfHeight + corner;
      const facing = qx > 0 && qy > 0 ? qy / Math.hypot(qx, qy) : qx > qy ? 0 : 1;
      if (facing <= 0) continue;

      const inside = Math.max(0, depth);
      const along = inside / RIM_WIDTH;
      const line = along < 1 ? 1 - along ** 1.5 : 0;
      const glow = GLOW * Math.exp(-inside / GLOW_FALL) * (1 - inside / GLOW_REACH);
      const alpha =
        shine * facing ** 3 * Math.max(line, glow) * clamp((depth + half) * density, 0, 1);
      if (alpha <= 0) continue;
      const i = (row * columns + column) * 4;
      data[i] = data[i + 1] = data[i + 2] = 255;
      data[i + 3] = Math.round(255 * alpha);
    }
  }
  return { columns, rows, data };
}

let paletteCtx = null;

function parseColour(colour) {
  paletteCtx ??= document.createElement('canvas').getContext('2d');
  if (!paletteCtx) return [0, 0, 0, 0];
  paletteCtx.fillStyle = '#0000';
  paletteCtx.fillStyle = colour || 'transparent';
  const value = String(paletteCtx.fillStyle);
  if (value.startsWith('#')) {
    const r = parseInt(value.slice(1, 3), 16);
    const g = parseInt(value.slice(3, 5), 16);
    const b = parseInt(value.slice(5, 7), 16);
    return [r, g, b, 1];
  }
  const [r = 0, g = 0, b = 0, a = 1] = (value.match(/[\d.]+/g) ?? []).map(Number);
  return [r, g, b, a];
}

const rimCache = new Map();

function rimPicture(shape, shine, edge, density) {
  const w = Math.round(shape.width);
  const h = Math.round(shape.height);
  const r = Math.round(shape.radius * 10) / 10;
  const key = [w, h, r, shine.toFixed(2), edge ? edge.join(',') : 'along', density].join('|');
  let url = rimCache.get(key);
  if (!url) {
    const sized = { width: w, height: h, radius: r };
    const { columns, rows, data } = edge
      ? rimMap(sized, shine, density, edge)
      : alongRimMap(sized, shine, density);
    const canvas = document.createElement('canvas');
    canvas.width = columns;
    canvas.height = rows;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return undefined;
    const img = ctx.createImageData(columns, rows);
    img.data.set(data);
    ctx.putImageData(img, 0, 0);
    url = canvas.toDataURL();
    rimCache.set(key, url);
    if (rimCache.size > 180) {
      rimCache.delete(rimCache.keys().next().value);
    }
  }
  return url;
}

function slicedRim(shape, shine, edge, density) {
  const corner = clamp(shape.radius, 0, Math.min(shape.width, shape.height) / 2);
  const past = edge ? PAST : GLOW_REACH;
  const most = 2 * (corner + past) + BETWEEN;
  const wide = shape.width > most;
  const tall = shape.height > most;
  if (!wide && !tall) return rimPicture(shape, shine, edge, density);
  const tile = {
    width: wide ? Math.ceil(most) : shape.width,
    height: tall ? Math.ceil(most) : shape.height,
    radius: corner,
  };
  const picture = rimPicture(tile, shine, edge, density);
  if (!picture) return undefined;
  const along = (size, tiled, stretched) => {
    const end = stretched ? (tiled - BETWEEN) / 2 : size / 2;
    const pieces = [
      [0, end, 0, end],
      [size - end, end, tiled - end, end],
    ];
    if (stretched) pieces.push([end, size - 2 * end, end, BETWEEN]);
    return pieces;
  };
  let pieces = '';
  for (const [x, width, fromX, ofX] of along(shape.width, tile.width, wide)) {
    for (const [y, height, fromY, ofY] of along(shape.height, tile.height, tall)) {
      pieces += `<svg x='${x}' y='${y}' width='${width}' height='${height}' viewBox='${fromX} ${fromY} ${ofX} ${ofY}' preserveAspectRatio='none'><use href='#tile'/></svg>`;
    }
  }
  return (
    'data:image/svg+xml,' +
    encodeURIComponent(
      `<svg xmlns='http://www.w3.org/2000/svg' width='${shape.width}' height='${shape.height}'>` +
        `<defs><image id='tile' width='${tile.width}' height='${tile.height}' preserveAspectRatio='none' href='${picture}'/></defs>${pieces}</svg>`
    )
  );
}

function paintRim(el, moving = false) {
  const style = getComputedStyle(el);
  const shape = shapeOf(el, style);
  if (!shape) return;
  const tuned = parseFloat(style.getPropertyValue('--lg-rim-shine'));
  const shine = Number.isFinite(tuned) ? clamp(tuned, 0, 1) : 0.24;
  const lit = (style.getPropertyValue('--lg-rim-lit').trim() || el.dataset.rimLit || '').trim();
  const edge =
    lit === 'along' ? null : parseColour(style.getPropertyValue('--lg-edge').trim() || 'transparent');
  const density = Math.min(window.devicePixelRatio || 1, 2);
  const url = (moving ? slicedRim : rimPicture)(shape, shine, edge, density);
  if (!url) return;
  el.style.setProperty('--lg-rim', `url("${url}")`);
  el.setAttribute('data-rim', '');
}

/* ---- Snell's-Law Bezel Refraction Filter (ported from src/internal/lens.ts) ---- */

const BEZEL = (() => {
  const samples = new Float32Array(256);
  let most = 0;
  for (let i = 0; i < samples.length; i++) {
    const t = Math.max(0.004, i / (samples.length - 1));
    const surface = (1 - (1 - t) ** 4) ** 0.25;
    const incident = Math.atan((1 - t) ** 3 / surface ** 3);
    const refracted = Math.asin(Math.sin(incident) / 1.5);
    samples[i] = Math.tan(incident - refracted) * (0.6 + surface);
    most = Math.max(most, samples[i]);
  }
  return samples.map((sample) => (most ? sample / most : 0));
})();

function bezelCurve(t) {
  const at = clamp(t, 0, 1) * (BEZEL.length - 1);
  const lower = Math.floor(at);
  const a = BEZEL[lower];
  return a + (BEZEL[Math.min(lower + 1, BEZEL.length - 1)] - a) * (at - lower);
}

function depthOf({ width, height }, options) {
  const depth = options.depth * (options.relative ? Math.min(width, height) : 1);
  return options.maxDepth === undefined ? depth : Math.min(depth, options.maxDepth);
}

function puller(shape, options) {
  const halfWidth = shape.width / 2;
  const halfHeight = shape.height / 2;
  const radius = clamp(shape.radius, 0, Math.min(halfWidth, halfHeight));
  const depth = depthOf(shape, options);
  const round = clamp(Math.max(radius, depth), 0, Math.min(halfWidth, halfHeight));
  return (x, y, pull) => {
    pull.edge = distance(x, y, halfWidth, halfHeight, radius);
    pull.x = pull.y = pull.amount = 0;
    if (pull.edge >= 0 || depth <= 0 || -pull.edge >= depth) return;
    const qx = Math.abs(x) - halfWidth + round;
    const qy = Math.abs(y) - halfHeight + round;
    if (qx > 0 && qy > 0) {
      const length = Math.hypot(qx, qy);
      pull.x = (Math.sign(x) * qx) / length;
      pull.y = (Math.sign(y) * qy) / length;
    } else if (qx > qy) {
      pull.x = Math.sign(x);
    } else {
      pull.y = Math.sign(y);
    }
    pull.amount = bezelCurve(-pull.edge / depth);
  };
}

function lensMap(shape, options, density) {
  const { width, height } = shape;
  const halfWidth = width / 2;
  const halfHeight = height / 2;
  const columns = Math.max(1, Math.round(width * density));
  const rows = Math.max(1, Math.round(height * density));
  const pullAcross = new Uint8ClampedArray(columns * rows * 4);
  const pullDown = new Uint8ClampedArray(columns * rows * 4);
  const caught = new Uint8ClampedArray(columns * rows * 4);
  const grey = (data, i, value, alpha = 255) => {
    data[i] = data[i + 1] = data[i + 2] = value;
    data[i + 3] = alpha;
  };

  const pullAt = puller(shape, options);
  const pull = { edge: 0, x: 0, y: 0, amount: 0 };

  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const i = (row * columns + column) * 4;
      const x = ((column + 0.5) / columns) * width - halfWidth;
      const y = ((row + 0.5) / rows) * height - halfHeight;
      pullAt(x, y, pull);
      const { edge, amount: falloff } = pull;
      if (edge >= 0) {
        grey(pullAcross, i, 128);
        grey(pullDown, i, 128);
        grey(caught, i, 128, 0);
        continue;
      }
      grey(pullAcross, i, Math.round((0.5 - 0.5 * pull.x * falloff) * 255));
      grey(pullDown, i, Math.round((0.5 - 0.5 * pull.y * falloff) * 255));
      grey(caught, i, 128, Math.round(255 * Math.min(1, falloff * 20, -edge)));
    }
  }
  return { columns, rows, across: pullAcross, down: pullDown, light: caught };
}

const encodedMaps = new Map();

function encodeMaps(key, draw) {
  const cached = encodedMaps.get(key);
  if (cached) return cached;
  const map = draw();
  const canvas = document.createElement('canvas');
  canvas.width = map.columns;
  canvas.height = map.rows;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  const img = ctx.createImageData(map.columns, map.rows);
  const png = (data) => {
    img.data.set(data);
    ctx.putImageData(img, 0, 0);
    return canvas.toDataURL();
  };
  const result = {
    across: png(map.across),
    down: png(map.down),
    light: png(map.light),
  };
  encodedMaps.set(key, result);
  if (encodedMaps.size > 120) {
    encodedMaps.delete(encodedMaps.keys().next().value);
  }
  return result;
}

const CHANNELS = [
  '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0',
  '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0',
  '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0',
];

const matrix = (input, values, result) =>
  createSvg('feColorMatrix', { in: input, type: 'matrix', values, result });
const arithmeticSum = (a, b, k2, k3, result) =>
  createSvg('feComposite', { in: a, in2: b, operator: 'arithmetic', k2, k3, result });

function buildBezelGraph(maps, width, height, reach, dispersion) {
  const filter = createSvg('filter', {
    x: 0,
    y: 0,
    width,
    height,
    filterUnits: 'userSpaceOnUse',
    primitiveUnits: 'userSpaceOnUse',
    'color-interpolation-filters': 'sRGB',
  });
  const image = (href, result) =>
    createSvg('feImage', { href, x: 0, y: 0, width, height, preserveAspectRatio: 'none', result });

  filter.append(
    image(maps.across, 'across-0'),
    image(maps.down, 'down-0'),
    image(maps.light, 'raw'),
    createSvg('feFlood', { 'flood-color': 'rgb(128, 128, 128)', result: 'neutral-0' })
  );

  for (const pull of ['across', 'down']) {
    const half = createSvg('feComponentTransfer', {
      in: `${pull}-grey-0`,
      result: `${pull}-pull-0`,
    });
    half.append(createSvg('feFuncA', { type: 'linear', slope: 0, intercept: 0.5 }));
    filter.append(
      createSvg('feComposite', {
        in: `${pull}-0`,
        in2: 'neutral-0',
        operator: 'over',
        result: `${pull}-grey-0`,
      }),
      half
    );
  }

  const spectrum = [1 + 0.2 * dispersion, 1 + 0.1 * dispersion, 1];
  CHANNELS.forEach((channel, i) => {
    const scale = reach * spectrum[i];
    filter.append(
      createSvg('feDisplacementMap', {
        in: 'SourceGraphic',
        in2: 'across-pull-0',
        xChannelSelector: 'R',
        yChannelSelector: 'A',
        scale,
        result: `across-0-${i}`,
      }),
      createSvg('feDisplacementMap', {
        in: `across-0-${i}`,
        in2: 'down-pull-0',
        xChannelSelector: 'A',
        yChannelSelector: 'R',
        scale,
        result: `ray-0-${i}`,
      }),
      matrix(`ray-0-${i}`, `${channel}  0 0 0 0.3333 0`, `light-0-${i}`)
    );
  });

  filter.append(
    arithmeticSum('light-0-0', 'light-0-1', 1, 1, 'light-0-01'),
    arithmeticSum('light-0-01', 'light-0-2', 1, 1, 'spread-0'),
    matrix('spread-0', '3 0 0 0 0  0 3 0 0 0  0 0 3 0 0  0 0 0 1 0', 'bent-0'),
    createSvg('feComposite', { in: 'bent-0', in2: 'raw', operator: 'in', result: 'inside' }),
    createSvg('feComposite', { in: 'SourceGraphic', in2: 'raw', operator: 'out', result: 'outside' }),
    createSvg('feComposite', { in: 'inside', in2: 'outside', operator: 'arithmetic', k2: 1, k3: 1 })
  );
  return filter;
}

const backdropFilters = new Map();

function fitBackdropLens(glass) {
  const style = getComputedStyle(glass);
  const shape = shapeOf(glass, style);
  if (!shape) return { width: 0, height: 0 };
  const w = Math.round(shape.width);
  const h = Math.round(shape.height);
  const r = Math.round(shape.radius * 10) / 10;
  if (w < 12 || h < 12 || w * h > VAST) {
    glass.style.removeProperty('--lg-filter');
    return { width: 0, height: 0 };
  }
  const sized = { width: w, height: h, radius: r };
  const tuned = parseFloat(style.getPropertyValue(GLASS.strengthProperty));
  const strength = Number.isFinite(tuned) ? tuned : GLASS.strength;
  const split = parseFloat(style.getPropertyValue(GLASS.dispersionProperty));
  const dispersion = Number.isFinite(split) ? Math.max(0, split) : GLASS.dispersion;
  const reach = strength * depthOf(sized, GLASS);
  const density = Math.min(window.devicePixelRatio || 1, 1.5);

  const mapKey = [w, h, r, density].join('|');
  const filterKey = `${mapKey}|${reach.toFixed(2)}|${dispersion.toFixed(2)}`;
  let name = backdropFilters.get(filterKey);
  if (!name) {
    const maps = encodeMaps(mapKey, () => lensMap(sized, GLASS, density));
    if (!maps) return { width: 0, height: 0 };
    const filterEl = buildBezelGraph(maps, w, h, reach, dispersion);
    name = `glisse-backdrop-${backdropFilters.size}`;
    filterEl.id = name;
    defsContainer().append(filterEl);
    backdropFilters.set(filterKey, name);
  }
  glass.style.setProperty('--lg-filter', `url("#${name}") var(--lg-finish, saturate(1.5))`);
  return { width: w, height: h };
}

/* ---- Analytical Spring Press Physics (ported from src/internal/spring.ts & press.ts) ---- */

const movingSprings = new Set();
let springFrame = 0;
let lastFrameTime = 0;

function advanceSpring(s, dt) {
  const x = s.value - s.target;
  const v = s.velocity;
  const half = s.damping / 2;
  const discriminant = half * half - s.stiffness;

  if (Math.abs(discriminant) < 1e-4) {
    const decay = Math.exp(-half * dt);
    const b = v + half * x;
    s.value = s.target + decay * (x + b * dt);
    s.velocity = decay * (v - half * b * dt);
  } else if (discriminant > 0) {
    const root = Math.sqrt(discriminant);
    const r1 = -half + root;
    const r2 = -half - root;
    const a = (v - r2 * x) / (r1 - r2);
    const b = x - a;
    s.value = s.target + a * Math.exp(r1 * dt) + b * Math.exp(r2 * dt);
    s.velocity = a * r1 * Math.exp(r1 * dt) + b * r2 * Math.exp(r2 * dt);
  } else {
    const omega = Math.sqrt(-discriminant);
    const decay = Math.exp(-half * dt);
    const cos = Math.cos(omega * dt);
    const sin = Math.sin(omega * dt);
    s.value = s.target + decay * (x * cos + ((v + half * x) / omega) * sin);
    s.velocity = decay * (v * cos - ((half * v + s.stiffness * x) / omega) * sin);
  }
}

function tickSprings(time) {
  springFrame = 0;
  const dt = Math.min(0.1, Math.max(0, (time - lastFrameTime) / 1000));
  lastFrameTime = time;
  for (const s of movingSprings) {
    advanceSpring(s, dt);
    if (Math.abs(s.value - s.target) < 1e-4 && Math.abs(s.velocity) < 1e-3) {
      s.value = s.target;
      s.velocity = 0;
      movingSprings.delete(s);
    }
    s.paint(s.value);
  }
  if (movingSprings.size) {
    springFrame = requestAnimationFrame(tickSprings);
  }
}

function createSpring(initial, stiffness, damping, paint) {
  const s = { value: initial, target: initial, velocity: 0, stiffness, damping, paint };
  return {
    set(target, instant = false) {
      s.target = target;
      if (instant || document.hidden || prefersReducedMotion()) {
        s.value = target;
        s.velocity = 0;
        movingSprings.delete(s);
        paint(target);
        return;
      }
      movingSprings.add(s);
      if (!springFrame) {
        lastFrameTime = Number(document.timeline?.currentTime ?? performance.now());
        springFrame = requestAnimationFrame(tickSprings);
      }
    },
    tune(nextStiffness, nextDamping) {
      s.stiffness = nextStiffness;
      s.damping = nextDamping;
    },
    stop() {
      movingSprings.delete(s);
    },
  };
}

const pressCleanups = new WeakMap();

function attachPress(el) {
  if (pressCleanups.has(el)) return;
  const values = [1, 1, 0, 0];
  const paint = () => {
    if (values[0] === 1 && values[1] === 1 && values[2] === 0 && values[3] === 0) {
      el.style.removeProperty('scale');
      el.style.removeProperty('translate');
    } else {
      el.style.scale = `${values[0].toFixed(4)} ${values[1].toFixed(4)}`;
      el.style.translate = `${values[2].toFixed(2)}px ${values[3].toFixed(2)}px`;
    }
  };
  const springs = values.map((init, i) =>
    createSpring(init, ...POINTER_FEEL.release, (next) => {
      values[i] = next;
      paint();
    })
  );

  let pointer = null;
  let activeKey = null;

  const target = (next, [stiffness, damping]) => {
    springs.forEach((spring, i) => {
      spring.tune(stiffness, damping);
      spring.set(next[i] ?? 0);
    });
  };

  const track = (event) => {
    if (!pointer) return;
    const { box, feel } = pointer;
    if (box.width > 0 && box.height > 0) {
      el.style.setProperty('--lg-x', `${clamp(((event.clientX - box.left) / box.width) * 100, 0, 100)}%`);
      el.style.setProperty('--lg-y', `${clamp(((event.clientY - box.top) / box.height) * 100, 0, 100)}%`);
    }
    const width = Math.max(box.width, 1);
    const height = Math.max(box.height, 1);
    const base = 1 + feel.grow / Math.max(width, height);
    const aspect = width / height;
    const dx = (event.clientX - pointer.x) / aspect;
    const dy = event.clientY - pointer.y;
    const length = Math.hypot(dx, dy);
    if (!length || !pointer.stretches) {
      target([base, base, 0, 0], feel.press);
      return;
    }
    const nx = dx / length;
    const ny = dy / length;
    const rubber = 1 - 1 / (1 + length / height / (5 * aspect));
    const stretch = 1 + (6 / height) * rubber * Math.abs(Math.abs(nx) - Math.abs(ny));
    const horizontal = Math.abs(nx) > Math.abs(ny);
    target(
      [
        base * (horizontal ? stretch : 1 / stretch),
        base * (horizontal ? 1 / stretch : stretch),
        nx * 6 * rubber,
        ny * 6 * rubber,
      ],
      feel.press
    );
  };

  const move = (event) => {
    if (event.pointerId === pointer?.id) track(event);
  };

  const end = (event) => {
    if (event && event.pointerId !== pointer?.id) return;
    const feel = pointer?.feel ?? POINTER_FEEL;
    pointer = null;
    delete el.dataset.pressed;
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    target([1, 1, 0, 0], feel.release);
  };

  const down = (event) => {
    if (
      !event.isPrimary ||
      event.button !== 0 ||
      pointer ||
      el.matches(':disabled, [aria-disabled="true"]')
    ) {
      return;
    }
    const targetBtn = event.target?.closest?.('button, select, input, a');
    if (
      el.classList.contains('lg-toolbar-group') &&
      targetBtn &&
      targetBtn.matches(':disabled, [aria-disabled="true"]')
    ) {
      return;
    }
    lift();
    const stretchDisabled =
      getComputedStyle(el).getPropertyValue('--lg-press-stretch').trim() === 'none';
    pointer = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      box: el.getBoundingClientRect(),
      feel: event.pointerType === 'mouse' ? POINTER_FEEL : TOUCH_FEEL,
      stretches: !stretchDisabled && !el.classList.contains('lg-toolbar-group'),
    };
    el.dataset.pressed = '';
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    track(event);
  };

  const lift = () => {
    if (!activeKey) return;
    clearTimeout(activeKey.timer);
    activeKey = null;
    window.removeEventListener('keyup', keyUp);
    if (pointer) return;
    delete el.dataset.pressed;
    target([1, 1, 0, 0], POINTER_FEEL.release);
  };

  const keyUp = (event) => {
    if (!activeKey || (event && event.key !== activeKey.key)) return;
    clearTimeout(activeKey.timer);
    activeKey.timer = window.setTimeout(
      lift,
      Math.max(0, HELD_MIN_MS - (performance.now() - activeKey.since))
    );
  };

  const keyDown = (event) => {
    if (event.repeat || activeKey || pointer || event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (el.matches(':disabled, [aria-disabled="true"]')) return;
    if (!el.contains(event.target)) return;
    const box = el.getBoundingClientRect();
    el.style.setProperty('--lg-x', '50%');
    el.style.setProperty('--lg-y', '50%');
    el.dataset.pressed = '';
    const grown = 1 + POINTER_FEEL.grow / Math.max(box.width, box.height, 1);
    target([grown, grown, 0, 0], POINTER_FEEL.press);
    activeKey = { key: event.key, since: performance.now(), timer: 0 };
    window.addEventListener('keyup', keyUp);
  };

  const reset = () => {
    end();
    lift();
  };

  el.addEventListener('pointerdown', down);
  el.addEventListener('keydown', keyDown);
  el.addEventListener('focusout', () => keyUp());
  window.addEventListener('blur', reset);

  pressCleanups.set(el, () => {
    end();
    lift();
    springs.forEach((spring) => spring.stop());
    el.removeEventListener('pointerdown', down);
    el.removeEventListener('keydown', keyDown);
    window.removeEventListener('blur', reset);
    el.style.removeProperty('scale');
    el.style.removeProperty('translate');
    pressCleanups.delete(el);
  });
}

/* ---- Automatic Lifecycle Orchestrator ---- */

let initialized = false;

export function initGlisse() {
  if (initialized || typeof document === 'undefined') return;
  initialized = true;

  const tracked = new Map();
  let burstAt = -Infinity;
  let burstSpent = 0;

  const isOnScreen = (el) => {
    const box = el.getBoundingClientRect();
    return Boolean(
      box.width &&
        box.height &&
        box.bottom > 0 &&
        box.right > 0 &&
        box.top < window.innerHeight &&
        box.left < window.innerWidth
    );
  };

  const updateNesting = (el) => {
    if (el.dataset.glassLayer === 'top') {
      el.removeAttribute('data-within');
      return false;
    }
    const parentGlass = el.parentElement?.closest('.lg-glass');
    if (parentGlass) {
      el.setAttribute('data-within', '');
      return true;
    }
    el.removeAttribute('data-within');
    return false;
  };

  const fitElement = (el, moving = false) => {
    if (!el.isConnected) return;
    const entry = tracked.get(el);
    const within = updateNesting(el);
    paintRim(el, moving);

    if (within || flat(el) || !refractsBackdrop()) {
      el.style.removeProperty('--lg-filter');
      if (entry) entry.lensW = entry.lensH = 0;
      return;
    }
    const res = fitBackdropLens(el);
    if (entry) {
      entry.lensW = res.width;
      entry.lensH = res.height;
    }
  };

  const resizeObserver = new ResizeObserver((entries) => {
    for (const rEntry of entries) {
      const el = rEntry.target;
      const stateEntry = tracked.get(el);
      if (!stateEntry) continue;

      if (stateEntry.fitted) {
        paintRim(el, true);
        if (
          stateEntry.lensW &&
          (el.offsetWidth > stateEntry.lensW + 1 || el.offsetHeight > stateEntry.lensH + 1)
        ) {
          el.style.removeProperty('--lg-filter');
          stateEntry.lensW = stateEntry.lensH = 0;
        }
        clearTimeout(stateEntry.stillTimer);
        stateEntry.stillTimer = window.setTimeout(() => {
          fitElement(el, false);
        }, STILL_MS);
        continue;
      }

      const now = performance.now();
      if (now - burstAt > BURST_MS) {
        burstAt = now;
        burstSpent = 0;
      }
      if (burstSpent < SPARE_MS && isOnScreen(el)) {
        stateEntry.fitted = true;
        fitElement(el, false);
        burstSpent += performance.now() - now;
      } else {
        clearTimeout(stateEntry.stillTimer);
        stateEntry.stillTimer = window.setTimeout(() => {
          stateEntry.fitted = true;
          fitElement(el, false);
        }, 40);
      }
    }
  });

  const registerElement = (el) => {
    if (!(el instanceof HTMLElement)) return;
    if (!el.classList.contains('lg-glass')) {
      el.classList.add('lg-glass');
    }
    if (!tracked.has(el)) {
      tracked.set(el, { fitted: false, stillTimer: 0, lensW: 0, lensH: 0 });
      updateNesting(el);
      resizeObserver.observe(el);
    } else {
      updateNesting(el);
    }
    if (el.matches(PRESS_SELECTOR)) {
      attachPress(el);
    }
  };

  const scanSubtree = (root) => {
    if (!(root instanceof Element)) return;
    if (root.matches(GLASS_SELECTOR)) {
      registerElement(root);
    }
    root.querySelectorAll(GLASS_SELECTOR).forEach(registerElement);
  };

  const cleanupNode = (root) => {
    if (!(root instanceof Element)) return;
    const targets = root.matches('.lg-glass')
      ? [root, ...root.querySelectorAll('.lg-glass')]
      : [...root.querySelectorAll('.lg-glass')];
    for (const el of targets) {
      if (el.isConnected) continue;
      const entry = tracked.get(el);
      if (entry) {
        clearTimeout(entry.stillTimer);
        resizeObserver.unobserve(el);
        tracked.delete(el);
      }
      pressCleanups.get(el)?.();
    }
  };

  scanSubtree(document.body);

  const domObserver = new MutationObserver((records) => {
    for (const record of records) {
      for (const added of record.addedNodes) {
        scanSubtree(added);
      }
      for (const removed of record.removedNodes) {
        cleanupNode(removed);
      }
      if (
        record.type === 'attributes' &&
        record.target instanceof HTMLElement &&
        record.target.matches(GLASS_SELECTOR)
      ) {
        registerElement(record.target);
      }
    }
  });
  domObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'data-interactive', 'data-variant', 'data-glass-layer'],
  });

  const repaintAll = () => {
    for (const [el, entry] of tracked) {
      if (!el.isConnected) continue;
      if (entry.fitted) fitElement(el, false);
    }
  };

  const themeObserver = new MutationObserver(repaintAll);
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', REFRACTION_ATTR],
  });

  if (typeof matchMedia === 'function') {
    const scheme = matchMedia('(prefers-color-scheme: dark)');
    scheme.addEventListener?.('change', repaintAll);
    const reduce = matchMedia('(prefers-reduced-transparency: reduce), (prefers-contrast: more)');
    reduce.addEventListener?.('change', repaintAll);
  }
}
