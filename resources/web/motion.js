import { bend } from './line-wave.js';
import { action, el } from './view-kit.js';
import { bindPicker } from './picker.js';

const root = document.documentElement;
const systemDark = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const choice = root.dataset.preference || 'system';
  const dark = choice === 'system' ? systemDark.matches : choice === 'dark';
  root.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]').content = dark ? '#10141d' : '#f5f9ff';
  window.spinaDesktop?.appearance?.(choice, dark).catch(() => {});
}
const still = matchMedia('(prefers-reduced-motion: reduce)');
const quiet = matchMedia('(prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)');
const field = document.getElementById('optical-field');
const solid = () => root.dataset.glassMode === 'solid' || quiet.matches;
const { sin, cos, exp, PI, abs, hypot } = Math;

// Keep the reading area still and clean. At the foot of the page the same
// strands as the start screen run *behind* the lens, where its bevel bends them.
function drawShore(ctx, w, h, dark) {
  const main = document.getElementById('main').getBoundingClientRect();
  const x0 = main.left + main.width / 2;
  const y0 = main.bottom - (h <= 610 ? 33 : 45);
  const spread = Math.min(540, main.width * .61);
  if (!spread) return;
  ctx.save();
  ctx.translate(x0, y0);
  ctx.scale(spread, 1);
  const glow = (x, y, width, height, color, opacity) => {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(width, height);
    const paint = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    paint.addColorStop(0, color);
    paint.addColorStop(1, color + '00');
    ctx.fillStyle = paint;
    ctx.globalAlpha = opacity;
    ctx.fillRect(-1, -1, 2, 2);
    ctx.restore();
  };
  glow(-.22, 9, .78, 104, dark ? '#0876c5' : '#6acbff', dark ? .30 : .33);
  glow(.27, 8, .73, 110, dark ? '#6858db' : '#9a86ff', dark ? .27 : .24);
  glow(-.15, -3, .20, 33, dark ? '#30d2ff' : '#2bbcff', .23);
  glow(.18, 11, .23, 30, dark ? '#a598ff' : '#8477ef', .26);
  ctx.restore();
  const ink = ctx.createLinearGradient(x0 - spread, 0, x0 + spread, 0);
  const colors = dark ? ['#4ccaff','#4ad6ff','#86a8ff','#c7adff'] : ['#1986fa','#269cfc','#5987fc','#9d6eff'];
  ink.addColorStop(0, colors[0] + '00');
  colors.forEach((c, i) => ink.addColorStop(.28 + .15 * i, c));
  ink.addColorStop(1, colors.at(-1) + '00');
  ctx.save();
  ctx.strokeStyle = ink;
  for (let band = 0; band < 2; band++) for (let i = 0; i < 22; i++) {
    const f = i / 21;
    ctx.beginPath();
    for (let x = Math.max(0, x0 - spread); x < Math.min(w, x0 + spread) + 3; x += 3) {
      const u = (x - x0) / spread;
      const y = 53 * bend(u * 6 + 2, f * 1.72, 2.9 + band * 4.6)
        + (f - .5) * 30 * sin(u * 6 + band * 1.9 + .7) + 9 * sin(u * 7 + band * 3);
      ctx.lineTo(x, y0 + y + 6 * band);
    }
    ctx.lineWidth = .86;
    ctx.globalAlpha = (.034 + .11 * exp(-((f - .38) ** 2) / .059)) * (dark ? 1 : .88);
    ctx.stroke();
  }
  ctx.restore();
}

function drawField() {
  const w = innerWidth, h = innerHeight, dpr = Math.min(2, devicePixelRatio);
  const dark = root.dataset.theme === 'dark';
  field.width = Math.round(w * dpr);
  field.height = Math.round(h * dpr);
  const ctx = field.getContext('2d', { alpha: false });
  ctx.scale(dpr, dpr);
  ctx.fillStyle = dark ? '#10141d' : '#f5f9ff';
  ctx.fillRect(0, 0, w, h);
  if (!solid()) {
    const reading = document.getElementById('shell').classList.contains('has-content');
    function haze(x, y, rx, ry, color, power) {
      ctx.save();
      ctx.translate(x * w, y * h);
      ctx.scale(rx * w, ry * h);
      const glow = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
      glow.addColorStop(0, color);
      glow.addColorStop(1, color + '00');
      ctx.fillStyle = glow;
      ctx.globalAlpha = power * (reading ? .38 : 1);
      ctx.fillRect(-1, -1, 2, 2);
      ctx.restore();
    }
    haze(.61, .34, .61, .59, dark ? '#224371' : '#ffffff', dark ? .35 : 1);
    haze(.1, .15, .46, .72, dark ? '#223c65' : '#deecff', .7);
    haze(1, .45, .28, .55, dark ? '#3c367e' : '#dedcff', .4);
    haze(.17, .95, .62, .5, dark ? '#005890' : '#80ceff', .6);
    haze(.86, 1.05, .57, .5, dark ? '#383e95' : '#aab8ff', .65);
    haze(.63, 1.01, .48, .26, dark ? '#15568d' : '#81ebfb', .58);
    if (reading && !document.getElementById('home-layout').hidden) drawShore(ctx, w, h, dark);
    if (!reading) {
      const scale = Math.min(w * .75, h);
      const ink = ctx.createLinearGradient(0, 0, w, 0);
      const colors = dark ? ['#359eff','#75ebff','#6bbaff','#b7a3ff'] : ['#4191f0','#279bf7','#538dff','#9082fa'];
      colors.forEach((c, i) => ink.addColorStop(i / 3, c));
      for (let band = 0; band < 2; band++) {
        for (let i = 0; i < 54; i++) {
          const f = i / 53;
          ctx.beginPath();
          for (let x = 0; x <= w + 6; x += 6) {
            const u = x / w;
            const curve = bend(u * 6.2 - 1.2, f * 1.65, 2.9 + band * 4.6);
            const twist = sin(u * 7.5 + band * 1.5 + .3);
            const y = h * .825 + scale * (.49 * curve + .20 * (f - .5) * twist + .09 * band);
            ctx.lineTo(x, y);
          }
          ctx.lineWidth = .85;
          ctx.globalAlpha = (.04 + .23 * exp(-((f - .34) ** 2) / .06)) * (band ? .82 : 1);
          ctx.strokeStyle = i % 3 === 0 || band ? '#ffffff' : ink;
          ctx.stroke();
        }
      }
    }
  }
  field.dispatchEvent(new Event('paint'));
}

let refresh;
function invalidate() {
  cancelAnimationFrame(refresh);
  refresh = requestAnimationFrame(drawField);
}

export function initMotion() {
  root.dataset.glassMode ||= 'liquid';
  applyTheme();
  systemDark.addEventListener('change', () => {
    if (root.dataset.preference === 'system') applyTheme();
  });
  drawField();
  window.addEventListener('resize', invalidate);
  quiet.addEventListener('change', invalidate);
  new MutationObserver(invalidate).observe(root, { attributes: true, attributeFilter: ['data-glass-mode', 'data-theme'] });
  const shell = document.getElementById('shell');
  const layout = new MutationObserver(invalidate);
  layout.observe(shell, { attributes: true, attributeFilter: ['class'] });
  for (const id of ['home-layout', 'inspector']) layout.observe(document.getElementById(id), {
    attributes: true, attributeFilter: ['hidden'],
  });
  const launch = document.getElementById('launch');
  const mark = document.querySelector('.hero-mark');
  const image = launch.querySelector('img');
  let flight;
  function placeMark() {
    const box = mark.getBoundingClientRect();
    if (!box.width || still.matches) return finish();
    // WebView2 can cache initial CSS variable values on the compositor.
    // Give it an explicit trajectory, measured after the sidebar is in place.
    const x = box.left + box.width / 2 - innerWidth / 2;
    const y = box.top + box.height / 2 - innerHeight / 2;
    const easing = 'cubic-bezier(.2,.7,.16,1)';
    const frames = [
      { opacity: 0, transform: 'translateY(16px) scale(.55) rotate(-20deg)', easing },
      { offset: .40, opacity: 1, transform: 'translateY(-6px) scale(1.03) rotate(1deg)', easing },
      { offset: .55, opacity: 1, transform: 'translateY(0) scale(1)', easing: 'cubic-bezier(.38,0,.16,1)' },
      { opacity: 1, transform: `translate(${x}px,${y}px) scale(${box.width / image.width})` },
    ];
    if (flight) flight.effect.setKeyframes(frames);
    else {
      flight = image.animate(frames, { duration: 1120, fill: 'both' });
      const start = launch.getAnimations().find(a => a.animationName === 'unveil')?.startTime;
      if (start != null) flight.startTime = start;
    }
    launch.classList.add('landing');
  }
  function finish() {
    clearTimeout(deadline);
    launch.remove();
    window.removeEventListener('resize', placeMark);
    window.removeEventListener('keydown', finish);
    window.removeEventListener('pointerdown', finish);
    still.removeEventListener('change', finish);
  }
  const deadline = setTimeout(finish, 1320);
  launch.addEventListener('animationend', e => { if (e.animationName === 'unveil') finish(); });
  window.addEventListener('resize', placeMark);
  window.addEventListener('keydown', finish);
  window.addEventListener('pointerdown', finish);
  still.addEventListener('change', finish);
  placeMark();
}

// A short, upward sweep with the fast start and long easing tail of the reference.
let sweep;
export function wave() {
  sweep?.cancel();
  if (still.matches || solid()) return;
  sweep = document.getElementById('wave').animate([
    { transform: 'translateY(72vh)', opacity: 0, easing: 'ease-out' },
    { transform: 'translateY(49vh)', opacity: 1, offset: .09, easing: 'cubic-bezier(.18,.72,.23,1)' },
    { transform: 'translateY(-47vh)', opacity: .83, offset: .65, easing: 'ease-out' },
    { transform: 'translateY(-73vh)', opacity: 0 },
  ], { duration: 1140 });
}

const patterns = {
  ember: ['流火', '#ff5836'], pulse: ['涟漪', '#429dff'],
  star: ['星芒', '#ffb536'], swing: ['弧光', '#c297ff'],
  orbit: ['环行', '#68bbff'], scan: ['扫描', '#ff9d35'],
  helix: ['螺旋', '#aa8cff'], rain: ['流星', '#ff9caa'],
};
let pattern = 'ember';
try {
  const saved = localStorage.getItem('spina.pattern');
  if (Object.hasOwn(patterns, saved)) pattern = saved;
} catch {}

// Expand React Bits Lattice Loader's per-cell delays to a 9x9 field. These
// travelling peaks use fractional offsets so that a dot can cross between cells.
function energy(type, x, y, elapsed) {
  const a = elapsed * PI * 1.15, d = hypot(x, y);
  const peak = v => exp(-v * v);
  switch (type) {
    case 'ember': return peak(hypot(x - 3 * sin(a), y - 2.9 * cos(1.53 * a)) / 1.3)
      + .53 * peak(hypot(x - 2.6 * sin(a - .43), y - 2.8 * cos(1.53 * a - .75)) / 1.8)
      + .48 * peak(hypot(x + 3.1 * cos(.82 * a), y + 3.1 * sin(a * 1.3)) / 1.5);
    case 'pulse': return peak((d - 2.05 + 1.95 * cos(a)) / .82) * (.8 + .2 * sin(a + x));
    case 'star': return peak((d - 1.6 + 1.5 * cos(a * 1.2)) / .74) * (.77 + .23 * cos(4 * Math.atan2(y, x) + a * 2));
    case 'swing': return peak((y - 3.1 * cos(a + x * .33)) / .9) * (.8 + .25 * cos(x * 1.6 + a));
    case 'orbit': {
      const phase = ((Math.atan2(y, x) / (PI * 2) - elapsed * .71) % 1 + 1) % 1;
      return peak((Math.max(abs(x), abs(y)) - 3.75) / .6) * exp(-phase * 6);
    }
    case 'scan': return peak((x - 3.7 * sin(a)) / 1.05) * (.6 + .42 * cos(y * .6)) + .65 * peak(y / .84) * peak((x - 3.6 * sin(a - 1)) / 1.8);
    case 'helix': return peak((x - 3.7 * sin(a + y * .5)) / .75) * (.65 + .35 * cos(a + y * .5));
    case 'rain': return peak((y - (((elapsed * 6 + (x + 4) * 4.8) % 13) - 5)) / 1.25) * (.69 + .32 * cos(x * 1.8));
  }
}

// Shiny Text's smooth falloff in a reusable gradient. Animate the position in
// CSS instead of reconstructing a gradient or changing the accessible text.
function sheen(color) {
  const stops = [];
  for (const side of [-1, 1]) {
    for (const f of [0, .2, .4, .6, .8, 1]) {
      const amount = f * f * (3 - 2 * f);
      stops.push([50 + side * (14 - f * 12), 'color-mix(in srgb, #afb3bc, ' + color + ' ' + amount * 100 + '%)']);
    }
  }
  return 'linear-gradient(110deg,' + stops.sort((a,b) => a[0]-b[0]).map(([at, c]) => c + ' ' + at + '%').join(',') + ')';
}

class DotMatrix extends HTMLElement {
  connectedCallback() {
    const canvas = this.querySelector('canvas');
    const ctx = canvas.getContext('2d');
    const type = this.dataset.pattern;
    const color = patterns[type][1];
    const start = performance.now();
    let last = -Infinity;
    const tick = now => {
      if (!this.isConnected) return;
      if (now - last > 15) {
        last = now;
        ctx.clearRect(0, 0, 108, 108);
        for (let y = -4; y <= 4; y++) for (let x = -4; x <= 4; x++) {
          const power = Math.min(1, energy(type, x, y, (now - start) / 1000 + .38));
          ctx.beginPath();
          ctx.arc(x * 12 + 54, y * 12 + 54, 4.55 + power * .62, 0, PI * 2);
          ctx.fillStyle = color;
          ctx.globalAlpha = .12 + Math.min(.88, power * 1.42);
          ctx.shadowBlur = power * 12;
          ctx.shadowColor = color;
          ctx.fill();
          if (power > .55) {
            ctx.globalAlpha = (power - .55) * 2.15;
            ctx.fillStyle = 'white';
            ctx.fill();
          }
        }
      }
      if (!still.matches) this.frame = requestAnimationFrame(tick);
    };
    const watch = new IntersectionObserver(([entry]) => {
      if (watch !== this.watch) return;
      cancelAnimationFrame(this.frame);
      if (entry.isIntersecting) tick(performance.now());
    });
    this.watch = watch;
    watch.observe(this);
  }
  disconnectedCallback() {
    cancelAnimationFrame(this.frame);
    this.watch?.disconnect();
    this.watch = null;
  }
}
customElements.define('dot-matrix', DotMatrix);

export function progress(text, type = pattern) {
  const chip = el('dot-matrix', 'thinking');
  chip.dataset.pattern = type;
  chip.setAttribute('role', 'status');
  const grid = el('canvas');
  grid.width = grid.height = 108;
  grid.setAttribute('aria-hidden', 'true');
  const label = el('span', '', text);
  label.style.backgroundImage = sheen('color-mix(in srgb, white 80%, ' + patterns[type][1] + ')');
  chip.append(grid, label);
  return chip;
}

// The picker uses static thumbnails. Only a pending answer runs the animation.
function patternIcon(type) {
  const canvas = el('canvas', 'pattern-sample');
  canvas.width = canvas.height = 84;
  canvas.setAttribute('aria-hidden', 'true');
  const ctx = canvas.getContext('2d');
  const color = patterns[type][1];
  for (let y = -4; y <= 4; y++) for (let x = -4; x <= 4; x++) {
    const power = Math.min(1, energy(type, x, y, .53));
    ctx.beginPath();
    ctx.arc(42 + x * 7.5, 42 + y * 7.5, 2.28 + power * 1.2, 0, PI * 2);
    ctx.globalAlpha = .23 + power * .77;
    ctx.fillStyle = power > .92 ? '#fff' : color;
    ctx.shadowBlur = 8 * power;
    ctx.shadowColor = color;
    ctx.fill();
  }
  return canvas;
}

export function appearanceControls(container) {
  function preference(key, value) {
    try { localStorage.setItem('spina.' + key, value); }
    catch { /* The preference still works for this window. */ }
  }
  function choices(key, title, options) {
    const row = el('div', 'sv-setting');
    const group = el('div', 'appearance-choices');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', title);
    for (const [value, label] of Object.entries(options)) {
      const b = action(label, () => {
        root.dataset[key] = value;
        preference(key === 'preference' ? 'theme' : key, value);
        if (key === 'preference') applyTheme();
        for (const option of group.children) option.setAttribute('aria-pressed', String(option === b));
        if (key === 'wave') wave();
      }, '');
      b.dataset.value = value;
      b.setAttribute('aria-pressed', String((root.dataset[key] || Object.keys(options)[0]) === value));
      group.append(b);
    }
    row.append(el('strong', '', title), group);
    container.append(row);
  }
  choices('preference', '主题', { light: '浅色', dark: '深色', system: '跟随系统' });
  choices('glassMode', '界面材质', { liquid: '液态玻璃', frost: '柔和磨砂', solid: '实色' });
  choices('wave', '提问时的光效', { aurora: '极光', halo: '暖金' });
  const row = el('div', 'sv-setting matrix-choice');
  const select = el('select');
  select.setAttribute('aria-label', '思考动效');
  for (const [key, [text]] of Object.entries(patterns)) select.add(new Option(text, key));
  select.value = pattern;
  select.onchange = () => {
    pattern = select.value;
    preference('pattern', pattern);
  };
  row.append(el('strong', '', '思考动效'), select);
  bindPicker(select, '思考动效', { icon: patternIcon });
  container.append(row);
}
