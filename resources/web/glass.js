// Native DOM adapter for bilalgursen/liquid-glass. All views share the upstream
// WebGL2 renderer. Canvas and DOM text are separate so only the backdrop bends.
import { getGlassEngine, stepSpring, SPRINGS } from './vendor/engine.js';
import { drawDom } from './vendor/dom-snapshot.js';

const root = document.documentElement;
const field = document.getElementById('optical-field');
const opaque = matchMedia('(prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)');
const hosts = [...document.querySelectorAll('[data-glass]')];
const views = new Map();
let engine;

// Tint coverage, blur radius, bevel lighting. Reading and popup surfaces
// suppress high frequencies more than the moving controls do.
const materials = {
  panel: [.39, 8, .53],
  composer: [.49, 6.5, .72],
  menu: [.55, 12, .68],
  track: [.25, 2.5, .68],
  control: [.26, 1.85, .88],
  ask: [.19, 1.40, 1.06],
};
function invalidate(host) {
  const view = views.get(host);
  if (!view) return;
  view.dirty = view.repaint = true;
  engine.wake();
}
function invalidateAll() {
  for (const host of views.keys()) invalidate(host);
}

function mount(host) {
  const kind = host.dataset.glass;
  const [tint, blur, strength] = materials[kind];
  const ask = kind === 'ask';
  const button = kind === 'control' || ask;
  const mirror = button || kind === 'composer' || kind === 'menu';
  const canvas = document.createElement('canvas');
  canvas.className = 'glass-lens';
  canvas.setAttribute('aria-hidden', 'true');
  host.prepend(canvas);
  const scale = { x: 1, v: 0 };
  const glint = { x: .18, v: 0 };
  let aim = glint.x;
  let over = false, pressed = false;
  const view = {
    canvas, ctx: canvas.getContext('2d'), visible: false, dirty: true,
    button, choices: kind === 'menu', pull: button, grow: 1,
    step(dt, reduced) {
      if (!button || !view.visible || reduced) {
        if (!view.visible) over = pressed = false;
        scale.x = view.grow = 1;
        scale.v = 0;
        return false;
      }
      const target = pressed || view.held ? .978 : over ? 1.025 : 1;
      const moving = stepSpring(scale, target, SPRINGS.press, dt);
      view.grow = scale.x;
      if (!ask) return moving;
      const shift = stepSpring(glint, over ? aim : .18, { omega: 24, zeta: .9 }, dt);
      const center = (100 * glint.x).toFixed(1) + '%';
      if (host.style.getPropertyValue('--glint') !== center) host.style.setProperty('--glint', center);
      return moving || shift;
    },
    lens() {
      const box = host.getBoundingClientRect();
      const w = host.offsetWidth, h = host.offsetHeight;
      if (!w || !h) return null;
      const dark = root.dataset.theme === 'dark';
      const radius = Math.min(w / 2, h / 2, parseFloat(getComputedStyle(host).borderTopLeftRadius));
      const unit = Math.min(56, h) / 120;
      // Sample the final layout while the menu scales around its opener and
      // the editor opens upwards. Transformed bounds would leave a stale crop.
      const left = kind === 'menu' ? host.offsetLeft : box.left + (box.width - w) / 2;
      const top = kind === 'menu' ? host.offsetTop : ask || kind === 'composer' ? box.bottom - h : box.top;
      const contact = Math.min(1, Math.max(0, (view.grow - 1) / .025));
      let behind;
      if (kind === 'menu') behind = document.getElementById(host.id === 'topic-menu' ? 'sidebar' :
        host.id === 'model-menu' ? 'home-layout' : 'secondary');
      else if ((kind === 'composer' || ask) && !host.closest('.start')) {
        behind = document.querySelector('.mode-pane:not([inert])');
      } else if (host.id === 'inspector' && matchMedia('(max-width:1160px)').matches) {
        behind = document.getElementById('stage-deck');
      }
      // The mirror looks outside the control. The centre samples the same scene
      // in place, without refraction ever touching the label or shortcut text.
      function sample(ctx, reach = 0) {
        const parallax = ask && !reach ? (glint.x - .5) * 14 * contact : 0;
        ctx.drawImage(field, -left + parallax, -top, innerWidth, innerHeight);
        if (!behind) return;
        ctx.save();
        drawDom(ctx, behind, {
          origin: { left, top },
          region: { left: left - reach, top: top - reach, right: left + w + reach, bottom: top + h + reach },
          skip: el => el === host || el.matches('input,textarea,select,video,svg,canvas'),
          cacheKey: root.dataset.theme,
        });
        ctx.restore();
        // Keep text sliding underneath readable above the lens, softened within it.
        if (!reach && (ask || kind === 'composer')) {
          ctx.save();
          ctx.globalAlpha = ask ? .74 : .53;
          ctx.drawImage(field, -left + parallax, -top, innerWidth, innerHeight);
          ctx.restore();
        }
      }
      return {
        left: 0, top: 0, width: w, height: h, cx: w/2, cy: h/2, hx: w/2, hy: h/2, radius,
        unit, bodyX: 0, bevel: Math.min(ask ? 59 : 47, radius / unit * 1.14),
        screenX: left + w/2, screenY: top + h/2, scale: box.width / w,
        shadow: 0, shadowSoftness: 24, shadowOffset: 12, strength,
        surface: dark ? [.065, .08, .12] : [.96, .98, 1],
        color: dark ? (ask ? [.115, .16, .245] : [.18, .215, .295]) : kind === 'track' ? [.78, .84, .91] : [1, 1, 1],
        border: [1, 1, 1], borderAlpha: dark ? .085 : .46, borderWidth: .8,
        cursorLight: button || kind === 'composer' || kind === 'menu', pointerLight: button,
        tune: {
          saturation: ask ? 1.17 : 1.27, inner: dark ? .86 : .72, fresnel: 1.1, rim: ask ? 1.16 : 1,
          rimWidth: ask ? 1.12 : .96, caustic: dark ? 1.26 : 1, reflection: .83,
          mirror: ask ? 1.18 : kind === 'menu' ? .7 : .92,
        },
        reflection: mirror ? { height: h, paint: sample } : undefined,
        refraction: {
          paint(back) { sample(back); },
          frost: tint + (ask ? (dark ? .11 : .24) : dark ? .035 : 0) - .04 * contact,
          blur: blur * (1 - .19 * contact), blurMix: 1,
          bezel: {
            depth: ask ? 16 : Math.min(18, h * .33),
            bend: (ask ? 22 : button ? 15 : 24) + contact * 5,
            zoom: (ask ? 1.045 : 1.012) + contact * .027, split: ask ? .092 : .055,
            shine: dark ? (ask ? .60 : .41) : .86,
          },
        },
      };
    },
    drawn() { if (!host.hasAttribute('data-glass-ready')) host.setAttribute('data-glass-ready', ''); },
    lost() {
      host.removeAttribute('data-glass-ready');
      if (ask) host.style.removeProperty('--glint');
    },
  };
  if (button) {
    const update = e => {
      if (e.type === 'pointerenter') over = true;
      if (e.type === 'pointerdown') pressed = true;
      if (e.type === 'pointercancel' || e.type === 'pointerleave') over = pressed = false;
      if (e.type === 'pointerup') pressed = false;
      engine.wake();
    };
    for (const event of ['pointerenter','pointerleave','pointerdown','pointerup','pointercancel'])
      host.addEventListener(event, update, { signal: events.signal });
    if (ask) host.addEventListener('pointermove', e => {
      const box = host.getBoundingClientRect();
      if (box.width) aim = Math.min(.97, Math.max(.03, (e.clientX - box.left) / box.width));
      engine.wake();
    }, { passive: true, signal: events.signal });
  }
  views.set(host, view);
  engine.add(view);
  visibility.observe(host);
  size.observe(host);
}

const size = new ResizeObserver(entries => {
  for (const { target } of entries) invalidate(target);
});
const visibility = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    const view = views.get(target);
    if (!view) continue;
    view.visible = isIntersecting;
    if (isIntersecting) invalidate(target);
  }
});
let events;
async function sync() {
  if (root.dataset.glassMode !== 'liquid' || opaque.matches) {
    events?.abort();
    visibility.disconnect();
    size.disconnect();
    for (const view of views.values()) {
      engine.remove(view);
      view.lost();
      view.canvas.remove();
    }
    views.clear();
    return;
  }
  if (views.size) return;
  try { engine = await getGlassEngine(); } catch { return; }
  if (!engine || views.size || root.dataset.glassMode !== 'liquid' || opaque.matches) return;
  events = new AbortController();
  for (const host of hosts) mount(host);
}
field.addEventListener('paint', invalidateAll);
document.addEventListener('scroll', e => {
  if (e.target.matches?.('.stage-scroll,.home-layout')) {
    for (const id of ['composer', 'ask-bar', 'inspector']) invalidate(document.getElementById(id));
  }
}, { passive: true, capture: true });
new MutationObserver(sync).observe(root, { attributes: true, attributeFilter: ['data-glass-mode'] });
new MutationObserver(invalidateAll).observe(document.getElementById('shell'),
  { attributes: true, subtree: true, attributeFilter: ['hidden', 'data-mode', 'inert'] });
opaque.addEventListener('change', sync);
window.addEventListener('resize', invalidateAll, { passive: true });
requestAnimationFrame(() => requestAnimationFrame(sync));
