const assert = require('node:assert/strict');
const vision = require('../assets/vision.js');

const W = 720, H = 480, N = 104;
const full = Array(N).fill(1);
function image({angle = 0, pitch = 12, skew = .008, mirror = false, power = true, bits = full, bloom = .13, spotSigma,
                shift = [0, 0], outsideGreen = false} = {}) {
  const co = Math.cos(angle), si = Math.sin(angle);
  function project(c, r) {
    const a = (c - 6) * (mirror ? -1 : 1), b = r - 3.5, z = 1 + skew * (a - .3 * b);
    return {x: 360 + pitch * (a * co - b * si) / z + shift[0],
            y: 232 + pitch * (a * si + b * co) / z + shift[1]};
  }
  const points = Array.from({length: N}, (_, i) => project(i % 13, Math.floor(i / 13)));
  const luma = Float32Array.from({length: W * H}, (_, i) => 30 + (i % W) * .04 + (i % 7) * .2);
  const rgba = new Uint8ClampedArray(W * H * 4).fill(42);
  function add(p, kind) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
    const sigma = kind === 'blue' ? (spotSigma ?? Math.max(1.05, Math.min(2.05, pitch * .18))) : 2.2;
    const radius = Math.ceil(sigma * 4);
    for (let y = Math.max(0, Math.floor(p.y) - radius); y <= Math.min(H - 1, p.y + radius); y++) {
      for (let x = Math.max(0, Math.floor(p.x) - radius); x <= Math.min(W - 1, p.x + radius); x++) {
        const exp = ((p.x - x) ** 2 + (p.y - y) ** 2) / (2 * sigma ** 2);
        const light = 150 * (Math.exp(-exp) + (kind === 'blue' ? bloom : 0) * Math.exp(-exp / 4));
        const i = y * W + x;
        rgba[4 * i + (kind === 'blue' ? 2 : 1)] += light;
        luma[i] = Math.min(255, luma[i] + light);
      }
    }
  }
  points.forEach((p, i) => { if (bits[i]) add(p, 'blue'); });
  if (power) add(project(-14.4, -6.2), 'green');
  if (outsideGreen) add(project(26.4, -6.2), 'green');
  return {points, luma, rgba};
}

for (const options of [
  {},
  {angle: Math.PI, pitch: 11, skew: .006},
  {angle: Math.PI * .48, pitch: 11, skew: .006, shift: [0, 50]},
  {angle: -.27, pitch: 10.5, mirror: true, skew: .009},
  {angle: .09, pitch: 7.2, bloom: .30, skew: .004}
]) {
  const f = image(options);
  const model = vision.locateFull(f.luma, f.rgba, W, H);
  assert.equal(model.error, undefined, JSON.stringify(options));
  assert.ok(model.points.every((p, i) => Math.hypot(p.x - f.points[i].x, p.y - f.points[i].y) < 1.2));
  const capture = vision.trackFullReference(f.luma, f.rgba, W, H, model, 'auto');
  assert.equal(capture.error, undefined);
  const calibration = vision.calibrateFull([capture, capture, capture]);
  assert.equal(calibration.error, undefined, JSON.stringify(options));
  const expected = full.map((bit, i) => [4, 19, 44, 64, 77].includes(i) ? 0 : bit);
  const test = image({...options, bits: expected});
  const reading = vision.track(test.luma, W, H, calibration.model);
  assert.equal(reading.error, undefined);
  assert.deepEqual(vision.inspectTracked(Array(8).fill(reading), calibration).bits, expected);
}

for (const [orientation, angle] of [['usb-left', 0], ['usb-right', Math.PI]]) {
  const f = image({angle, power: false, pitch: 9.5});
  assert.equal(vision.locateFull(f.luma, f.rgba, W, H).orientationNeeded, true);
  const model = vision.locateFull(f.luma, f.rgba, W, H, orientation);
  assert.equal(model.error, undefined);
  assert.ok(model.points.every((p, i) => Math.hypot(p.x - f.points[i].x, p.y - f.points[i].y) < 1.2));
}
const damaged = image({pitch: 9, bits: full.map((bit, i) => [23, 29, 77, 91].includes(i) ? 0 : bit)});
assert.equal(vision.locateFull(damaged.luma, damaged.rgba, W, H).error, undefined, 'hardware missing pixels can still be located');
const twoGreen = image({pitch: 10, outsideGreen: true});
assert.equal(vision.locateFull(twoGreen.luma, twoGreen.rgba, W, H).orientationNeeded, true);
for (const spotSigma of [5.5, 7, 8.5]) {
  const near = image({pitch: 37, spotSigma, skew: .004, power: false});
  const fit = vision.locateFull(near.luma, near.rgba, W, H, 'usb-left');
  assert.equal(fit.error, undefined);
  if (spotSigma === 8.5) assert.ok(fit.sampleScale < 1, 'large cores exercise the downsampling path');
  assert.ok(fit.points.every((p, i) => Math.hypot(p.x - near.points[i].x, p.y - near.points[i].y) < 3.5));
  const capture = vision.trackFullReference(near.luma, near.rgba, W, H, fit, 'usb-left');
  assert.equal(capture.error, undefined);
  assert.equal(capture.model.sampleScale, fit.sampleScale);
  assert.equal(vision.calibrateFull([capture, capture, capture]).error, undefined);
  const moved = image({pitch: 37, spotSigma, skew: .004, power: false, shift: [5, -3]});
  const tracked = vision.track(moved.luma, W, H, capture.model);
  assert.equal(tracked.error, undefined);
  assert.ok(tracked.model.points.every((p, i) => Math.hypot(p.x - moved.points[i].x, p.y - moved.points[i].y) < 4));
}
const merged = image({pitch: 12, spotSigma: 7, power: false, bloom: .35});
assert.ok(vision.locateFull(merged.luma, merged.rgba, W, H, 'usb-left').error, 'merged spots must not lock');
const region = {top: 3, left: 0, height: 3, width: 5};
const inRegion = i => Math.floor(i / 13) >= 3 && Math.floor(i / 13) < 6 && i % 13 < 5;
const frames = (ratio, gain = 1, noise = false) => Array.from({length: 8}, (_, f) => ({
  area: full.map((_, i) => {
    const target = inRegion(i);
    if (target && noise && i === 39) return 86 * gain;
    return (84 + i % 5) * (target ? ratio : 1) * (gain + f * .006);
  })
}));
const reference = frames(1);
const dark = frames(.60, 1.12, true).map(frame => ({
  ...frame,
  contrast: full.map((_, i) => inRegion(i) ? 117 : 62),
  compact: full.map(Boolean)
}));
const restored = frames(.95, .91);
const verdict = vision.inspectRectangle(reference, dark, restored, region);
assert.equal(verdict.state, 'PASS');
assert.ok(verdict.darkRatio > .68 && verdict.darkRatio < .73);
assert.ok(verdict.darkAdjusted > .60 && verdict.darkAdjusted < .64);
assert.equal(vision.inspectRectangle(reference, frames(1), restored, region).state, 'FAIL');
assert.equal(vision.inspectRectangle(reference, dark, frames(.43), region).state, 'FAIL');
assert.equal(vision.inspectRectangle(reference, frames(.81), restored, region).needsConfirmation, true);
assert.equal(vision.inspectRectangle(reference, frames(.90), restored, region).state, 'SKIP');
assert.equal(vision.inspectRectangle(reference, frames(.84), frames(.88), region).state, 'SKIP');
const uncertainDark = frames(.81).map((frame, f) => ({
  area: frame.area.map((value, i) => f < 3 && inRegion(i) ? value * .88 : value)
}));
assert.equal(vision.inspectRectangle(reference, uncertainDark, frames(1), region).state, 'SKIP');
assert.equal(vision.inspectRectangle(reference, frames(1.82), restored, region).state, 'SKIP');
assert.equal(vision.inspectRectangle(reference, dark.slice(0, 4), restored, region).state, 'SKIP');
assert.equal(vision.inspectRectangle(frames(.04), dark, restored, region).state, 'SKIP');
assert.equal(vision.inspectRectangle(reference, frames(.25, .39), restored, region).state, 'SKIP');
const baseImage = image({pitch: 10, bloom: .23, spotSigma: 2.0});
const fixed = vision.locateFull(baseImage.luma, baseImage.rgba, W, H);
assert.equal(fixed.error, undefined);
const darkImage = image({pitch: 10, bloom: .23, spotSigma: 2.0, shift: [4, -2], bits: full.map((_, i) => +!inRegion(i))});
const before = vision.track(baseImage.luma, W, H, fixed, true);
const after = vision.track(darkImage.luma, W, H, before.model, true);
assert.ok(after.area);
const measured = vision.inspectRectangle(Array(8).fill(before), Array(8).fill(after), Array(8).fill(before), region);
assert.equal(measured.state, 'PASS', JSON.stringify(measured));
assert.ok(measured.darkRatio < .65);
console.log('Full-matrix and close-range localization, tracking, and merged highlights checked.');
console.log('Direct B1 area measurement: recognizes a dark rectangle through bloom and movement, detects confirmed failure, skips anomalous or weak exposure evidence.');
