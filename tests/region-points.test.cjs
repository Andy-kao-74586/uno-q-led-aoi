const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const {inspectRegionPoints} = require('../assets/vision.js');

const sites = [44, 45, 46, 47, 48, 57, 58, 59, 60, 61, 70, 71, 72, 73, 74];
const baseline = Array.from({length: 104}, (_, i) => 54 + i % 8);
function readings(dimmed, gain = 1) {
  return Array.from({length: 8}, (_, f) => ({
    area: baseline.map((base, i) => base * (gain + .002 * f) * (dimmed.get(i) ?? 1))
  }));
}
const before = readings(new Map());
const after = readings(new Map(), 1.03);
test('locates four or five dark sites without seeing the commanded mask or the requested count', () => {
  for (const points of [sites.slice(0, 4), sites.slice(-5)]) {
    const observed = inspectRegionPoints(before, readings(new Map(points.map(i => [i, .74])), 1.07), after, sites);
    assert.deepEqual(observed.bits.flatMap((bit, i) => bit === 0 ? [i] : []), points);
    assert.equal(observed.bits[0], null);
    assert.equal(sites.filter(i => observed.bits[i] === 1).length, sites.length - points.length);
  }
});
test('failure to recover rejects entire trial without partial results', () => {
  const dark = new Map([[sites[0], .92], [sites[1], .70]]);
  const result = inspectRegionPoints(before, readings(dark), readings(new Map([[sites[1], .73]])), sites);
  assert.equal(result.state, 'SKIP');
  assert.equal(result.bits, undefined);
});
test('all 9 regions, multiple gains, 0/1/4/5 and whole region off have only binary outcomes', () => {
  for (const top of [0,3,6]) for (const left of [0,5,10]) {
    const zone = baseline.flatMap((_, i) => i%13>=left && i%13<left+5 &&
      Math.floor(i/13)>=top && Math.floor(i/13)<top+3 ? [i] : []);
    for (const count of [0,1,4,5,zone.length]) for (const gain of [.8,1.07,1.35]) {
      const levels = zone.map((i,k) => [i,k<count ? .75 + .02*(k%5) : .96 + .01*(k%6)]);
      const result = inspectRegionPoints(before, readings(new Map(levels),gain), after, zone);
      assert.equal(result.state,'OK',JSON.stringify({top,left,count,gain,result}));
      assert.deepEqual(zone.map(i=>result.bits[i]),zone.map((_,k)=> Number(k>=count)));
    }
  }
});
test('Otsu distinguishes former grey area when separated, rejects ambiguous or unstable inputs', () => {
  const dim = readings(new Map(sites.map((i,k)=>[i,k<4 ? .91 : 1.02])));
  const result = inspectRegionPoints(before,dim,after,sites);
  assert.equal(result.kind,'split');
  assert.deepEqual(sites.map(i=>result.bits[i]),sites.map((_,k)=> Number(k>=4)));
  const flat = readings(new Map(sites.map(i=>[i,.93])));
  const sat = before.map(f=>({area:f.area.map(()=>252)}));
  for (const args of [[before,flat,after],[before,dim.slice(0,4),after],
    [before,dim.slice(0,4).concat(before.slice(0,4)),after],[sat,sat,sat],[before,readings(new Map(),1.8),after]]) {
    const r = inspectRegionPoints(...args,sites);
    assert.equal(r.state,'SKIP');
    assert.equal(r.bits,undefined);
  }
});
async function browserScenario(mode) {
  const html = fs.readFileSync(path.join(__dirname, '../assets/index.html'), 'utf8');
  assert.match(html, /id="simulate-points"/);
  assert.doesNotMatch(html, /id="simulated"/);
  const app = fs.readFileSync(path.join(__dirname, '../assets/aoi.js'), 'utf8');
  const elements = new Map();
  class Element {
    style = {};
    setAttribute() {}
    options = [];
    dataset = {};
    children = [];
    getContext() { return {clearRect() {}}; }
    replaceChildren(...children) { this.children = children; }
    append(...children) { this.children.push(...children); }
  }
  function element(id) {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  }
  let step = 0;
  const commands = [];
  const dimmed = sites.slice(0, 4);
  const context = vm.createContext({
    document: {getElementById: element, createElement: () => new Element()},
    window: {addEventListener() {}},
    clearTimeout,
    fakeBoard(mode, index, token, level, count, trial) {
      commands.push([mode, index, token, count, trial, level]);
      return {revision: String(++step), regions: [{label: 'B2', top: 3, left: 5, height: 3, width: 5}],
        bits: baseline.map((_, i) => mode === 'rect_fault' && dimmed.includes(i) ? 0 : 1)};
    },
    fakeCapture(revision) {
      if (mode==='lost' && revision==='2') return {error:'追蹤中斷',relocalize:true};
      if (mode==='skip' || (mode==='retry' && step<3)) return {readings:before.slice(0,3)};
      const actual = mode==='wrong' ? sites.slice(1,5) : dimmed;
      return {readings: ['2','4'].includes(revision) ? readings(new Map(actual.map(i => [i, .70]))) : before};
    },
    fakeVision(action, args) {
      assert.equal(action, 'inspectRegionPoints');
      assert.equal(args.length, 4);
      assert.deepEqual([...args[3]], sites);
      return inspectRegionPoints(...args);
    }
  });
  vm.runInContext(app, context, {filename: 'aoi.js'});
  await vm.runInContext(`
    requireCamera = () => {};
    scheduleTracking = () => {};
    calibration = {};
    board = fakeBoard;
    collectReadings = fakeCapture;
    vision = fakeVision;
    $('simulate-zone').value = 'B2';
    $('fault-count').value = '4';
    $('matrix-light').value = 'low';
    $('simulate-points').onclick();
  `, context);
  return {element,commands};
}
test('the button checks measured locations against command only after capture, retaining low brightness', async () => {
  const {element,commands}=await browserScenario('pass');
  assert.equal(element('verdict').value, 'PASS',element('summary').textContent);
  assert.match(element('summary').textContent, /找對 4 顆/);
  assert.equal(element('measured-map').children.length,15);
  assert.deepEqual(commands, [['rect_on',0,'',undefined,undefined,2],['rect_fault',0,'1',4,'1',2],['rect_on',0,'2',undefined,undefined,2]]);
});
test('same count wrong positions must FAIL without retry',async()=>{
  const {element,commands}=await browserScenario('wrong');
  assert.equal(element('verdict').value,'FAIL');
  assert.equal(commands.length,3);
  assert.equal(element('measured-map').children.filter(c=>c.className.includes('mismatch')).length,2);
});
test('quality retry uses same seed; bad frames skip with no grid; tracking loss restores full light', async()=>{
  for (const mode of ['retry','skip','lost']) {
    const {element,commands}=await browserScenario(mode);
    assert.equal(commands.at(-1)[0],'rect_on');
    assert.equal(commands.length,mode==='lost'?3:5);
    assert.equal(commands.filter(c=>c[0]==='rect_fault').every(c=>c[4]==='1'),true);
    assert.equal(element('verdict').value,mode==='retry'?'PASS':'SKIP');
    assert.equal(element('point-maps').hidden,mode!=='retry');
  }
});
