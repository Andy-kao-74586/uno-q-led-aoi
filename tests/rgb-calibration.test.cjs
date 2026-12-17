const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const worker = require('../assets/vision.js');

const width = 272, height = 208;
const at = {x: 48, y: 62};
const colors = [null, [165, 8, 9], [5, 154, 8], [8, 9, 153]];

function frame(color, extra = [], masked = false, target = at) {
  const crop = new Uint8Array(width * height * 3).fill(26);
  const mask = new Uint8Array(width * height).fill(1);
  const spots = [{...target, rgb: colors[color]}, {x: 31, y: 105, rgb: colors[2]}, ...extra];
  for (const {x, y, rgb} of spots) {
    if (!rgb) continue;
    for (let dy = -7; dy <= 7; dy++) for (let dx = -7; dx <= 7; dx++) {
      const i = 3 * ((y + dy) * width + x + dx);
      const gain = Math.exp(-(dx ** 2 + dy ** 2) / 8);
      for (let c = 0; c < 3; c++) crop[i + c] += Math.round(gain * rgb[c]);
    }
  }
  if (masked) {
    for (let y = at.y - 8; y <= at.y + 8; y++) {
      mask.fill(0, y * width + at.x - 8, y * width + at.x + 9);
    }
  }
  return {crop, mask};
}

test('two repeated pulses select the LED instead of background or a one-time reflection', () => {
  const flash = {x: 197, y: 104, rgb: colors[2]};
  const sequence = [frame(0), frame(2, [flash]), frame(0), frame(2), frame(0)];
  const {position} = worker.rgbLocate(sequence);
  assert.ok(position);
  assert.ok(Math.hypot(position.x - at.x, position.y - at.y) < .5);
  assert.equal(position.u, -21 + position.x / 5);
  assert.deepEqual(worker.rgbReport([0, 1, 2, 3, 0].map(c => frame(c)), position).states,
    ['紅', '綠', '藍', '熄滅']);
  assert.deepEqual(worker.rgbReport([0, 3, 0, 1, 0].map(c => frame(c)), position).states,
    ['藍', '熄滅', '紅', '熄滅']);
  const clipped = [frame(0), frame(1, [], true), frame(2), frame(3), frame(0)];
  assert.equal(worker.rgbReport(clipped, position).states[0], null);
});

test('absent, intermittent, cropped or ambiguous lights cannot establish a location', () => {
  const repeated = [0, 2, 0, 2, 0];
  assert.equal(worker.rgbLocate(repeated.map(() => frame(0))).position, undefined);
  assert.equal(worker.rgbLocate([0, 2, 0, 0, 0].map(c => frame(c))).position, undefined);
  assert.equal(worker.rgbLocate(repeated.map(c => frame(c, [], true))).position, undefined);
  const reflection = {x: 197, y: 104, rgb: colors[2]};
  assert.match(worker.rgbLocate(repeated.map(c => frame(c, c ? [reflection] : []))).reason, /多個/);
});

test('an illuminated final OFF frame does not erase blue, and disagreement is uncertain', () => {
  const {position} = worker.rgbLocate([0, 2, 0, 2, 0].map(c => frame(c)));
  const stuck = [0, 1, 2, 3, 3].map(c => frame(c));
  assert.deepEqual(worker.rgbReport(stuck, position, stuck).states, ['紅', '綠', '藍', '藍']);
  const stale = [0, 1, 2, 2, 3].map(c => frame(c));
  const corrected = [0, 1, 2, 3, 0].map(c => frame(c));
  assert.deepEqual(worker.rgbReport(stale, position, corrected).states, ['紅', '綠', null, null]);
});

test('local balanced differences retain blue under diffuse green and reject a contaminated dark reference', () => {
  const {position} = worker.rgbLocate([0, 2, 0, 2, 0].map(c => frame(c)));
  const colorsWithSpill = [0, 1, 2, 3, 0].map(c => frame(c));
  for (let i = 1; i < colorsWithSpill[3].crop.length; i += 3) {
    const crop = colorsWithSpill[3].crop;
    crop[i] = Math.min(255, crop[i] + 115);
  }
  const phaseOff = [frame(0), frame(0), frame(0)];
  const result = worker.rgbReport(colorsWithSpill, position, colorsWithSpill, [], phaseOff);
  assert.equal(result.states[2], '藍');
  assert.ok(result.blueDelta[2] > result.blueDelta[1]);
  phaseOff[2] = frame(2);
  assert.equal(worker.rgbReport(colorsWithSpill, position, colorsWithSpill, [], phaseOff).states[2], null);
});

test('RGB classification shrinks toward the target and rejects new light centered on its neighbor', () => {
  const {position} = worker.rgbLocate([0, 2, 0, 2, 0].map(c => frame(c)));
  const next = {x: at.x, y: at.y + 5};
  const reflection = {...next, rgb: colors[2]};
  const confused = [frame(0), frame(1), frame(2), frame(0, [reflection]), frame(0)];
  assert.equal(worker.rgbReport(confused, position).states[2], '綠');
  assert.equal(worker.rgbReport(confused, position, confused, [next]).states[2], null);
  const stable = [0, 1, 2, 3, 0].map(c => frame(c, [reflection]));
  assert.deepEqual(worker.rgbReport(stable, position, stable, [next]).states, ['紅', '綠', '藍', null]);
  const clean = [0, 1, 2, 3, 0].map(c => frame(c));
  assert.deepEqual(worker.rgbReport(clean, position, clean, [next]).states, ['紅', '綠', '藍', '熄滅']);
  const overlapping = worker.rgbReport(stable, position, stable, [{x: at.x, y: at.y + 2}]);
  assert.deepEqual(overlapping.states, [null, null, null, null]);
  assert.match(overlapping.reason, /太近/);
});

test('same channel increases can be white on blue or genuinely red; do not remap them by command', () => {
  for (const delta of [[150,101,12],[189,114,18],[171,114,17]]) {
    const off=frame(0), white=frame(0), red=frame(0);
    for(let dy=-4;dy<=4;dy++) for(let dx=-4;dx<=4;dx++) {
      if (dx*dx+dy*dy>16) continue;
      const k=3*((at.y+dy)*width+at.x+dx);
      for(let c=0;c<3;c++){
        off.crop[k+c]=255-delta[c];
        white.crop[k+c]=255;
        red.crop[k+c]=26+delta[c];
      }
    }
    const unclear=worker.rgbReport([off,white,white,white,off],at);
    assert.deepEqual(unclear.blueDelta,delta);
    assert.equal(unclear.states[2],null);
    const trueRed=worker.rgbReport([frame(0),frame(1),frame(2),red,frame(0)],at);
    assert.equal(trueRed.states[2],'紅');
    const halo=frame(3);
    for(let dy=-2;dy<=2;dy++) for(let dx=-2;dx<=2;dx++){
      const k=3*((at.y+dy)*width+at.x+dx);
      halo.crop.fill(255,k,k+3);
    }
    assert.equal(worker.rgbReport([frame(0),frame(1),frame(2),halo,frame(0)],at).states[2],'藍');
  }
});

test('white cores with wide colored halos, pad shift during OFF, and switched colors', () => {
  const wide = c => {
    const f=frame(0);
    for(let y=-7;y<=7;y++) for(let x=-7;x<=7;x++){
      const k=((at.y+y)*width+at.x+x)*3, r=Math.hypot(x,y);
      if(r<2.7)f.crop.fill(254,k,k+3);
      else if(r<=6.7 && c>=0)f.crop[k+c]=Math.round(244-14*r);
    }
    return f;
  };
  const final=frame(0);
  for (let y=0;y<2;y++) final.crop.fill(148,3*((at.y+y)*width+at.x),3*((at.y+y)*width+at.x+1));
  const lights=[frame(0),wide(2),wide(0),wide(1),final];
  const near=[{x:at.x,y:at.y+5},{x:at.x,y:at.y-5}];
  const report=worker.rgbReport(lights,at,lights,near);
  assert.deepEqual(report.states,['藍','紅','綠','熄滅']);
  assert.deepEqual(report.measured.map(m=>m.late.method),['halo','halo','halo','baseline']);
  assert.equal(worker.rgbReport([frame(0),wide(-1)],at).states[0],null);
});

test('standalone RGB action sequences commands, falls back to red, and leaves other LEDs testable', async () => {
  const app = fs.readFileSync(path.join(__dirname, '../assets/aoi.js'), 'utf8');
  const elements = new Map();
  const marks = [];
  const pen = {
    clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, stroke() {}, arc() {},
    fillRect() {}, fillText(label) { marks.push(label); }
  };
  class Element {
    width = 720;
    height = 480;
    options = [];
    dataset = {};
    children = [];
    getContext() { return pen; }
    setAttribute() {}
    replaceChildren(...children) { this.children = children; }
    append(...children) { this.children.push(...children); }
  }
  function element(id) {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  }
  const model = {h: [6, 0, 200, 0, 6, 200, 0, 0], points: Array.from({length: 104}, (_, i) => ({
    x: 200 + 6 * (i % 13), y: 200 + 6 * Math.floor(i / 13), pitch: 6
  }))};
  let time = 0;
  let visibleColor = 0;
  let nextColor = 0;
  let changedAt = 0;
  let activeLed = 1;
  const commands = Array.from({length: 4}, () => []);
  const order = [];
  const context = vm.createContext({
    document: {getElementById: element, createElement: () => new Element()},
    window: {addEventListener() {}}, performance: {now: () => time}, clearTimeout, model,
    fakeBoard(mode) {
      assert.equal(mode, 'rect_on');
      return {revision: 'matrix-constant'};
    },
    fakeSet(led, color) {
      if (led === 2) throw new Error('系統控制');
      commands[led - 1].push(color);
      order.push([led, color]);
      activeLed = led;
      if (time - changedAt >= 440) visibleColor = nextColor;
      nextColor = led === 4 || (led === 3 && color === 2) ? 0 : color;
      changedAt = time;
    },
    fakeSample(count) {
      return Array.from({length: count}, () => {
        time += 85;
        if (time - changedAt >= 440) visibleColor = nextColor;
        return frame(visibleColor, [], false, {x: at.x, y: at.y + 4 * (activeLed - 1)});
      });
    },
    fakeVision(action, args) { return worker[action](...args); }
  });
  vm.runInContext(app, context, {filename: 'aoi.js'});
  await vm.runInContext(`
    calibration = {model};
    requireCamera = () => {};
    board = fakeBoard;
    checkBoard = () => {};
    setRGB = fakeSet;
    sampleFrames = fakeSample;
    vision = fakeVision;
    scheduleTracking = () => {};
    $('rgb-calibrate').onclick();
  `, context);
  const rows = element('rgb-rows').children;
  assert.deepEqual(rows.filter((_, i) => i % 2).map(row => row.textContent.slice(0, 4)),
    ['PASS', 'SKIP', 'FAIL', 'SKIP']);
  assert.match(rows[5].textContent, /綠 → 熄滅/);
  assert.match(element('rgb-status').textContent, /2\/4/);
  assert.ok(marks.includes('RGB 1') && marks.includes('RGB 3') && !marks.includes('RGB 4'));
  assert.deepEqual(commands[0], [0, 2, 0, 2, 0, 0, 0, 1, 0, 2, 0, 3, 0, 0]);
  assert.deepEqual(commands[2], [0, 2, 0, 2, 0, 1, 0, 1, 0, 0, 0, 1, 0, 2, 0, 3, 0, 0, 3, 0, 2, 0, 1, 0, 0]);
  assert.equal(element('rgb-samples').children.length,3);
  assert.equal(vm.runInContext('rgbLog.length',context),24);
  assert.equal(vm.runInContext('rgbLog.every(r=>r.length===23)',context),true);
  assert.equal(element('verdict').value,'FAIL');
  assert.match(element('summary').textContent,/通過 1 · 不符 1 · 跳過 2/);
  const inconsistent=await vm.runInContext(`(async()=>{
    let round=0;
    recordRgb=()=>{};
    vision = async () => ({states: ++round===1 ? ['綠','綠','藍','熄滅'] : ['紅','綠','藍','熄滅']});
    withRgbCapture = async (led, inspect) => inspect(async (c, confirm) => confirm ? [{},{}] : {});
    return rgbTest(1,{},[]);
  })()`,context);
  assert.equal(inconsistent.state,'SKIP');
  assert.ok(order.findIndex(([led]) => led === 4) < order.findIndex(([led, color]) => led === 1 && color === 1));
});
