const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const app = fs.readFileSync(path.join(__dirname, '../assets/aoi.js'), 'utf8');
const regions = [0, 3, 6].flatMap((top, row) => [0, 5, 10].map((left, col) => ({
  label: `${'ABC'[row]}${col + 1}`, top, left,
  height: row === 2 ? 2 : 3, width: col === 2 ? 3 : 5
})));
const weakPass = {state: 'PASS', needsConfirmation: true};
const certainPass = {state: 'PASS'};
const skip = {state: 'SKIP'};
const fail = {state: 'FAIL'};

async function runCase(sequence) {
  class Element {
    children = [];
    options = [];
    dataset = {};
    replaceChildren(...children) { this.children = children; }
    append(...children) { this.children.push(...children); }
    setAttribute() {}
    getContext() { return {clearRect() {}}; }
  }
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  }
  const trials = [];
  let current = 0;
  const context = vm.createContext({
    document: {getElementById: element, createElement: () => new Element()},
    window: {addEventListener() {}},
    fakeBoard(mode, index, revision) {
      assert.ok(['rect_on', 'rect_off'].includes(mode));
      assert.equal(revision, current ? String(current) : '');
      return {revision: String(++current), regions};
    },
    fakeReadings(revision) {
      assert.equal(revision, String(current));
      return {readings: revision};
    },
    fakeVision(action, [reference, dark, lit, region]) {
      assert.equal(action, 'inspectRectangle');
      if (region.label !== 'B2') return {...certainPass};
      const result = sequence[trials.length];
      assert.ok(result, 'B2 should stop sampling after the expected number of rounds');
      trials.push({reference, dark, lit});
      return {...result};
    }
  });
  vm.runInContext(app, context, {filename: 'aoi.js'});
  const summary = await vm.runInContext(`
    requireCamera = () => {};
    calibration = {};
    board = fakeBoard;
    collectReadings = fakeReadings;
    vision = fakeVision;
    rectangleTest(false);
  `, context);
  const cell = element('block-rows').children[4].children[4];
  assert.equal(trials.length, sequence.length);
  return {trials, state: summary.state, cellState: cell.children[0].textContent, message: cell.children[1].textContent};
}

test('after SKIP, a provisional PASS needs a third capture and a new full-on reference', async () => {
  const result = await runCase([skip, weakPass, weakPass]);
  assert.equal(result.state, 'PASS');
  assert.equal(result.cellState, 'PASS');
  assert.equal(result.trials[1].reference, result.trials[0].reference);
  assert.equal(result.trials[2].reference, result.trials[1].lit);
  assert.match(result.message, /兩輪均確認/);
});

for (const disagreement of [skip, fail]) {
  test(`after SKIP and provisional PASS, a ${disagreement.state} confirmation keeps B2 at SKIP`, async () => {
    const result = await runCase([skip, weakPass, disagreement]);
    assert.equal(result.state, 'SKIP');
    assert.equal(result.cellState, 'SKIP');
    assert.match(result.message, /兩輪亮暗反應不一致/);
  });
}

test('an immediate provisional PASS still requires a confirmation capture', async () => {
  const result = await runCase([weakPass, certainPass]);
  assert.equal(result.state, 'PASS');
  assert.equal(result.trials[1].reference, result.trials[0].lit);
  assert.match(result.message, /兩輪均確認/);
});

test('a clear result after SKIP remains valid without an extra confirmation capture', async () => {
  const result = await runCase([skip, certainPass]);
  assert.equal(result.state, 'PASS');
});
