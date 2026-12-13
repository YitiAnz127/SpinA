// React Bits Line Waves (David Haz, see vendor/NOTICES.txt). Sample the shader's
// bend at a fixed phase. Only repaint on layout/theme changes, not while reading.
export function bend(x, y, t) {
  const { sin } = Math;
  let w = .6 * sin(x * .55 + t * .4 + .6 * sin(y * .9 - t * .28));
  w += .21 * sin(x * 1.3 - t * .33 + y * .8 + 1.3);
  w += .12 * sin(y * 2.3 + x * .9 - t * .37 + .4);
  return w * .46;
}
