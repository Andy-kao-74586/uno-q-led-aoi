'use strict';

// Shared by the browser worker and the offline regression checks.
const COLS = 13;
const ROWS = 8;
const N = COLS * ROWS;
const MIN_LOCATED = 72;
const MIN_PITCH = 6;
const MIN_TEST_LIGHTS = 60;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const col = i => i % COLS;
const row = i => Math.floor(i / COLS);

function quantile(values, q) {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.round((sorted.length - 1) * q)];
}

function integral(image, w, h) {
  const step = w + 1;
  const sum = new Float64Array(step * (h + 1));
  for (let y = 0; y < h; y++) {
    let running = 0;
    for (let x = 0; x < w; x++) {
      running += image[y * w + x];
      sum[(y + 1) * step + x + 1] = running + sum[y * step + x + 1];
    }
  }
  return sum;
}

function blobCenters(image, w, h) {
  const integralImage = integral(image, w, h);
  const step = w + 1;
  const response = new Float32Array(w * h);
  function box(x, y, r) {
    const top = (y - r) * step;
    const bottom = (y + r + 1) * step;
    return integralImage[bottom + x + r + 1] - integralImage[bottom + x - r]
      - integralImage[top + x + r + 1] + integralImage[top + x - r];
  }
  for (let y = 8; y < h - 8; y++) {
    for (let x = 8; x < w - 8; x++) {
      const small = box(x, y, 1);
      const large = box(x, y, 2);
      response[y * w + x] = Math.max(
        small / 9 - (box(x, y, 3) - small) / 40,
        small / 9 - (box(x, y, 4) - small) / 72,
        large / 25 - (box(x, y, 8) - large) / 264
      );
    }
  }

  const offsets = [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1];
  const maxima = [];
  for (let y = 8; y < h - 8; y++) {
    for (let x = 8; x < w - 8; x++) {
      const i = y * w + x;
      const peak = response[i];
      if (peak >= 7 && offsets.every(d => d < 0 ? peak > response[i + d] : peak >= response[i + d])) {
        maxima.push({x, y, peak});
      }
    }
  }
  maxima.sort((a, b) => b.peak - a.peak);

  // Grow each peak's connected component at its own contrast threshold.
  // This keeps dim LEDs detectable even alongside brighter ones.
  const blobs = [];
  for (const seed of maxima.slice(0, 1200)) {
    if (blobs.length >= 270) break;
    if (blobs.some(p => distance(p, seed) < 4)) continue;
    const cut = Math.max(4, seed.peak * .56);
    const start = seed.y * w + seed.x;
    const queue = [start];
    const seen = new Set(queue);
    let weight = 0;
    let sumX = 0;
    let sumY = 0;
    let xMin = seed.x, xMax = seed.x, yMin = seed.y, yMax = seed.y;
    for (let j = 0; j < queue.length && queue.length <= 105; j++) {
      const cell = queue[j];
      const x = cell % w;
      const y = Math.floor(cell / w);
      const v = response[cell] - cut + 1;
      weight += v;
      sumX += x * v;
      sumY += y * v;
      xMin = Math.min(xMin, x);
      xMax = Math.max(xMax, x);
      yMin = Math.min(yMin, y);
      yMax = Math.max(yMax, y);
      for (const d of offsets) {
        const next = cell + d;
        if (!seen.has(next) && response[next] >= cut) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    const wide = xMax - xMin + 1;
    const tall = yMax - yMin + 1;
    if (queue.length < 2 || queue.length > 105 || Math.max(wide, tall) > 2.8 * Math.min(wide, tall)) {
      continue;
    }
    blobs.push({x: sumX / weight, y: sumY / weight, peak: seed.peak});
  }
  return blobs;
}

function solve(matrix) {
  for (let k = 0; k < 8; k++) {
    let pivot = k;
    for (let i = k + 1; i < 8; i++) {
      if (Math.abs(matrix[i][k]) > Math.abs(matrix[pivot][k])) pivot = i;
    }
    if (Math.abs(matrix[pivot][k]) < 1e-9) return null;
    [matrix[k], matrix[pivot]] = [matrix[pivot], matrix[k]];
    const divisor = matrix[k][k];
    for (let j = k; j <= 8; j++) matrix[k][j] /= divisor;
    for (let i = 0; i < 8; i++) {
      if (i === k) continue;
      const factor = matrix[i][k];
      for (let j = k; j <= 8; j++) matrix[i][j] -= factor * matrix[k][j];
    }
  }
  return matrix.map(r => r[8]);
}

function fitHomography(samples, scale) {
  const normal = Array.from({length: 8}, () => new Float64Array(9));
  for (const {u, v, x, y} of samples) {
    const sx = x / scale;
    const sy = y / scale;
    const s = u / 12;
    const t = v / 12;
    const equations = [[s, t, 1, 0, 0, 0, -s * sx, -t * sx, sx],
                       [0, 0, 0, s, t, 1, -s * sy, -t * sy, sy]];
    for (const equation of equations) {
      for (let j = 0; j < 8; j++) {
        if (equation[j] === 0) continue;
        for (let k = 0; k <= 8; k++) normal[j][k] += equation[j] * equation[k];
      }
    }
  }
  const h = solve(normal);
  if (!h) return null;
  return [h[0] * scale / 12, h[1] * scale / 12, h[2] * scale,
          h[3] * scale / 12, h[4] * scale / 12, h[5] * scale, h[6] / 12, h[7] / 12];
}

function project(h, u, v) {
  const denominator = 1 + h[6] * u + h[7] * v;
  if (denominator <= .22) return null;
  return {x: (h[0] * u + h[1] * v + h[2]) / denominator,
          y: (h[3] * u + h[4] * v + h[5]) / denominator};
}

function unproject(h, x, y) {
  const a = h[0] - x * h[6], b = h[1] - x * h[7];
  const c = h[3] - y * h[6], d = h[4] - y * h[7];
  const determinant = a * d - b * c;
  if (Math.abs(determinant) < 1e-7) return null;
  return {u: ((x - h[2]) * d - (y - h[5]) * b) / determinant,
          v: (a * (y - h[5]) - c * (x - h[2])) / determinant};
}

function latticeAssignments(blobs, h, radius, tolerance) {
  const cells = new Map();
  for (const p of blobs) {
    const q = unproject(h, p.x, p.y);
    if (!q) continue;
    const u = Math.round(q.u), v = Math.round(q.v);
    const error = Math.hypot(q.u - u, q.v - v);
    if (Math.abs(u) > radius || Math.abs(v) > radius || error > tolerance) continue;
    const key = (v + 16) * 33 + u + 16;
    const previous = cells.get(key);
    if (!previous || error < previous.error) cells.set(key, {...p, u, v, error});
  }
  return cells;
}

function candidateAxes(origin, blobs) {
  const nearby = blobs.map(p => ({x: p.x - origin.x, y: p.y - origin.y, length: distance(p, origin)}))
    .filter(p => p.length >= MIN_PITCH - .5).sort((a, b) => a.length - b.length).slice(0, 10);
  const axes = [];
  for (const a of nearby) {
    for (const b of nearby) {
      const cross = a.x * b.y - a.y * b.x;
      if (cross < .54 * a.length * b.length || Math.max(a.length, b.length) > 2.1 * Math.min(a.length, b.length)) {
        continue;
      }
      const closure = Math.min(...nearby.map(p => Math.hypot(p.x - a.x - b.x, p.y - a.y - b.y)));
      const relative = closure / Math.min(a.length, b.length);
      if (relative > .48) continue;
      axes.push({h: [a.x, b.x, origin.x, a.y, b.y, origin.y, 0, 0],
                 score: a.length + b.length + 1.2 * closure});
    }
  }
  return axes.sort((a, b) => a.score - b.score).slice(0, 5);
}

function growLattice(blobs, h, scale) {
  // Refit from the seed's neighbourhood before extrapolating across the grid.
  for (const [radius, tolerance, minimum] of [[2, .36, 7], [4, .39, 13], [8, .38, 29]]) {
    const cells = latticeAssignments(blobs, h, radius, tolerance);
    if (cells.size < minimum) return null;
    h = fitHomography(cells.values(), scale);
    if (!h) return null;
  }
  const cells = latticeAssignments(blobs, h, 14, .32);
  return cells.size >= MIN_LOCATED ? cells : null;
}

function coveredEdges(matches) {
  const edges = [0, 0, 0, 0];
  matches.forEach((p, i) => {
    if (!p) return;
    if (row(i) === 0) edges[0]++;
    if (row(i) === ROWS - 1) edges[1]++;
    if (col(i) === 0) edges[2]++;
    if (col(i) === COLS - 1) edges[3]++;
  });
  return edges.every((v, i) => v >= (i < 2 ? 4 : 3));
}

function geometry(h, w, height) {
  const points = Array.from({length: N}, (_, i) => project(h, col(i), row(i)));
  if (points.some(p => !p || !Number.isFinite(p.x) || !Number.isFinite(p.y))) return null;
  let minPitch = Infinity;
  let maxPitch = 0;
  for (let i = 0; i < N; i++) {
    const p = points[i];
    const xNear = points[i + (col(i) < COLS - 1 ? 1 : -1)];
    const yNear = points[i + (row(i) < ROWS - 1 ? COLS : -COLS)];
    const pitchX = distance(p, xNear);
    const pitchY = distance(p, yNear);
    const cross = Math.abs((xNear.x - p.x) * (yNear.y - p.y) - (yNear.x - p.x) * (xNear.y - p.y));
    const pitch = Math.min(pitchX, pitchY);
    const margin = Math.max(8, pitch * .48);
    if (cross < .52 * pitchX * pitchY || p.x < margin || p.y < margin || p.x >= w - margin || p.y >= height - margin) {
      return null;
    }
    if (col(i) > 0) p.pitch = Math.min(pitch, distance(p, points[i - 1]));
    else p.pitch = pitch;
    if (row(i) > 0) p.pitch = Math.min(p.pitch, distance(p, points[i - COLS]));
    minPitch = Math.min(minPitch, p.pitch);
    maxPitch = Math.max(maxPitch, pitchX, pitchY);
  }
  if (minPitch < MIN_PITCH || maxPitch > 3.2 * minPitch) return null;
  return points;
}

function gridCandidates(cells, w, height, keep) {
  const list = [...cells.values()];
  const smallestU = Math.min(...list.map(p => p.u));
  const largestU = Math.max(...list.map(p => p.u));
  const smallestV = Math.min(...list.map(p => p.v));
  const largestV = Math.max(...list.map(p => p.v));
  for (const swap of [false, true]) {
    const spanU = (swap ? ROWS : COLS) - 1;
    const spanV = (swap ? COLS : ROWS) - 1;
    // Each extreme line must contain real observations, so only slide windows
    // whose edges can fall inside the observed lattice.
    for (let u0 = smallestU; u0 <= largestU - spanU; u0++) {
      for (let v0 = smallestV; v0 <= largestV - spanV; v0++) {
        const window = list.filter(p => p.u >= u0 && p.u <= u0 + spanU && p.v >= v0 && p.v <= v0 + spanV);
        if (window.length < MIN_LOCATED) continue;
        for (const flipX of [false, true]) {
          for (const flipY of [false, true]) {
            const matches = Array(N).fill(null);
            for (const p of window) {
              const foundX = swap ? p.v - v0 : p.u - u0;
              const foundY = swap ? p.u - u0 : p.v - v0;
              const u = flipX ? COLS - 1 - foundX : foundX;
              const v = flipY ? ROWS - 1 - foundY : foundY;
              matches[v * COLS + u] = {...p, u, v};
            }
            if (!coveredEdges(matches)) continue;
            const h = fitHomography(matches.filter(Boolean), Math.max(w, height));
            const points = h && geometry(h, w, height);
            if (!points) continue;
            let sumError = 0;
            let finalCount = 0;
            for (let i = 0; i < N; i++) {
              const p = points[i];
              const m = matches[i];
              const error = m && distance(p, m) / p.pitch;
              if (m && error <= .24) {
                finalCount++;
                sumError += error;
                points[i] = {...p, x: m.x, y: m.y, inferred: false};
              } else {
                matches[i] = null;
                p.inferred = true;
              }
            }
            if (finalCount < MIN_LOCATED || sumError / finalCount > .12 || !coveredEdges(matches)) continue;
            const score = finalCount - sumError * .3;
            keep({h, points, score, count: finalCount});
          }
        }
      }
    }
  }
}

function poseDifference(a, b) {
  return Math.max(...[0, COLS - 1, N - COLS, N - 1, 51].map(i => distance(a.points[i], b.points[i]) / a.points[i].pitch));
}

function flipGrid(model, flipX, flipY) {
  const [a, b, c, d, e, f, g, h] = model.h;
  const u = flipX ? COLS - 1 : 0, v = flipY ? ROWS - 1 : 0;
  const sx = flipX ? -1 : 1, sy = flipY ? -1 : 1;
  const z = 1 + g * u + h * v;
  return {
    ...model,
    h: [a * sx, b * sy, a * u + b * v + c, d * sx, e * sy, d * u + e * v + f, g * sx, h * sy].map(x => x / z),
    points: model.points.map((_, i) => model.points[(v + sy * row(i)) * COLS + u + sx * col(i)])
  };
}

function powerGreen(rgba, w, height, model) {
  // The front-side green power indicator has a fixed position relative to
  // the matrix (coordinates measured in LED pitches on the UNO Q layout).
  const expected = project(model.h, -14.4, -6.2);
  const near = project(model.h, -13.4, -6.2);
  if (!expected || !near) return 0;
  const radius = clamp(distance(expected, near) * 2.5, 8, 65);
  function green(x, y) {
    const i = 4 * (y * w + x);
    return rgba[i + 1] - Math.max(rgba[i], rgba[i + 2]);
  }
  let best = 0;
  for (let y = Math.max(5, Math.floor(expected.y - radius)); y < Math.min(height - 5, expected.y + radius); y++) {
    for (let x = Math.max(5, Math.floor(expected.x - radius)); x < Math.min(w - 5, expected.x + radius); x++) {
      const greenValue = green(x, y);
      if (greenValue < 26 || Math.hypot(expected.x - x, expected.y - y) > radius) continue;
      const peak = (greenValue + green(x - 1, y) + green(x + 1, y) + green(x, y - 1) + green(x, y + 1)) / 5;
      const background = (green(x - 5, y) + green(x + 5, y) + green(x, y - 5) + green(x, y + 5)) / 4;
      best = Math.max(best, Math.min(peak, peak - background));
    }
  }
  return best;
}

function alignOrientation(model, rgba, w, h, orientation) {
  const variants = [model, flipGrid(model, true, false), flipGrid(model, false, true), flipGrid(model, true, true)];
  if (orientation === 'auto') {
    const ranked = variants.map(candidate => ({model: candidate, green: powerGreen(rgba, w, h, candidate)}))
      .sort((a, b) => b.green - a.green);
    if (ranked[0].green < 23 || ranked[0].green - ranked[1].green < 11) {
      return {error: '已找到矩陣，請讓 USB-C 旁的綠色電源燈入鏡，或選擇板子方向。', orientationNeeded: true};
    }
    return ranked[0].model;
  }
  const sign = orientation === 'usb-right' ? -1 : 1;
  const oriented = variants.find(({points}) => {
    const first = points[0], across = points[COLS - 1], down = points[N - COLS];
    return sign * (across.x - first.x) >= distance(across, first) * .76 &&
      sign * (down.y - first.y) >= distance(down, first) * .76;
  });
  return oriented || {error: '手動方向需要橫放板子，請把 USB-C 端轉到所選的一側。', orientationNeeded: true};
}

function findGrid(image, w, h) {
  const blobs = blobCenters(image, w, h);
  if (blobs.length < MIN_LOCATED) {
    return {error: '清楚的光點不足。若光點黏成一片，請稍微拉遠；也請讓四邊完整入鏡。'};
  }
  const models = [];
  function keep(model) {
    const duplicate = models.findIndex(m => poseDifference(m, model) < .32);
    if (duplicate < 0) models.push(model);
    else if (model.score > models[duplicate].score) models[duplicate] = model;
  }
  // Interleave the strongest detections with detections from the rest of the
  // image, so a bright reflection cannot consume all seed locations.
  const stride = Math.max(1, Math.floor((blobs.length - 14) / 54));
  const seeds = blobs.filter((_, i) => i < 14 || (i - 14) % stride === 0).slice(0, 90);
  for (const seed of seeds) {
    for (const {h: initial} of candidateAxes(seed, blobs)) {
      const cells = growLattice(blobs, initial, Math.max(w, h));
      if (cells) gridCandidates(cells, w, h, keep);
    }
  }
  models.sort((a, b) => b.score - a.score);
  if (!models.length) {
    return {error: '尚未找到完整的 8 × 13 格線。請把矩陣正對鏡頭並避開反光。'};
  }
  const corners = [0, COLS - 1, N - COLS, N - 1];
  const best = models[0];
  const competitor = models.find(model => corners.some(i =>
    Math.min(...corners.map(j => distance(best.points[i], model.points[j]))) > best.points[i].pitch * .55));
  if (competitor && best.score - competitor.score < 8) {
    return {error: '找到多個可能的定位結果。請移除鏡面反射或其他矩陣。', ambiguous: true};
  }
  return best;
}

function resampleLuma(image, w, h, scale) {
  const width = Math.floor(w * scale), height = Math.floor(h * scale);
  const result = new Float32Array(width * height);
  const radius = .42 / scale;
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, Math.ceil(y / scale - radius));
    const y1 = Math.min(h - 1, Math.floor(y / scale + radius));
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, Math.ceil(x / scale - radius));
      const x1 = Math.min(w - 1, Math.floor(x / scale + radius));
      let sum = 0;
      for (let sy = y0; sy <= y1; sy++) {
        for (let sx = x0; sx <= x1; sx++) sum += image[sy * w + sx];
      }
      result[y * width + x] = sum / ((y1 - y0 + 1) * (x1 - x0 + 1));
    }
  }
  return {image: result, w: width, h: height};
}

function resizePose(model, ratio) {
  return {
    ...model,
    h: model.h.map((v, i) => i < 6 ? v * ratio : v),
    points: model.points.map(p => ({...p, x: p.x * ratio, y: p.y * ratio, pitch: p.pitch * ratio}))
  };
}

function separationCheck(image, w, h, model) {
  const differences = [], fractions = [];
  function intensity(x, y) {
    return image[clamp(Math.round(y), 0, h - 1) * w + clamp(Math.round(x), 0, w - 1)];
  }
  for (let i = 0; i < N; i++) {
    const p = model.points[i];
    if (p.inferred) continue;
    for (const j of [col(i) < COLS - 1 ? i + 1 : -1, i + COLS < N ? i + COLS : -1]) {
      if (j < 0 || model.points[j].inferred) continue;
      const q = model.points[j];
      const peak = Math.min(intensity(p.x, p.y), intensity(q.x, q.y));
      const between = [.43, .50, .57].map(t => intensity(p.x + t * (q.x - p.x), p.y + t * (q.y - p.y)));
      const drop = peak - quantile(between, .5);
      differences.push(drop);
      fractions.push(drop / Math.max(peak, 1));
    }
  }
  const gap = quantile(differences, .25);
  const fraction = quantile(fractions, .25);
  const pitch = quantile(model.points.map(p => p.pitch), .5);
  return {pitch, gap, ok: differences.length >= 35 && gap >= 9 && fraction >= .075};
}

function locateFull(image, rgba, w, h, orientation = 'auto') {
  let lastIssue = '';
  let focusIssue;
  for (const scale of [1, .72, .50, .36]) {
    const frame = scale === 1 ? {image, w, h} : resampleLuma(image, w, h, scale);
    const found = findGrid(frame.image, frame.w, frame.h);
    if (found.ambiguous) return found;
    if (found.error) {
      if (!lastIssue) lastIssue = found.error;
      continue;
    }
    const board = scale === 1 ? found : resizePose(found, 1 / scale);
    const quality = separationCheck(image, w, h, board);
    if (!quality.ok) {
      focusIssue = {error: '已找到格線，但相鄰光點仍黏在一起。請稍微拉遠，等光點分開後再定位。', focusNeeded: true, quality};
      continue;
    }
    const oriented = alignOrientation(board, rgba, w, h, orientation);
    if (oriented.error) return oriented;
    return {...oriented, sampleScale: scale, quality};
  }
  return focusIssue || {error: lastIssue};
}

function measure(image, w, h, points) {
  return points.map(p => {
    const innerRadius = clamp(p.pitch * .19, 1.25, 4.5);
    const ringRadius = p.pitch * .47;
    const inner = [];
    const ring = [];
    for (let y = Math.max(0, Math.ceil(p.y - ringRadius)); y <= Math.min(h - 1, Math.floor(p.y + ringRadius)); y++) {
      for (let x = Math.max(0, Math.ceil(p.x - ringRadius)); x <= Math.min(w - 1, Math.floor(p.x + ringRadius)); x++) {
        const radius = Math.hypot(p.x - x, p.y - y);
        if (radius <= innerRadius) inner.push(image[y * w + x]);
        if (radius >= p.pitch * .33 && radius <= ringRadius) ring.push(image[y * w + x]);
      }
    }
    // Use the brighter part of the core, so a subpixel or small emitter still
    // reads cleanly, and a median ring so one adjacent halo cannot set the baseline.
    const background = quantile(ring, .5);
    return quantile(inner, .65) - background;
  });
}

function associate(blobs, model, tolerance = .32) {
  const matches = Array(N).fill(null);
  let outside = 0;
  for (const blob of blobs) {
    const uv = unproject(model.h, blob.x, blob.y);
    if (!uv) continue;
    const u = Math.round(uv.u), v = Math.round(uv.v);
    if (Math.hypot(uv.u - u, uv.v - v) > tolerance) continue;
    if (u >= 0 && u < COLS && v >= 0 && v < ROWS) {
      const i = v * COLS + u;
      const p = model.points[i];
      const offset = distance(p, blob) / p.pitch;
      if (offset <= tolerance && (!matches[i] || offset < matches[i].offset)) {
        matches[i] = {...blob, offset};
      }
    } else if (u >= -1 && u <= COLS && v >= -1 && v <= ROWS) {
      outside++;
    }
  }
  return {matches, outside};
}

function calibrateFull(readings) {
  const model = readings.at(-1).model;
  const valid = model.points.map((_, i) => readings.filter(r => r.compact[i]).length > readings.length / 2);
  const matched = valid.filter(Boolean).length;
  if (matched < MIN_LOCATED || !coveredEdges(valid)) {
    return {error: '全亮格線尚未確認。請放慢移動並避開反光。'};
  }
  const contrast = model.points.map((_, i) => quantile(readings.map(r => r.contrast[i]), .5));
  const global = quantile(contrast.filter((_, i) => valid[i]), .5);
  const weak = quantile(contrast.filter((_, i) => valid[i]), .12);
  // The interstitial sample points have no LED. They estimate the local optical
  // background without sending a command to switch off any part of the matrix.
  const noise = Math.max(0, quantile(readings.flatMap(r => r.gaps).filter(Number.isFinite), .90));
  if (!(global >= 11 && weak >= 7 && weak - noise >= Math.max(6, global * .13))) {
    return {error: '亮暗對比不足。若光點黏在一起請稍微拉遠；光點太小且清楚時再稍微靠近。'};
  }
  const reference = contrast.map((value, i) =>
    valid[i] ? clamp(value, weak, global * 1.55) : Math.max(weak, global * .75));
  return {model, global, thresholds: reference.map(v => {
    const separation = v - noise;
    return {dark: noise + Math.max(2, separation * .22),
            lit: noise + Math.max(5, separation * .40)};
  })};
}

function trackFullReference(luma, rgba, w, height, model, orientation) {
  const reading = track(luma, w, height, model);
  if (reading.error) return reading;
  const quality = separationCheck(luma, w, height, reading.model);
  if (!quality.ok) return {error: '連續畫面的光點還黏在一起，請稍微拉遠並等對焦穩定。'};
  reading.model.quality = quality;
  if (orientation === 'auto') {
    const stable = alignOrientation(reading.model, rgba, w, height, 'auto');
    if (stable.error || poseDifference(reading.model, stable) > .5) {
      return {error: '電源燈方向在連續畫面中不穩定。請讓整片板子入鏡，或選擇板子方向。'};
    }
  }
  const scale = reading.model.sampleScale;
  const frame = scale === 1 ? {image: luma, w, h: height} : resampleLuma(luma, w, height, scale);
  const sampledPose = scale === 1 ? reading.model : resizePose(reading.model, scale);
  const points = [];
  for (let r = 0; r < ROWS - 1; r++) for (let c = 0; c < COLS - 1; c++) {
    const gap = project(sampledPose.h, c + .5, r + .5);
    if (gap) points.push({...gap, pitch: sampledPose.points[r * COLS + c].pitch});
  }
  return {...reading, gaps: measure(frame.image, frame.w, frame.h, points)};
}

function translated(model, dx, dy) {
  const [a, b, c, d, e, f, g, h] = model.h;
  return {
    h: [a + dx * g, b + dx * h, c + dx, d + dy * g, e + dy * h, f + dy, g, h],
    points: model.points.map(p => ({...p, x: p.x + dx, y: p.y + dy}))
  };
}

function trackAtScale(image, w, h, previous) {
  const blobs = blobCenters(image, w, h);
  const lost = {error: '追蹤中斷。請讓整片矩陣入鏡，移動時稍微放慢。'};
  if (blobs.length < MIN_TEST_LIGHTS) return lost;

  const origin = Math.floor(ROWS / 2) * COLS + Math.floor(COLS / 2);
  const center = previous.points[origin];
  const across = previous.points[origin + 1];
  const down = previous.points[origin + COLS];
  const candidates = [];
  // Seed nearby translations, then refit perspective separately in each frame.
  // Never use the command's expected test bits to choose correspondences.
  for (const u of [0, -.48, .48]) {
    for (const v of [0, -.48, .48]) {
      const seed = translated(previous, u * (across.x - center.x) + v * (down.x - center.x),
        u * (across.y - center.y) + v * (down.y - center.y));
      let optical = associate(blobs, seed, .45);
      let model = seed;
      for (const tolerance of [.33, .24]) {
        const samples = optical.matches.flatMap((p, i) => p ? [{...p, u: col(i), v: row(i)}] : []);
        if (samples.length < MIN_TEST_LIGHTS - 10) break;
        const homography = fitHomography(samples, Math.max(w, h));
        const points = homography && geometry(homography, w, h);
        if (!points) break;
        model = {h: homography, points};
        optical = associate(blobs, model, tolerance);
      }
      if (model === seed || optical.outside > 4 || !coveredEdges(optical.matches)) continue;
      const observed = optical.matches.filter(Boolean);
      const travel = poseDifference(previous, model);
      const error = quantile(observed.map(p => p.offset), .8);
      if (observed.length < MIN_TEST_LIGHTS || travel > 1.15 || error > .16) continue;
      const score = observed.length - 3 * optical.outside - 25 * error - 4 * travel;
      const next = {...model, score, matches: optical.matches, count: observed.length};
      const duplicate = candidates.findIndex(item => poseDifference(item, next) < .35);
      if (duplicate < 0) candidates.push(next);
      else if (next.score > candidates[duplicate].score) candidates[duplicate] = next;
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (!best || (candidates[1] && best.score - candidates[1].score < 6)) return lost;
  const points = best.points.map((p, i) => {
    const match = best.matches[i];
    return match && match.offset <= .18 ? {...p, x: match.x, y: match.y, inferred: false} : {...p, inferred: true};
  });
  return {
    model: {h: best.h, points, count: best.count},
    contrast: measure(image, w, h, points),
    compact: best.matches.map(p => Boolean(p && p.offset <= .20))
  };
}

function measureGridArea(image, w, h, hMatrix, radius = .30, stride = 1, channel = 0, clip = false) {
  // Equal-area samples in matrix coordinates stay on the same physical
  // patch when a light disappears and the camera pose changes.
  const offsets = [-radius, -radius / 2, 0, radius / 2, radius];
  return Array.from({length: N}, (_, i) => {
    let total = 0;
    for (const v of offsets) {
      for (const u of offsets) {
        const p = project(hMatrix, col(i) + u, row(i) + v);
        if (!p || p.x < 0 || p.y < 0 || p.x >= w - 1 || p.y >= h - 1) return NaN;
        const x = Math.floor(p.x), y = Math.floor(p.y);
        const fx = p.x - x, fy = p.y - y;
        if (clip) {
          const at = stride * (Math.round(p.y) * w + Math.round(p.x));
          total += Number(Math.max(image[at], image[at + 1], image[at + 2]) >= 250);
          continue;
        }
        const at = stride * (y * w + x) + channel;
        const upper = image[at] * (1 - fx) + image[at + stride] * fx;
        const lower = image[at + w * stride] * (1 - fx) + image[at + (w + 1) * stride] * fx;
        total += upper * (1 - fy) + lower * fy;
      }
    }
    return total / (offsets.length ** 2);
  });
}

function diagnosticFrame(luma, rgba, w, h, previous, reference, regions, label, frozen) {
  const tracked = frozen ? {model: reference} : track(luma, w, h, previous);
  const model = tracked.model || reference;
  const region = regions.find(r => r.label === label);
  const meanArea = (values, r) => {
    let total = 0;
    for (let y = r.top; y < r.top + r.height; y++) {
      for (let x = r.left; x < r.left + r.width; x++) total += values[y * COLS + x];
    }
    return total / (r.width * r.height);
  };
  const areas = measureGridArea(luma, w, h, model.h);
  const rim = [-1, COLS].flatMap(u => [1, 3, 5].flatMap(v => {
    const p = project(model.h, u, v);
    const x = Math.round(p?.x), y = Math.round(p?.y);
    return x >= 0 && y >= 0 && x < w && y < h ? [luma[y * w + x]] : [];
  }));
  return {
    model, tracked: !tracked.error && !frozen,
    motion: frozen || tracked.error ? null : poseDifference(reference, model),
    corners: [0, COLS - 1, N - 1, N - COLS].flatMap(i => [model.points[i].x, model.points[i].y]),
    wide: meanArea(areas, region),
    narrow: meanArea(measureGridArea(luma, w, h, model.h, .15), region),
    blue: meanArea(measureGridArea(rgba, w, h, model.h, .30, 4, 2), region),
    clipped: meanArea(measureGridArea(rgba, w, h, model.h, .30, 4, 0, true), region),
    fixed: frozen ? meanArea(areas, region) : meanArea(measureGridArea(luma, w, h, reference.h), region),
    outer: rim.length >= 3 ? quantile(rim, .5) : null,
    blocks: regions.map(r => meanArea(areas, r)),
    area: areas
  };
}

function track(image, w, h, previous, area = false) {
  const scale = previous.sampleScale || 1;
  const frame = scale === 1 ? {image, w, h} : resampleLuma(image, w, h, scale);
  const pose = scale === 1 ? previous : resizePose(previous, scale);
  const result = trackAtScale(frame.image, frame.w, frame.h, pose);
  if (result.error) return result;
  const native = scale === 1 ? result.model : resizePose(result.model, 1 / scale);
  const model = {...native, sampleScale: scale};
  return area ? {model, area: measureGridArea(image, w, h, model.h)} : {...result, model};
}

function inspectTracked(readings, calibration) {
  // Every reading was sampled at the optical pose of its own camera frame.
  const {global, thresholds} = calibration;
  if (readings.length < 6) return {error: '可用相機畫面不足。'};
  if (readings.some(r => quantile(r.contrast.filter((_, i) => r.compact[i]), .5) < global * .50)) {
    return {error: '目前曝光或亮暗對比偏離校正畫面。', relocalize: true};
  }
  function classify(group, i, {dark, lit}) {
    const bright = group.filter(r => r.compact[i] && r.contrast[i] >= lit).length;
    const dim = group.filter(r => !r.compact[i] && r.contrast[i] <= dark).length;
    if (bright > group.length / 2) return 1;
    if (dim > group.length / 2) return 0;
    return null;
  }
  const middle = Math.floor(readings.length / 2);
  const first = readings.slice(0, middle), second = readings.slice(middle);
  const bits = thresholds.map((limits, i) => {
    const a = classify(first, i, limits), b = classify(second, i, limits);
    return a === b ? a : null;
  });
  return bits.includes(null) ? {bits, error: '部分 LED 的亮暗在不同畫面間不一致。'} : {bits};
}

// Otsu on individual normalized readings. A constrained split avoids turning a
// small brightness gradient across an all-on board into imaginary defects.
function regionThreshold(values, noise) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (sorted[0] >= .945) return {kind: 'bright', threshold: .92};
  if (sorted[n - 1] <= .87) return {kind: 'dark', threshold: .91};
  const total = sorted.reduce((sum, x) => sum + x, 0);
  let best = null, left = 0;
  for (let k = 1; k < n; k++) {
    left += sorted[k - 1];
    const lo = sorted[k - 1], hi = sorted[k];
    const dark = left / k, lit = (total - left) / (n - k);
    if (lo > .92 || hi < .90 || lit < .935 ||
        hi - lo < Math.max(.035, noise * 1.5) ||
        lit - dark < Math.max(.085, noise * 3)) continue;
    const score = k * (n - k) * (lit - dark) ** 2;
    if (!best || score > best.score) best = {kind: 'split', score, threshold: (lo + hi) / 2};
  }
  return best;
}

function inspectRegionPoints(before, dimmed, restored, sites) {
  const skip = error => ({state: 'SKIP', error});
  if (!sites.length || new Set(sites).size !== sites.length ||
      sites.some(i => !Number.isInteger(i) || i < 0 || i >= N)) return skip('區塊座標無效');
  const usable = frames => frames.filter(f => f.area?.length === N && f.area.every(Number.isFinite));
  const initial = usable(before), tested = usable(dimmed), recovered = usable(restored);
  if (initial.length < 6) return skip('全亮參考畫面不足，請讓矩陣完整入鏡');
  const baseline = Array.from({length: N}, (_, i) => quantile(initial.map(f => f.area[i]), .5));
  const controls = baseline.flatMap((value, i) => value >= 12 && !sites.includes(i) ? [i] : []);
  if (controls.length < 40) return skip('區外對照點不足，請調整曝光');
  function normalize(frames) {
    return frames.flatMap(f => {
      const gains = controls.map(i => f.area[i] / baseline[i]);
      const gain = quantile(gains, .5);
      if (gain < .70 || gain > 1.43 || quantile(gains, .9) - quantile(gains, .1) > gain * .29) return [];
      return [f.area.map(value => value / gain)];
    });
  }
  const start = normalize(initial), during = normalize(tested), end = normalize(recovered);
  if ([start, during, end].some(group => group.length < 6))
    return skip('有效畫面不足或區外曝光變動太大，請穩定光源');
  const reference = quantile(controls.map(i => baseline[i]), .5);
  const samples = [], noiseLevels = [];
  for (const i of sites) {
    const beforeValues = start.map(f => f[i]);
    const afterValues = end.map(f => f[i]);
    const first = quantile(beforeValues, .5), last = quantile(afterValues, .5);
    if (first < Math.max(16, .55 * reference)) return skip('全亮參考過暗，請檢查遮擋或增加曝光');
    if ([initial, tested, recovered].some(group => quantile(group.map(f => f.area[i]), .5) >= 248))
      return skip('取樣區過曝，請降低矩陣亮度或相機曝光');
    if (Math.abs(last - first) > first * .09) return skip('重亮與參考差距太大，請穩定取景');
    const on = (first + last) / 2;
    const spread = a => quantile(a, .9) - quantile(a, .1);
    const noise = Math.max(spread(beforeValues), spread(afterValues)) / on;
    const ratios = during.map(f => f[i] / on);
    if (noise > .08 || spread(ratios) > .10 || quantile(ratios, .5) > 1.14)
      return skip('連續畫面亮度不穩，請減少晃動或反光');
    samples.push(ratios);
    noiseLevels.push(noise);
  }
  const values = samples.map(a => quantile(a, .5));
  const split = regionThreshold(values, quantile(noiseLevels, .75));
  if (!split) return skip('亮暗分布太接近，請讓光點分開並重新對焦');
  const bits = Array(N).fill(null); // Outside the selected region only.
  const middle = Math.floor(during.length / 2);
  for (const [j, i] of sites.entries()) {
    const groups = [samples[j].slice(0, middle), samples[j].slice(middle)];
    const sign = values[j] >= split.threshold ? 1 : -1;
    const margin = Math.max(.008, .35 * noiseLevels[j]);
    if (groups.some(group => group.filter(x => sign * (x - split.threshold) >= margin).length <= group.length / 2))
      return skip('前後兩組影像無法穩定區分亮暗，請放慢移動');
    bits[i] = Number(sign > 0);
  }
  return {state: 'OK', bits, ratios: values, kind: split.kind, threshold: split.threshold};
}

function inspectRectangle(reference, darkFrames, litFrames, region) {
  const skip = text => ({state: 'SKIP', text});
  const usable = frames => frames.filter(r => r.area?.length === N && r.area.every(Number.isFinite));
  reference = usable(reference);
  darkFrames = usable(darkFrames);
  litFrames = usable(litFrames);
  if ([reference, darkFrames, litFrames].some(frames => frames.length < 6)) {
    return skip('參考、熄滅或重新點亮的畫面不足');
  }
  const {top, left, height, width} = region;
  const target = [], control = [];
  const initial = Array.from({length: N}, (_, i) => quantile(reference.map(r => r.area[i]), .5));
  initial.forEach((value, i) => {
    if (row(i) >= top && row(i) < top + height && col(i) >= left && col(i) < left + width) target.push(i);
    else if (value >= 12) control.push(i);
  });
  const mean = (values, indices) => indices.reduce((sum, i) => sum + values[i], 0) / indices.length;
  const baseline = mean(initial, target);
  if (!(baseline >= 18) || control.length < 40) return skip('全亮參考的亮度不足');
  function levels(frames) {
    return frames.flatMap(frame => {
      const relative = control.map(i => frame.area[i] / initial[i]);
      const gain = quantile(relative, .5);
      if (gain < .70 || gain > 1.45 || quantile(relative, .9) - quantile(relative, .1) > gain * .37) return [];
      const raw = mean(frame.area, target) / baseline;
      return [{raw, adjusted: raw / gain}];
    });
  }
  return evaluateRectangleLevels(levels(reference), levels(darkFrames), levels(litFrames));
}

function evaluateRectangleLevels(reference, dark, lit) {
  if ([reference, dark, lit].some(phase => phase.length < 6)) {
    return {state: 'SKIP', text: '其他區塊的曝光或追蹤不夠穩定'};
  }
  const beforeAdjusted = reference.map(v => v.adjusted);
  const darkRaw = dark.map(v => v.raw), darkAdjusted = dark.map(v => v.adjusted);
  const litRaw = lit.map(v => v.raw), litAdjusted = lit.map(v => v.adjusted);
  const result = {
    darkRatio: quantile(darkRaw, .5), darkAdjusted: quantile(darkAdjusted, .5),
    litRatio: quantile(litRaw, .5), litAdjusted: quantile(litAdjusted, .5)
  };
  const litRecovered = quantile(litAdjusted, .25) >= .79 && quantile(litAdjusted, .75) <= 1.29;
  if (litRecovered && quantile(darkRaw, .75) <= .87 && quantile(darkAdjusted, .75) <= .77) {
    return {...result, state: 'PASS', text: '整塊變暗並恢復亮起'};
  }
  if (quantile(litRaw, .75) <= .64 && quantile(litAdjusted, .75) <= .62) {
    return {...result, state: 'FAIL', text: '重新點亮後區塊仍暗'};
  }
  const spread = ratios => quantile(ratios, .9) - quantile(ratios, .1);
  const litFloor = Math.min(quantile(beforeAdjusted, .25), quantile(litAdjusted, .25));
  const litCeiling = Math.max(quantile(beforeAdjusted, .75), quantile(litAdjusted, .75));
  const litNoise = Math.max(spread(beforeAdjusted), spread(litAdjusted));
  const stableLit = litFloor >= .94 && litCeiling <= 1.07 && litNoise <= .06 &&
    Math.abs(quantile(beforeAdjusted, .5) - result.litAdjusted) <= .055;
  const stableDark = spread(darkAdjusted) <= .06;
  const dark75 = quantile(darkAdjusted, .75);
  if (stableLit && stableDark && quantile(darkRaw, .75) <= .89 && dark75 <= .87 &&
      litFloor - dark75 >= Math.max(.12, 3 * litNoise)) {
    return {...result, state: 'PASS', needsConfirmation: true, text: '區塊亮度穩定下降並恢復'};
  }
  if (stableLit && stableDark && quantile(darkRaw, .25) >= .94 &&
      quantile(darkAdjusted, .25) >= .94 && dark75 <= 1.12) {
    return {...result, state: 'FAIL', text: '熄滅期間區塊的亮度持續接近全亮'};
  }
  return {...result, state: 'SKIP', text: '整塊的亮暗變化不足以確認'};
}

// Coordinates are in LED spacings, extending around the fitted matrix.
// Rectification lets successive color frames follow a hand-held board.
const RGB_WIDTH = 272;
const RGB_HEIGHT = 208;
const RGB_SCALE = 5;
const RGB_X0 = -21;
const RGB_Y0 = -17;

function trackColor(luma, rgba, w, h, previous) {
  const reading = track(luma, w, h, previous);
  if (reading.error) return reading;
  const crop = new Uint8Array(RGB_WIDTH * RGB_HEIGHT * 3);
  const mask = new Uint8Array(RGB_WIDTH * RGB_HEIGHT);
  for (let y = 0; y < RGB_HEIGHT; y++) {
    for (let x = 0; x < RGB_WIDTH; x++) {
      const u = RGB_X0 + x / RGB_SCALE, v = RGB_Y0 + y / RGB_SCALE;
      if (u > -1.3 && u < 13.3 && v > -1.3 && v < 8.3) continue;
      const p = project(reading.model.h, u, v);
      if (!p || p.x < 1 || p.y < 1 || p.x >= w - 2 || p.y >= h - 2) continue;
      const x0 = Math.floor(p.x), y0 = Math.floor(p.y);
      const fx = p.x - x0, fy = p.y - y0;
      const pos = 4 * (y0 * w + x0);
      const i = y * RGB_WIDTH + x;
      mask[i] = 1;
      for (let c = 0; c < 3; c++) {
        const a = pos + c, b = a + w * 4;
        crop[3 * i + c] = (1 - fy) * ((1 - fx) * rgba[a] + fx * rgba[a + 4]) +
          fy * ((1 - fx) * rgba[b] + fx * rgba[b + 4]);
      }
    }
  }
  return {...reading, crop, mask};
}

function summarizeColor(frames) {
  const crop = new Uint8Array(frames[0].crop.length);
  const mask = new Uint8Array(frames[0].mask.length);
  for (let i = 0; i < mask.length; i++) {
    if (!frames.every(frame => frame.mask[i])) continue;
    mask[i] = 1;
    for (let c = 0; c < 3; c++) crop[3 * i + c] = quantile(frames.map(f => f.crop[3 * i + c]), .5);
  }
  return {crop, mask, width: RGB_WIDTH, height: RGB_HEIGHT};
}

function rgbLocate(frames) {
  const [off1, on1, off2, on2, off3] = frames;
  const signal = new Float32Array(RGB_WIDTH * RGB_HEIGHT);
  for (let i = 0; i < signal.length; i++) {
    if (!frames.every(frame => frame.mask[i])) continue;
    const k = 3 * i;
    const first = [0, 1, 2].map(c => on1.crop[k + c] - Math.max(off1.crop[k + c], off2.crop[k + c]));
    const second = [0, 1, 2].map(c => on2.crop[k + c] - Math.max(off2.crop[k + c], off3.crop[k + c]));
    const repeated = Math.max(...first.map((value, c) => Math.min(value, second[c])));
    const offNoise = Math.max(...[0, 1, 2].map(c => {
      const baseline = [off1.crop[k + c], off2.crop[k + c], off3.crop[k + c]];
      return Math.max(...baseline) - Math.min(...baseline);
    }));
    if (repeated >= 12 && repeated >= offNoise + 8) signal[i] = repeated;
  }
  const [best, alternate] = blobCenters(signal, RGB_WIDTH, RGB_HEIGHT)
    .filter(p => p.peak >= 9).sort((a, b) => b.peak - a.peak);
  if (!best) return {reason: '未看到可重複的閃光，請確認這顆燈完整入鏡'};
  if (alternate && alternate.peak >= best.peak * .65) {
    return {reason: '找到多個同步亮點，請減少反光後再校正'};
  }
  return {position: {x: best.x, y: best.y, u: RGB_X0 + best.x / RGB_SCALE, v: RGB_Y0 + best.y / RGB_SCALE}};
}

function rgbReport(frames, position, lateFrames = frames, neighbors = [], precedingOff = []) {
  const nearby = neighbors.filter(point => distance(point, position) <= 9);
  const spacing = Math.min(Infinity, ...nearby.map(point => distance(point, position)));
  if (spacing < 3) {
    return {states: Array(frames.length - 1).fill(null), reason: '兩顆 RGB 的亮點太近，影像無法可靠分開'};
  }
  const aperture = Math.min(3, spacing * .43);
  const patch = [], ring = [], colorPixels = [], halo = [], center = [], far = [];
  const x0 = Math.round(position.x), y0 = Math.round(position.y);
  for (let dy = -7; dy <= 7; dy++) {
    for (let dx = -7; dx <= 7; dx++) {
      if (x0 + dx < 0 || x0 + dx >= RGB_WIDTH || y0 + dy < 0 || y0 + dy >= RGB_HEIGHT) continue;
      const i = (y0 + dy) * RGB_WIDTH + x0 + dx;
      const pixel = {x: x0 + dx, y: y0 + dy};
      const radius = distance(pixel, position);
      // Keep the sides of a wide halo even when a second LED is close on one axis.
      // Bound each sample by the perpendicular bisector between the two centers.
      const own = nearby.every(p => distance(p,pixel) > radius + .15);
      if (own && radius <= 3.3) center.push(i);
      if (own && radius >= 2 && radius <= 6.5) halo.push(i);
      if (radius > 6.5 && nearby.every(p => distance(p,pixel)>3)) far.push(i);
      if (radius <= aperture) patch.push(i);
      if (radius <= Math.min(4, .47 * spacing)) colorPixels.push(i);
      if (radius >= 4.2 && radius <= 6 && nearby.every(point => distance(pixel, point) > 3)) ring.push(i);
    }
  }
  function hue(values) {
    const ordered = [0, 1, 2].sort((a, b) => values[b] - values[a]);
    return values[ordered[0]] >= 12 && values[ordered[0]] - values[ordered[1]] >= 7 ?
      ['紅', '綠', '藍'][ordered[0]] : null;
  }
  function read(frame, before, isOff) {
    const visible = patch.filter(i => frame.mask[i] && before.mask[i]);
    const unknown = why => ({state: null, why});
    if (visible.length < Math.max(4, patch.length * .85)) return unknown('取樣區不完整');
    const levelChange = (i, c) => frame.crop[3 * i + c] - before.crop[3 * i + c];
    const visibleRing = ring.filter(i => frame.mask[i] && before.mask[i]);
    if (visibleRing.length < Math.max(6, ring.length * .8)) return unknown('周圍背景不足');
    const channels = [0, 1, 2];
    const ambient = channels.map(c => quantile(visibleRing.map(i => levelChange(i, c)), .5));
    const surround = channels.map(c => quantile(visibleRing.map(i => frame.crop[3 * i + c]), .5));
    const delta = i => channels.map(c => levelChange(i, c) - ambient[c]);
    const raw = i => channels.map(c => frame.crop[3 * i + c]);
    // Pick the same physical pixels for R, G and B. Exclude white cores from
    // color votes, but retain them in the diagnostic record.
    const ranked = visible.map(i => ({rgb: raw(i), d: delta(i)}))
      .sort((a,b) => Math.max(...b.d) - Math.max(...a.d));
    const core = ranked.slice(0, Math.max(2, Math.ceil(ranked.length * .3)));
    const mean = field => channels.map(c => Math.round(core.reduce((s,p) => s + p[field][c], 0) / core.length));
    const values = mean('d');
    const sample = {values, rgb: mean('rgb'), votes: [0, 0, 0], method:'core',
      clipped: ranked.filter(p => p.rgb.filter(x => x >= 246).length >= 2).length / ranked.length};
    const output = (state, why = '') => ({...sample, state, why});
    const peak = Math.max(...values);
    const present = i => frame.mask[i] && before.mask[i];
    const central = center.filter(present), edge = far.filter(present);
    if (central.length < 7 || edge.length < 12) return output(null,'光點或背景超出畫面');
    const difference = i => channels.map(c => levelChange(i,c));
    const sumChange = i => difference(i).reduce((s,n)=>s+n,0);
    const signal = quantile(central.map(sumChange),.5);
    const border = quantile(edge.map(sumChange),.5);
    const motion = quantile(central.map(i => Math.max(...difference(i).map(Math.abs))),.65);
    sample.change = Math.round(signal);
    sample.local = Math.round(signal-border);
    sample.drift = Math.round(motion);
    // Compare complete neighborhoods to the original OFF sample. A metallic
    // pad shifting one pixel can change the brightest sample without emitting.
    const coloredChange = central.filter(i => {
      const d = difference(i);
      return Math.max(...d) >= 36 && Math.max(...d)-Math.min(...d)>25;
    }).length;
    if (motion <= 20 && Math.abs(signal) < 30 && Math.abs(signal-border) < 30 &&
        coloredChange < Math.max(2,central.length*.10)) {
      sample.method='baseline';
      const luminous = i => {
        const rgb = raw(i);
        const high = Math.max(...rgb);
        return high >= 238 || (high >= 90 && high-Math.min(...rgb) >= 50);
      };
      if (central.filter(luminous).length >= Math.max(3, .18*central.length) ||
          nearby.some(p => {
            const i = Math.round(p.y)*RGB_WIDTH + Math.round(p.x);
            return present(i) && luminous(i) && (isOff || sumChange(i)>40);
          })) return output(null,'熄滅基準仍有強光或鄰燈干擾');
      return output('熄滅');
    }
    // A clipped core loses hue. Require a localized increase in the center,
    // then classify only colored pixels in the halo against their own OFF state.
    // The ring itself may be illuminated, so it cannot serve as a color baseline.
    if (signal > 70 && signal-border > 45) {
      const displaced = nearby.some(p => {
        const i=Math.round(p.y)*RGB_WIDTH+Math.round(p.x);
        const cross=[i,i-1,i+1,i-RGB_WIDTH,i+RGB_WIDTH].filter(present);
        return cross.length>=3 && quantile(cross.map(sumChange),.5)>
          Math.max(signal*1.5,quantile(central.map(sumChange),.9)*1.18);
      });
      if (displaced) return output(null,'鄰燈訊號較強');
      const votes=[0,0,0];
      const valid = halo.filter(present);
      for (const i of valid) {
        const rgb=raw(i), changes=difference(i);
        const [c,next,weak]=[0,1,2].sort((a,b)=>rgb[b]-rgb[a]);
        if (rgb[c]<75 || rgb[c]-rgb[weak]<38 || rgb[c]-rgb[next]<16 ||
            changes[c]<32 || changes[c]-changes[next]<10 || changes[c]-changes[weak]<15) continue;
        votes[c]++;
      }
      const total=votes.reduce((n,x)=>n+x,0);
      const best=Math.max(...votes);
      const winner = votes.indexOf(best);
      const localized = quantile(central.map(i=>levelChange(i,winner)),.75) -
        quantile(edge.map(i=>levelChange(i,winner)),.5);
      if (localized>=15 && valid.length>=10 && best>=Math.max(5,valid.length*.18) && best>=.76*total) {
        sample.votes=votes;
        sample.method='halo';
        return output(['紅','綠','藍'][votes.indexOf(best)]);
      }
      if (total>=6 && best<.76*total) {
        sample.method='halo';
        sample.votes=votes;
        return output(null,'外圈有多種色光');
      }
    }
    for (const point of nearby) {
      const i = Math.round(point.y) * RGB_WIDTH + Math.round(point.x);
      if (frame.mask[i] && before.mask[i] && [0, 1, 2].some(c => levelChange(i, c) > Math.max(16, peak * 1.25))) {
        return output(null, '鄰燈訊號較強');
      }
    }
    if (peak >= 9) {
      for (const i of colorPixels) {
        if (!frame.mask[i] || !before.mask[i]) continue;
        const rgb = raw(i), change = delta(i);
        if (rgb.filter(x => x >= 246).length >= 2 || Math.max(...rgb) - Math.min(...rgb) < 14) continue;
        const spatial = rgb.map((x,c) => x - surround[c]);
        const order = [...channels].sort((a,b) => change[b] - change[a]);
        const c = order[0], margin = change[c] - change[order[1]];
        // Both the observed spot and its temporal increase must support this hue.
        if (change[c] < Math.max(12, peak * .12) || margin < Math.max(8, change[c] * .18)) continue;
        if (spatial[c] < 10 || channels.some(k => k !== c && spatial[c] < spatial[k] + 6)) continue;
        sample.votes[c]++;
      }
      const total = sample.votes.reduce((n,x) => n+x, 0);
      const top = Math.max(...sample.votes);
      if (top < Math.max(3, Math.ceil(visible.length * .15)) || top < .75 * total)
        return output(null, sample.clipped > .25 ? '光點過曝，請降低曝光' : '可用色彩不足或混色');
      return output(['紅','綠','藍'][sample.votes.indexOf(top)]);
    }
    if (Math.min(...values) < -20) return output(null, '熄滅基準不穩');
    if (isOff) {
      const spatial = [0, 1, 2].map(c =>
        quantile(visible.map(i => frame.crop[3 * i + c]), .80) -
        quantile(visibleRing.map(i => frame.crop[3 * i + c]), .5));
      // A bright colored spot already present in the OFF reference is ambiguous.
      if (hue(spatial)) return output(null, '熄滅基準仍有色光');
    }
    return output('熄滅');
  }
  const measured = frames.slice(1).map((frame, i) => {
    const off = precedingOff[i];
    // Only accept a new local baseline if it still matches the initial dark view.
    const unstable = off && read(off, frames[0], false).state !== '熄滅';
    const a = read(frame, off || frames[0], i === 3);
    const b = read(lateFrames[i + 1], off || lateFrames[0], i === 3);
    return {
      state: !unstable && a.state === b.state ? a.state : null, early: a, late: b,
      why: unstable ? '前一熄滅畫面不穩' : a.why || b.why || (a.state !== b.state ? '兩組影像不一致' : ''),
      values: a.values && b.values && a.values.map((v, c) => Math.round((v + b.values[c]) / 2))
    };
  });
  return {states: measured.map(reading => reading.state), blueDelta: measured[2]?.values, measured};
}

function metrics(expected, observed) {
  const tp = [], fp = [], fn = [], tn = [], unknown = [];
  expected.forEach((bit, i) => {
    const found = observed[i];
    if (found === null) unknown.push(i);
    else if (!bit) (found ? fn : tp).push(i);
    else (found ? tn : fp).push(i);
  });
  const divide = (n, d) => d > 0 ? n / d : null;
  return {
    tp, fp, fn, tn, unknown,
    accuracy: unknown.length ? null : (tp.length + tn.length) / N,
    precision: unknown.length ? null : divide(tp.length, tp.length + fp.length),
    recall: unknown.length ? null : divide(tp.length, tp.length + fn.length),
    f1: unknown.length ? null : divide(2 * tp.length, 2 * tp.length + fp.length + fn.length),
    litRatio: unknown.length ? null : (tn.length + fn.length) / N
  };
}

if (typeof module !== 'undefined') {
  module.exports = {blobCenters, locateFull, track, trackFullReference, trackColor, summarizeColor, rgbLocate, rgbReport,
                    calibrateFull, inspectTracked, inspectRectangle, inspectRegionPoints, evaluateRectangleLevels,
                    metrics, poseDifference, diagnosticFrame};
} else {
  const operations = {locateFull, track, trackFullReference, trackColor, summarizeColor, rgbLocate, rgbReport,
                      calibrateFull, inspectTracked, inspectRectangle, inspectRegionPoints, metrics, diagnosticFrame};
  self.onmessage = ({data: {id, action, args}}) => {
    try {
      self.postMessage({id, result: operations[action](...args)});
    } catch (error) {
      self.postMessage({id, failure: error.message});
    }
  };
}
