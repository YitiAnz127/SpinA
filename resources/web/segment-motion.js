import { stepSpring } from './vendor/engine.js';

// Carry velocity across rapid changes of direction.
const travel = { omega: 25, zeta: .82 };

export function attachSegmentMotion(container) {
  const lens = container.querySelector(':scope > .mode-lens');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const center = { x: 0, v: 0 };
  const width = { x: 0, v: 0 };
  let targetCenter = 0;
  let targetWidth = 0;
  let frame = 0;
  let lastTime = 0;
  let pressed = null;

  function paint() {
    if (!targetWidth) return;
    const stretch = Math.min(0.15, Math.abs(center.v) / targetWidth * 0.019);
    const compress = pressed?.button.getAttribute('aria-pressed') === 'true' && !reduced.matches;
    const sx = width.x / targetWidth * (1 + stretch) * (compress ? 0.97 : 1);
    const sy = (1 - stretch * 0.65) * (compress ? 0.94 : 1);
    const left = center.x - targetWidth / 2;
    lens.style.transform = `translate3d(${left}px, 0, 0) scale(${sx}, ${sy})`;
  }

  function settle() {
    cancelAnimationFrame(frame);
    frame = 0;
    center.x = targetCenter;
    width.x = targetWidth;
    center.v = width.v = 0;
    paint();
  }

  function tick(now) {
    const dt = Math.max(0, now - lastTime) / 1000;
    lastTime = now;
    stepSpring(center, targetCenter, travel, dt);
    stepSpring(width, targetWidth, travel, dt);
    if (Math.abs(center.x - targetCenter) + Math.abs(width.x - targetWidth) < 0.05 &&
        Math.abs(center.v) + Math.abs(width.v) < 0.8) {
      settle();
      return;
    }
    paint();
    frame = requestAnimationFrame(tick);
  }

  function update() {
    const selected = container.querySelector('button[aria-pressed="true"]');
    // Read untransformed layout only on selection and resize, never during tick().
    const nextWidth = selected?.offsetWidth ?? 0;
    const nextCenter = nextWidth ? selected.offsetLeft + nextWidth / 2 : 0;
    const firstLayout = !targetWidth;
    targetCenter = nextCenter;
    if (targetWidth !== nextWidth) {
      targetWidth = nextWidth;
      lens.style.width = `${nextWidth}px`;
      lens.style.visibility = nextWidth ? '' : 'hidden';
      if (frame) paint();
    }
    if (firstLayout || !targetWidth || reduced.matches) {
      settle();
    } else if (!frame && (center.x !== targetCenter || width.x !== targetWidth)) {
      lastTime = performance.now();
      paint();
      frame = requestAnimationFrame(tick);
    }
  }

  function release(event) {
    if (!pressed || (event.pointerId != null && event.pointerId !== pressed.id)) return;
    pressed.button.removeAttribute('data-segment-pressed');
    pressed = null;
    paint();
  }
  container.addEventListener('pointerdown', event => {
    const button = event.target.closest('button');
    if (!button || button.disabled || !event.isPrimary || event.button !== 0) return;
    pressed = { button, id: event.pointerId };
    button.setAttribute('data-segment-pressed', '');
    paint();
  });
  container.addEventListener('pointerleave', release);
  window.addEventListener('pointerup', release);
  window.addEventListener('pointercancel', release);
  window.addEventListener('blur', release);
  reduced.addEventListener('change', update);
  const observer = new ResizeObserver(update);
  observer.observe(container);
  for (const button of container.querySelectorAll('button')) observer.observe(button);
  update();
  return update;
}
