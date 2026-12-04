// Fractions are measured in the redacted crop: left→right or top→bottom.
export type Slider = {
  axis: 'horizontal' | 'vertical';
  handle: { x: number; y: number };
  start: number;
  end: number;
};

export function detectSlider(width: number, height: number, rgba: Uint8ClampedArray): Slider | undefined {
  if (
    width * height !== rgba.length / 4 ||
    Math.max(width, height) < 60 ||
    Math.min(width, height) < 12 ||
    Math.max(width, height) / Math.min(width, height) < 2 ||
    width * height > 300000
  )
    return;
  const horizontal = width > height,
    length = horizontal ? width : height,
    breadth = horizontal ? height : width;
  const n = width * height,
    hue = new Uint8Array(n),
    bins = new Uint32Array(4096);
  // Quantized colors provide a robust local background even after JPEG compression.
  for (let i = 0; i < n; i++) {
    const at = 4 * i,
      r = rgba[at]!,
      g = rgba[at + 1]!,
      b = rgba[at + 2]!;
    const bin = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    bins[bin] = bins[bin]! + 1;
    const hi = Math.max(r, g, b),
      chroma = hi - Math.min(r, g, b);
    hue[i] = Number(chroma > 54 && chroma > hi * 0.5);
  }
  let background = 0;
  for (let i = 1; i < bins.length; i++) if (bins[i]! > bins[background]!) background = i;
  if (bins[background]! < n * 0.16) return;
  const bg = [(background >> 8) * 16 + 8, ((background >> 4) & 15) * 16 + 8, (background & 15) * 16 + 8];
  const ink = (along: number, cross: number) => {
    if (cross < 0 || cross >= breadth || along < 0 || along >= length) return false;
    const i = 4 * (horizontal ? cross * width + along : along * width + cross);
    return Math.max(...bg.map((v, k) => Math.abs(rgba[i + k]! - v))) > 36;
  };
  const stack = new Int32Array(n);
  const matches: Slider[] = [];
  for (let i = 0; i < n; i++) {
    if (!hue[i]) continue;
    let tail = 1,
      head = 0,
      l = width,
      r = 0,
      t = height,
      b = 0;
    stack[0] = i;
    hue[i] = 0;
    const add = (j: number) => {
      if (hue[j]) {
        hue[j] = 0;
        stack[tail++] = j;
      }
    };
    while (head < tail) {
      const j = stack[head++]!,
        x = j % width,
        y = Math.floor(j / width);
      l = Math.min(l, x);
      r = Math.max(r, x);
      t = Math.min(t, y);
      b = Math.max(b, y);
      if (x) add(j - 1);
      if (x + 1 < width) add(j + 1);
      if (y) add(j - width);
      if (y + 1 < height) add(j + width);
    }
    const w = r - l + 1,
      h = b - t + 1;
    if (
      Math.min(w, h) < Math.max(5, breadth * 0.06) ||
      Math.max(w, h) > breadth * 0.68 ||
      Math.min(w, h) / Math.max(w, h) < 0.61 ||
      tail / (w * h) < 0.48
    )
      continue;
    const x = (l + r) / 2,
      y = (t + b) / 2,
      mid = Math.round(horizontal ? x : y),
      cross = Math.round(horizontal ? y : x);
    let left = mid,
      right = mid;
    while (left > 0 && ink(left - 1, cross)) left--;
    while (right + 1 < length && ink(right + 1, cross)) right++;
    if (right - left < length * 0.48 || right - left < 4 * Math.max(w, h)) continue;
    const radius = (horizontal ? h : w) / 2;
    const edge = Math.ceil(radius + 3);
    let covered = 0,
      samples = 0;
    for (let a = left; a <= right; a++) {
      if (Math.abs(a - mid) < Math.max(w, h)) continue;
      if (ink(a, cross - edge) || ink(a, cross + edge)) covered++;
      samples++;
    }
    if (!samples || covered / samples > 0.28) continue;
    // At an endpoint the handle hides the last few rail pixels; use its center.
    if (mid - left <= (horizontal ? w : h) / 2 + 2) left = mid;
    if (right - mid <= (horizontal ? w : h) / 2 + 2) right = mid;
    matches.push({
      axis: horizontal ? 'horizontal' : 'vertical',
      handle: { x: x / width, y: y / height },
      start: left / length,
      end: right / length,
    });
    if (matches.length > 1) return;
  }
  return matches[0];
}
