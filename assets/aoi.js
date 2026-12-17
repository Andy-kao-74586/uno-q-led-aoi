'use strict';

const N = 104;
const COLS = 13;
const BLOCK_COUNT = 9;
const $ = id => document.getElementById(id);
const video = $('video');
const overlay = $('overlay');
const outlines = overlay.getContext('2d');
const captureCanvas = document.createElement('canvas');
const pixels = captureCanvas.getContext('2d', {willReadFrequently: true});
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const colors = {ok: '#5dd9b3', warning: '#ffc266', bad: '#ff8b91'};
let stream = null;
let calibration = null;
let shownBits = null;
let busy = false;
let visionWorker;
let analysisId = 0;
let pending;
let previousFrame = -1;
let trackingTimer;
let trackingJob;
let missedFrames = 0;
let needsRelock = false;
let suiteResults;
let powerPending = false;
let activeRegion = null;
let exposure = null;
let pauseLocate = false;
let frameTiming;
let diagnosticLog = null;
const rgbLocations = new Map();
const rgbLog = [];
const rgbNames = ['紅','綠','藍','熄滅'];

function status(message) {
  $('status').textContent = message;
}

function verdict(value) {
  $('verdict').value = value;
  $('verdict').dataset.state = value;
}

function coordinate(i) {
  return `#${i + 1}（${Math.floor(i / COLS) + 1}，${i % COLS + 1}）`;
}

function setControls() {
  const cameraReady = stream?.getVideoTracks().some(track => track.readyState === 'live');
  $('start').disabled = busy;
  $('cameras').disabled = busy || $('cameras').options.length < 2;
  $('locate').disabled = busy || !cameraReady;
  $('orientation').disabled = busy && $('verdict').value !== '定位中';
  $('exposure-mode').disabled = busy || !cameraReady || !exposure ||
    !(exposure.compensation || exposure.manual);
  $('exposure-input').disabled = busy || !cameraReady;
  $('matrix-light').disabled = busy || !cameraReady;
  $('pause-locate').hidden = !(busy && $('verdict').value === '定位中');
  $('batch').disabled = $('suite').disabled =
    busy || !cameraReady || !calibration || missedFrames > 0;
  $('simulate-block').disabled = $('batch').disabled;
  $('rgb-calibrate').disabled = $('batch').disabled;
  $('simulate-zone').disabled = busy;
  $('diag-run').disabled = $('batch').disabled;
  $('diag-zone').disabled = $('diag-unchanged').disabled = busy;
  $('diag-csv').disabled = busy || !diagnosticLog?.rows.length;
  $('simulate-points').disabled = $('batch').disabled;
  $('fault-count').disabled = busy;
}

function draw(geometry = calibration?.model) {
  $('pose-legend').hidden = !!shownBits;
  $('point-legend').hidden = !shownBits;
  outlines.clearRect(0, 0, overlay.width, overlay.height);
  if (!geometry) return;
  const points = geometry.points;
  outlines.lineWidth = Math.max(1.4, overlay.width / 580);
  outlines.strokeStyle = colors.ok;
  outlines.beginPath();
  for (const [order, i] of [0, COLS - 1, N - 1, N - COLS].entries()) {
    const {x, y} = points[i];
    if (order === 0) outlines.moveTo(x, y);
    else outlines.lineTo(x, y);
  }
  outlines.closePath();
  outlines.stroke();
  if (activeRegion) {
    const {top, left, height, width, label} = activeRegion;
    const first = top * COLS + left;
    const last = first + (height - 1) * COLS + width - 1;
    const corners = [first, first + width - 1, last, last - width + 1].map(i => points[i]);
    const center = corners.reduce((sum, p) => ({x: sum.x + p.x / 4, y: sum.y + p.y / 4}), {x: 0, y: 0});
    outlines.strokeStyle = outlines.fillStyle = colors.warning;
    outlines.lineWidth *= 1.65;
    outlines.beginPath();
    corners.forEach((p, i) => {
      const across = corners[i ^ 1], down = corners[i ^ 3];
      const x = p.x + .28 * ((p.x - across.x) / (width - 1) + (p.x - down.x) / (height - 1));
      const y = p.y + .28 * ((p.y - across.y) / (width - 1) + (p.y - down.y) / (height - 1));
      if (i === 0) outlines.moveTo(x, y);
      else outlines.lineTo(x, y);
    });
    outlines.closePath();
    outlines.stroke();
    outlines.font = `bold ${Math.max(13, overlay.width / 67)}px system-ui`;
    outlines.fillText(label, center.x, center.y);
    return;
  }
  for (const [i, p] of points.entries()) {
    const bit = shownBits?.[i];
    if (shownBits && bit == null) continue;
    outlines.strokeStyle = shownBits ? (bit ? '#6db5ff' : '#99a9bf') :
      (p.inferred ? colors.warning : colors.ok);
    outlines.beginPath();
    outlines.arc(p.x, p.y, Math.max(2, p.pitch * .24), 0, 2 * Math.PI);
    outlines.stroke();
  }
  const origin = points[0];
  outlines.fillStyle = colors.ok;
  outlines.font = `bold ${Math.max(12, overlay.width / 67)}px system-ui`;
  outlines.fillText('#1', Math.min(origin.x + 6, overlay.width - 30), Math.max(13, origin.y - 7));
  const marks = [];
  for (const [led, {u, v}] of rgbLocations) {
    const h = geometry.h;
    const z = 1 + h[6] * u + h[7] * v;
    if (z <= .22) continue;
    const x = (h[0] * u + h[1] * v + h[2]) / z;
    const y = (h[3] * u + h[4] * v + h[5]) / z;
    if (x < 0 || y < 0 || x >= overlay.width || y >= overlay.height) continue;
    marks.push({led, x, y});
  }
  marks.sort((a, b) => a.y - b.y);
  const labelGap = Math.max(15, overlay.width / 64);
  let lastY = 14 - labelGap;
  for (const [i, {led, x, y}] of marks.entries()) {
    outlines.strokeStyle = outlines.fillStyle = colors.warning;
    const textX = Math.min(x + 12, overlay.width - 57);
    const availableY = overlay.height - 6 - (marks.length - 1 - i) * labelGap;
    const textY = Math.max(lastY + labelGap, Math.min(y, availableY));
    outlines.beginPath();
    outlines.arc(x, y, Math.max(3, overlay.width / 280), 0, 2 * Math.PI);
    outlines.stroke();
    outlines.beginPath();
    outlines.moveTo(x, y);
    outlines.lineTo(textX - 2, textY - 4);
    outlines.stroke();
    outlines.fillText(`RGB ${led}`, textX, textY);
    lastY = textY;
  }
}

function clearResults(message = '定位完成後可開始檢測。') {
  shownBits = null;
  $('point-maps').hidden = true;
  $('summary').textContent = message;
  $('details').hidden = true;
  $('batch-detail').hidden = true;
  $('batch-progress').hidden = true;
  draw();
}

function clearSuite() {
  $('suite-details').hidden = true;
  $('power-check').hidden = true;
  suiteResults = null;
  powerPending = false;
}

function clearRgbResults() {
  rgbLocations.clear();
  rgbLog.length = 0;
  $('rgb-evidence').hidden = true;
  $('rgb-samples').replaceChildren();
  $('rgb-report').hidden = true;
  $('rgb-rows').replaceChildren();
}

function addPair(list, label, value) {
  const term = document.createElement('dt');
  const description = document.createElement('dd');
  term.textContent = label;
  description.textContent = value;
  if (list.id === 'measurements') {
    const group = document.createElement('div');
    group.append(term, description);
    list.append(group);
  } else {
    list.append(term, description);
  }
}

const percent = v => v === null ? '—' : `${(100 * v).toFixed(1)}%`;
const locationList = values => values.length ? values.map(coordinate).join('、') : '無';

function showBlockReport(regions, results, issue, indicatorAvailable, simulatedRegion) {
  const counts = {PASS: 0, FAIL: 0, SKIP: BLOCK_COUNT - regions.length};
  const rows = $('block-rows');
  rows.replaceChildren();
  for (const {label, top, left, height, width} of regions) {
    const result = results.get(label) || {state: 'SKIP', text: '未完成拍攝'};
    counts[result.state]++;
    const line = document.createElement('tr');
    const name = document.createElement('th');
    name.scope = 'row';
    name.textContent = label === simulatedRegion ? `${label}（模擬故障）` : label;
    line.append(name);
    const range = document.createElement('td');
    range.textContent = `第 ${top + 1}–${top + height} 列、第 ${left + 1}–${left + width} 欄`;
    line.append(range);
    for (const [raw, adjusted] of [[result.darkRatio, result.darkAdjusted], [result.litRatio, result.litAdjusted]]) {
      const cell = document.createElement('td');
      cell.textContent = percent(raw ?? null);
      if (adjusted !== undefined) {
        const corrected = document.createElement('p');
        corrected.textContent = `校正 ${percent(adjusted)}`;
        cell.append(corrected);
      }
      line.append(cell);
    }
    const detail = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.dataset.state = result.state;
    badge.textContent = result.state;
    const message = document.createElement('p');
    message.textContent = result.text;
    detail.append(badge, message);
    line.append(detail);
    rows.append(line);
  }
  const outcome = counts.FAIL ? 'FAIL' : counts.SKIP ? 'SKIP' : 'PASS';
  verdict(outcome);
  const mode = simulatedRegion ? `故障模擬（${simulatedRegion} 保持亮著） · ` : '';
  $('summary').textContent = `${mode}矩形區塊通過 ${counts.PASS}/${BLOCK_COUNT} · 異常 ${counts.FAIL} · 待確認 ${counts.SKIP}。${issue}`;
  $('details').hidden = false;
  $('batch-detail').hidden = !regions.length;
  const measurements = $('measurements');
  measurements.replaceChildren();
  $('positions').replaceChildren();
  addPair(measurements, '通過', counts.PASS);
  addPair(measurements, '異常', counts.FAIL);
  addPair(measurements, '待確認', counts.SKIP);
  $('metric-note').textContent = '以全亮參考為 100%。每欄同時顯示實測亮度及曝光校正後的亮度。' +
    (indicatorAvailable ? '' : '板載 RGB 狀態燈未確認，判定以網頁為準。');
  return outcome;
}

async function indicator(state) {
  try {
    const params = new URLSearchParams({state});
    const response = await fetch(`/indicator?${params}`, {method: 'POST', signal: AbortSignal.timeout(1200)});
    return response.ok && (await response.json()).ok === true;
  } catch {
    return false;
  }
}

async function board(mode, n = 0, token = '', level = 4, count = 4, trial = '') {
  const params = new URLSearchParams({mode, n, token});
  const isRectangle = ['rect_on', 'rect_off', 'rect_fault'].includes(mode);
  if (isRectangle) params.set('level', level);
  if (mode === 'rect_fault') params.set('count', count);
  if (mode === 'rect_fault' && trial) params.set('trial', trial);
  let response;
  try {
    response = await fetch(`/matrix?${params}`, {cache: 'no-store', signal: AbortSignal.timeout(6000)});
  } catch {
    throw new Error('無法連到 UNO Q。請確認 App 已 Run 且 SSH 轉發仍連線。');
  }
  if (!response.ok) throw new Error(`UNO Q API 回覆 HTTP ${response.status}。請確認替換後已重新 Run。`);
  const result = await response.json();
  if (!result.ok) throw new Error(result.error || 'UNO Q 未確認 LED 指令。');
  if (isRectangle && result.level !== level) {
    throw new Error('矩陣亮度未確認。請更新 python/main.py 並重新 Run。');
  }
  if (typeof result.revision !== 'string' || (mode !== 'state' &&
      (!Array.isArray(result.bits) || result.bits.length !== N || result.bits.some(v => v !== 0 && v !== 1)))) {
    throw new Error('UNO Q API 版本不符。請更新 python/main.py 後重新 Run。');
  }
  return result;
}

async function checkBoard(revision) {
  if ((await board('state')).revision !== revision) {
    throw new Error('擷取時有其他指令改變矩陣。請關閉其他控制頁面後重試。');
  }
}

function vision(action, args, transfer = []) {
  if (!visionWorker) {
    visionWorker = new Worker('vision.js?v=26');
    visionWorker.onmessage = ({data}) => {
      if (data.id !== pending?.id) return;
      const request = pending;
      pending = null;
      clearTimeout(request.timer);
      if (data.failure) request.reject(new Error(`影像處理失敗：${data.failure}`));
      else request.resolve(data.result);
    };
    visionWorker.onerror = () => {
      if (pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error('影像處理無法載入。請確認 assets/vision.js 已部署。'));
        pending = null;
      }
      visionWorker.terminate();
      visionWorker = null;
    };
  }
  return new Promise((resolve, reject) => {
    const id = ++analysisId;
    const timer = setTimeout(() => {
      visionWorker.terminate();
      visionWorker = null;
      pending = null;
      reject(new Error('影像處理逾時。請重新定位。'));
    }, 8000);
    pending = {id, timer, resolve, reject};
    visionWorker.postMessage({id, action, args}, transfer);
  });
}

function requireCamera() {
  if (!stream || video.readyState < 2 || !stream.getVideoTracks().some(track => track.readyState === 'live')) {
    throw new Error('攝影機沒有畫面。請重新開啟相機。');
  }
}

async function nextFrame() {
  requireCamera();
  return new Promise((resolve, reject) => {
    let handle;
    const hasVideoCallback = typeof video.requestVideoFrameCallback === 'function';
    const timer = setTimeout(() => {
      if (hasVideoCallback) video.cancelVideoFrameCallback(handle);
      else cancelAnimationFrame(handle);
      reject(new Error('收不到新相機畫面。請保持頁面在前景並重新開啟相機。'));
    }, 2100);
    function gotFrame(now, {mediaTime, presentedFrames, captureTime}) {
      if (mediaTime === previousFrame) {
        schedule();
        return;
      }
      clearTimeout(timer);
      previousFrame = mediaTime;
      frameTiming = {now, mediaTime, presentedFrames, captureTime};
      resolve();
    }
    function schedule() {
      handle = hasVideoCallback ? video.requestVideoFrameCallback(gotFrame) :
        requestAnimationFrame(now => gotFrame(now, {mediaTime: video.currentTime}));
    }
    schedule();
  });
}

async function capture(color = false) {
  const w = captureCanvas.width, h = captureCanvas.height;
  await nextFrame();
  pixels.drawImage(video, 0, 0, w, h);
  const rgba = pixels.getImageData(0, 0, w, h).data;
  const image = new Float32Array(w * h);
  for (let i = 0, j = 0; i < image.length; i++, j += 4) {
    image[i] = .12 * rgba[j] + .33 * rgba[j + 1] + .55 * rgba[j + 2];
  }
  return color ? {luma: image, rgba} : image;
}

function exposureRange(range) {
  if (!Number.isFinite(range?.min) || !Number.isFinite(range?.max) || range.min >= range.max) return null;
  const step = Number.isFinite(range.step) && range.step > 0 ? range.step : 'any';
  return {min: range.min, max: range.max, step};
}

function formatExposure(mode, value) {
  if (!Number.isFinite(value)) return '—';
  if (mode === 'manual') return `${Number((value / 10).toFixed(2))} ms`;
  return `${value > 0 ? '+' : ''}${Number(value.toFixed(2))} EV`;
}

function showExposure(mode, settings) {
  const range = exposure?.[mode];
  $('exposure-mode').value = mode;
  $('exposure-slider').hidden = !range;
  if (!range) return;
  const slider = $('exposure-input');
  Object.assign(slider, range);
  const key = mode === 'manual' ? 'exposureTime' : 'exposureCompensation';
  const displayDefault = mode === 'manual' ? 50 : 0;
  slider.value = Math.min(range.max, Math.max(range.min, settings[key] ?? displayDefault));
  $('exposure-label').textContent = mode === 'manual' ? '曝光時間' : '曝光補償';
  $('exposure-value').value = formatExposure(mode, Number(slider.value));
}

function configureExposure(track) {
  const caps = track.getCapabilities?.() || {};
  const settings = track.getSettings();
  const modes = caps.exposureMode || [];
  const base = track.getConstraints?.() || {};
  const autoMode = ['continuous', 'single-shot'].find(mode => modes.includes(mode));
  const controllable = typeof track.applyConstraints === 'function';
  const manual = controllable && modes.includes('manual') ? exposureRange(caps.exposureTime) : null;
  exposure = {
    base, last: base, autoMode, manual,
    mode: manual && settings.exposureMode === 'manual' ? 'manual' : 'auto',
    compensation: controllable ? exposureRange(caps.exposureCompensation) : null,
    defaultEV: settings.exposureCompensation
  };
  $('exposure-compensation').disabled = !exposure.compensation;
  $('exposure-manual').disabled = !exposure.manual;
  showExposure(exposure.mode, settings);
  $('exposure-note').textContent = exposure.compensation || exposure.manual ?
    '光點連成一片時，先降低曝光補償或縮短曝光時間。' :
    '這個鏡頭未提供網頁曝光控制。可選「降亮」減少光暈。';
  $('camera-settings').hidden = false;
}

function resetAfterLightChange() {
  calibration = null;
  missedFrames = 0;
  needsRelock = false;
  clearSuite();
  clearResults('光線設定已變更。確認光點分開後，按「重新自動定位」。');
  verdict('待定位');
  status('調整時請看相機預覽，讓點與點之間的暗縫清楚可見。');
}

async function applyExposure(mode, value) {
  const range = exposure?.[mode];
  if (!exposure || (mode !== 'auto' && !range)) return;
  const track = stream.getVideoTracks()[0];
  const request = {};
  if (mode === 'manual') {
    request.exposureMode = 'manual';
    request.exposureTime = value;
  } else {
    if (exposure.autoMode) request.exposureMode = exposure.autoMode;
    if (exposure.compensation) {
      request.exposureCompensation = mode === 'compensation' ? value :
        exposure.defaultEV ?? Math.max(exposure.compensation.min, Math.min(exposure.compensation.max, 0));
    }
  }
  const constraints = Object.keys(request).length ? {
    ...exposure.base, advanced: [...(exposure.base.advanced || []), request]
  } : exposure.base;
  resetAfterLightChange();
  try {
    await track.applyConstraints(constraints);
    const actual = track.getSettings();
    if (Object.entries(request).some(([key, expected]) => {
      if (key === 'exposureMode') return actual[key] !== expected;
      const settingsRange = key === 'exposureTime' ? exposure.manual : exposure.compensation;
      const tolerance = Number(settingsRange?.step) / 2 || .01;
      return !Number.isFinite(actual[key]) || Math.abs(actual[key] - expected) > tolerance;
    })) throw new Error('Exposure settings did not match');
    exposure.mode = mode;
    exposure.last = constraints;
    showExposure(mode, actual);
    const key = mode === 'manual' ? 'exposureTime' : 'exposureCompensation';
    $('exposure-note').textContent = mode === 'auto' ?
      (exposure.autoMode ? '已恢復相機自動曝光。' : '已恢復相機預設曝光設定。') :
      `相機目前回報 ${formatExposure(mode, actual[key])}。`;
  } catch {
    await track.applyConstraints(exposure.last).catch(() => {});
    showExposure(exposure.mode, track.getSettings());
    $('exposure-note').textContent = '鏡頭未確認這個曝光設定，可試著調低矩陣亮度。';
  }
}

function regionLightLevel() {
  const light = $('matrix-light').value;
  return light === 'low' ? 2 : light === 'normal' ? 7 : 4;
}

function showMatrixReference() {
  const light = $('matrix-light').value;
  return light === 'reduced' || light === 'low' ?
    board('rect_on', 0, '', regionLightLevel()) : board('on');
}

async function changeMatrixLight() {
  await showMatrixReference();
  resetAfterLightChange();
}

async function acquireCamera(deviceId) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('請在 Ubuntu 的 Chrome 使用 http://localhost:7000 開啟頁面。');
  }
  stream?.getTracks().forEach(track => track.stop());
  stream = null;
  exposure = null;
  $('camera-settings').hidden = true;
  video.srcObject = null;
  video.hidden = true;
  $('placeholder').hidden = false;
  calibration = null;
  needsRelock = false;
  clearResults();
  const options = {width: {ideal: 1280}, height: {ideal: 720}, frameRate: {ideal: 30}};
  if (deviceId) options.deviceId = {exact: deviceId};
  try {
    stream = await navigator.mediaDevices.getUserMedia({video: options, audio: false});
  } catch (error) {
    if (error.name === 'NotAllowedError') throw new Error('Chrome 相機權限未開啟。請允許後再試。');
    if (error.name === 'NotReadableError') throw new Error('攝影機無法讀取。請關閉其他使用相機的應用程式。');
    if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') throw new Error('找不到指定的攝影機。請確認 USB 連線。');
    throw error;
  }
  const track = stream.getVideoTracks()[0];
  video.srcObject = stream;
  try {
    await video.play();
    if (!video.videoWidth || !video.videoHeight) throw new Error('沒有收到相機有效尺寸。');
  } catch (error) {
    stream.getTracks().forEach(item => item.stop());
    stream = null;
    video.srcObject = null;
    throw error;
  }
  const scale = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight));
  overlay.width = captureCanvas.width = Math.round(video.videoWidth * scale);
  overlay.height = captureCanvas.height = Math.round(video.videoHeight * scale);
  $('stage').style.aspectRatio = `${captureCanvas.width} / ${captureCanvas.height}`;
  previousFrame = -1;
  video.hidden = false;
  $('placeholder').hidden = true;
  configureExposure(track);
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter(item => item.kind === 'videoinput');
  $('cameras').replaceChildren(...devices.map((item, i) => new Option(item.label || `攝影機 ${i + 1}`, item.deviceId)));
  $('cameras').value = track.getSettings().deviceId || '';
  track.addEventListener('ended', () => {
    if (stream?.getVideoTracks()[0] !== track) return;
    clearTimeout(trackingTimer);
    calibration = null;
    exposure = null;
    $('camera-settings').hidden = true;
    needsRelock = false;
    status('攝影機已中斷。請重新開啟攝影機。');
    verdict('SKIP');
    clearResults('相機中斷。');
    setControls();
  });
}

async function trackFrame(model, color = false, area = false) {
  const image = await capture(color);
  const time = previousFrame;
  const w = captureCanvas.width, h = captureCanvas.height;
  const data = color ?
    await vision('trackColor', [image.luma, image.rgba, w, h, model], [image.luma.buffer, image.rgba.buffer]) :
    await vision('track', [image, w, h, model, area], [image.buffer]);
  return {...data, time};
}

async function autoLocate(preserveReport = false, maxWait = 30000, fullCommand = null) {
  requireCamera();
  calibration = null;
  needsRelock = false;
  missedFrames = 0;
  pauseLocate = false;
  if (!preserveReport) {
    clearSuite();
    clearRgbResults();
    clearResults();
    verdict('定位中');
  } else {
    shownBits = null;
    draw(null);
  }
  setControls();
  status('正在用全亮矩陣定位。請讓整片板子入鏡，光點黏在一起時稍微拉遠。');
  const light = $('matrix-light').value;
  let command = fullCommand || await showMatrixReference();
  let dimTried = Boolean(fullCommand) || ['normal', 'reduced', 'low'].includes(light);
  const w = captureCanvas.width, h = captureCanvas.height;
  await wait(350);
  const startedAt = performance.now();
  let attempts = 0;
  let lastIssue = '';
  while (!pauseLocate && performance.now() - startedAt < maxWait) {
    attempts++;
    if (!dimTried && performance.now() - startedAt >= Math.min(4000, maxWait * .5)) {
      dimTried = true;
      try {
        command = await board('locate_dim', 0, command.revision);
        status('正在降低全亮矩陣的亮度，繼續辨識完整格線。');
      } catch (error) {
        await checkBoard(command.revision).catch(() => { throw error; });
      }
      await wait(350);
    }
    const orientation = $('orientation').value || 'auto';
    const first = await capture(true);
    const model = await vision('locateFull', [first.luma, first.rgba, w, h, orientation],
      [first.luma.buffer, first.rgba.buffer]);
    if (!model.error) {
      draw(model);
      const readings = [];
      let pose = model;
      for (let i = 0; !pauseLocate && i < 7 && readings.length < 3; i++) {
        const next = await capture(true);
        const tracked = await vision('trackFullReference', [next.luma, next.rgba, w, h, pose, orientation],
          [next.luma.buffer, next.rgba.buffer]);
        if (tracked.error) {
          lastIssue = tracked.error;
          continue;
        }
        readings.push(tracked);
        pose = tracked.model;
        draw(pose);
      }
      const result = readings.length === 3 ?
        await vision('calibrateFull', [readings]) :
        {error: lastIssue || '全亮格線尚未確認，請讓板子短暫停在畫面中。'};
      if (orientation !== ($('orientation').value || 'auto')) continue;
      if (!result.error) {
        await checkBoard(command.revision);
        if (pauseLocate) break;
        requireCamera();
        calibration = result;
        status(`全亮定位完成，光點間距約 ${result.model.quality.pitch.toFixed(0)} 像素。可手持移動，請保持光點分開。`);
        if (!preserveReport) {
          verdict('可檢測');
          $('summary').textContent = '可以開始矩形區塊亮暗檢測。';
        }
        draw();
        return;
      }
      lastIssue = result.error;
      draw();
    } else {
      lastIssue = model.error;
    }
    if (attempts > 1) status(lastIssue);
    await wait(250);
  }
  if (pauseLocate) {
    draw(null);
    verdict('待定位');
    $('summary').textContent = '調整光線後，按「重新自動定位」。';
    status('定位暫停，現在可調整曝光與矩陣亮度。');
    return;
  }
  throw new Error(lastIssue || '找不到全亮格線，請調整取景後重新定位。');
}

async function collectReadings(revision, activeCalibration, area = false, settleMs = 230) {
  const readings = [];
  const settledAt = performance.now() + settleMs;
  let consecutiveMisses = 0;
  for (let attempts = 0; attempts < 36 && readings.length < 8; attempts++) {
    const frameStarted = performance.now();
    const frame = await trackFrame(activeCalibration.model, false, area);
    if (frame.error) {
      if (frameStarted < settledAt || ++consecutiveMisses < 2) continue;
      return {error: frame.error, relocalize: true};
    }
    consecutiveMisses = 0;
    activeCalibration.model = frame.model;
    draw();
    if (frameStarted >= settledAt) readings.push(area ? {area: frame.area} :
      {contrast: frame.contrast, compact: frame.compact});
  }
  await checkBoard(revision);
  requireCamera();
  return {readings};
}

function renderRegionMap(id, width, sites, values, compare) {
  const map = $(id);
  map.style.gridTemplateColumns = `repeat(${width}, 36px)`;
  map.replaceChildren(...sites.map(i => {
    const cell = document.createElement('span');
    const mismatch = compare && values[i] !== compare[i];
    cell.className = 'dot ' + (values[i] ? 'on' : 'off') + (mismatch ? ' mismatch' : '');
    cell.textContent = String(i + 1);
    cell.title = coordinate(i) + (values[i] ? ' 亮' : ' 暗') + (mismatch ? '，與預期不符' : '');
    cell.setAttribute('aria-label', cell.title);
    return cell;
  }));
}

async function simulateRegionPoints(label, count) {
  requireCamera();
  if (!calibration) throw new Error('請先完成自動定位。');
  clearSuite();
  clearRgbResults();
  clearResults('正在拍攝模擬前的全亮參考…');
  verdict('區內暗點檢測中');
  const level = regionLightLevel();
  let revision;
  let darkActive = false;
  async function capturePoints(settle) {
    const capture = await collectReadings(revision, calibration, true, settle);
    if (capture.error) {
      needsRelock = Boolean(capture.relocalize);
      if (needsRelock) calibration = null;
      throw new Error(capture.error);
    }
    return capture.readings;
  }
  try {
    const initial = await board('rect_on', 0, '', level);
    revision = initial.revision;
    const index = initial.regions?.findIndex(region => region.label === label);
    if (!(index >= 0)) throw new Error('區塊資料不完整，請確認網頁及控制端已更新。');
    const region = initial.regions[index];
    const sites = [];
    for (let y = region.top; y < region.top + region.height; y++) {
      for (let x = region.left; x < region.left + region.width; x++) sites.push(y * COLS + x);
    }
    let optical, pattern, firstPattern;
    for (let attempt = 0; attempt < 2; attempt++) {
      const settle = attempt ? 650 : 400;
      if (attempt) $('summary').textContent = `${optical.error}。正在重拍同一圖案…`;
      const before = await capturePoints(settle);
      $('summary').textContent = `${attempt ? '重拍' : '拍攝'} ${label} 區內亮暗…`;
      pattern = await board('rect_fault', index, revision, level, count, initial.revision);
      revision = pattern.revision;
      darkActive = true;
      const dimmed = await capturePoints(settle);
      revision = (await board('rect_on', 0, revision, level)).revision;
      darkActive = false;
      const restored = await capturePoints(settle);
      optical = await vision('inspectRegionPoints', [before, dimmed, restored, sites]);
      if (attempt && firstPattern.bits.some((v, i) => v !== pattern.bits[i]))
        throw new Error('重拍圖案已變更，請確認網頁和控制端版本相符。');
      if (optical.state === 'OK') break;
      firstPattern = pattern;
    }
    const {bits} = optical;
    if (optical.state !== 'OK' || !bits || sites.some(i => bits[i] !== 0 && bits[i] !== 1))
      throw new Error(`${label} 重拍後仍無法判讀。${optical.error || '請重新定位'}。`);
    // The command is used for grading only. A mismatch never triggers another try.
    shownBits = bits;
    const expected = sites.filter(i => pattern.bits[i] === 0);
    const detected = sites.filter(i => bits[i] === 0);
    const hits = expected.filter(i => bits[i] === 0);
    const misses = expected.filter(i => bits[i] === 1);
    const extra = detected.filter(i => pattern.bits[i] === 1);
    verdict(misses.length || extra.length ? 'FAIL' : 'PASS');
    $('summary').textContent = `${label} 模擬 ${expected.length} 顆暗點 · 相機判暗 ${detected.length} 顆 · 找對 ${hits.length} 顆。` +
      (firstPattern ? '（重拍一次）' : '');
    $('details').hidden = false;
    $('measurements').replaceChildren();
    $('positions').replaceChildren();
    addPair($('measurements'), '相機判亮', sites.length - detected.length);
    addPair($('measurements'), '相機判暗', detected.length);
    addPair($('measurements'), '漏檢', misses.length);
    addPair($('measurements'), '誤報', extra.length);
    addPair($('measurements'), '判讀正確率', percent(1 - (misses.length + extra.length) / sites.length));
    addPair($('positions'), '模擬熄滅', locationList(expected));
    addPair($('positions'), '相機判暗', locationList(detected));
    addPair($('positions'), '漏檢', locationList(misses));
    addPair($('positions'), '誤報暗點', locationList(extra));
    renderRegionMap('planned-map', region.width, sites, pattern.bits);
    renderRegionMap('measured-map', region.width, sites, bits, pattern.bits);
    $('point-maps').hidden = false;
    const method = optical.kind === 'split' ? 'Otsu 分界 ' + percent(optical.threshold) :
      (optical.kind === 'bright' ? '全區亮' : '全區暗');
    $('metric-note').textContent = `${label} 共 ${sites.length} 顆 · ${method}。藍色亮、灰色暗，紅框標出與指令不符的位置。數字為 LED 編號。`;
    draw();
  } finally {
    if (darkActive) await board('rect_on', 0, revision, level);
  }
}

async function rectangleTest(useIndicator = true, simulatedRegion = '') {
  requireCamera();
  if (!calibration) throw new Error('請先完成自動定位。');
  clearResults('正在拍攝全亮參考…');
  verdict('區塊檢測中');
  const progress = $('batch-progress');
  progress.hidden = false;
  progress.value = 0;
  const runningIndicator = useIndicator ? indicator('running') : Promise.resolve(true);
  const results = new Map();
  const level = regionLightLevel();
  let regions = [];
  let issue = '';
  let revision;
  let darkActive = false;
  let recovered = false;
  async function sample() {
    const capture = await collectReadings(revision, calibration, true);
    if (capture.error) {
      needsRelock = Boolean(capture.relocalize);
      throw new Error(capture.error);
    }
    return capture.readings;
  }
  async function measure(index, region, reference, retest = false) {
    const step = `第 ${index + 1}/${BLOCK_COUNT} 區 · ${region.label}${retest ? ' 複測' : ''}`;
    const stuckOn = region.label === simulatedRegion;
    $('summary').textContent = `${step} ${stuckOn ? '模擬無法熄滅' : '熄滅'}`;
    revision = (await board(stuckOn ? 'rect_on' : 'rect_off', stuckOn ? 0 : index, revision, level)).revision;
    darkActive = !stuckOn;
    const dark = await sample();
    $('summary').textContent = `${step} 重新點亮`;
    revision = (await board('rect_on', 0, revision, level)).revision;
    darkActive = false;
    const lit = await sample();
    const result = await vision('inspectRectangle', [reference, dark, lit, region]);
    return {result, lit};
  }
  async function retryAfterRelock(operation) {
    try {
      return await operation(false);
    } catch (error) {
      if (!needsRelock || recovered) throw error;
      recovered = true;
      $('summary').textContent = activeRegion ?
        `${activeRegion.label} 暫停。重新找到矩陣後會再測這一區。` :
        '全亮參考暫停。重新找到矩陣後會再拍一次。';
      const full = await board('rect_on', 0, revision, level);
      revision = full.revision;
      darkActive = false;
      try {
        await autoLocate(true, 8000, full);
      } catch (locateError) {
        needsRelock = true;
        throw locateError;
      }
      return operation(true);
    }
  }
  try {
    const initial = await board('rect_on', 0, '', level);
    revision = initial.revision;
    if (!Array.isArray(initial.regions) || initial.regions.length !== BLOCK_COUNT ||
        initial.regions.some(region => !region || typeof region.label !== 'string' ||
          ![region.top, region.left, region.height, region.width].every(Number.isInteger) ||
          region.top < 0 || region.left < 0 || region.height < 2 || region.width < 2 ||
          region.top + region.height > N / COLS || region.left + region.width > COLS)) {
      throw new Error('區塊設定不完整。請確認 Python 與網頁檔案已更新。');
    }
    regions = initial.regions;
    if (simulatedRegion && !regions.some(region => region.label === simulatedRegion)) {
      throw new Error('請選擇目前矩陣上的模擬區塊。');
    }
    let reference = await retryAfterRelock(sample);
    for (const [index, region] of regions.entries()) {
      activeRegion = region;
      draw();
      const {result, lit} = await retryAfterRelock(async relocked => {
        if (relocked) reference = await sample();
        let candidate = await measure(index, region, reference);
        if (candidate.result.state === 'SKIP') {
          candidate = await measure(index, region, reference, true);
        }
        if (!candidate.result.needsConfirmation) return candidate;
        const confirmed = await measure(index, region, candidate.lit, true);
        if (confirmed.result.state !== 'PASS') {
          return {
            result: {...candidate.result, state: 'SKIP', text: '兩輪亮暗反應不一致'},
            lit: confirmed.lit
          };
        }
        confirmed.result.text = '兩輪均確認變暗並恢復亮起';
        return confirmed;
      });
      if (result.state === 'PASS') reference = lit;
      results.set(region.label, result);
      progress.value = results.size;
    }
  } catch (error) {
    issue = error.message;
  } finally {
    if (darkActive) {
      try {
        await board('rect_on', 0, revision, level);
      } catch (error) {
        issue += ` 恢復全亮未確認。${error.message}`;
      }
    }
    activeRegion = null;
    if (needsRelock) calibration = null;
    draw();
  }
  const indicatorAvailable = await runningIndicator;
  const outcome = showBlockReport(regions, results, issue, indicatorAvailable, simulatedRegion);
  if (useIndicator && !(await indicator(outcome.toLowerCase())) && indicatorAvailable) {
    $('metric-note').textContent += ' 板載 RGB 結果未確認，判定以網頁為準。';
  }
  status(needsRelock ? '正在重新定位。畫面穩定後可重測。' :
    issue || '區塊檢測已結束，可查看各區結果。');
  return {state: outcome, text: $('summary').textContent};
}

function diagnosticSummary(rows, label, regions) {
  const stable = phase => rows.filter(row => row.phase === phase && row.afterAck >= 230 &&
    (row.tracked || phase === 'all_off'));
  const median = (rows, key) => {
    const values = rows.map(row => row[key]).filter(Number.isFinite).sort((a, b) => a - b);
    return values.length ? values[Math.floor(values.length / 2)] : null;
  };
  const reference = stable('before');
  const blank = stable('all_off');
  const nearby = stable('after');
  const restored = stable('final_on');
  const paired = [...nearby, ...restored];
  const moved = paired.some(row => row.motion > .35);
  const rimOn = median(nearby, 'outer'), rimOff = median(blank, 'outer');
  const exposureDrift = !Number.isFinite(rimOn) || !Number.isFinite(rimOff) ||
    Math.abs(rimOff - rimOn) > Math.max(5, rimOn * .12);
  const beforeBlank = median(nearby, 'fixed'), afterBlank = median(restored, 'fixed');
  const litChanged = Math.abs(beforeBlank - afterBlank) > Math.max(5, beforeBlank * .10);
  const darkPhase = rows.some(row => row.phase === 'region_off') ? 'region_off' : 'unchanged_control';
  const refBrightness = median(reference, 'wide');
  const baseline = median(reference, 'fixed');
  const background = median(blank, 'fixed');
  let backgroundQuality = 'usable';
  if ([reference, blank, nearby, restored].some(group => group.length < 4)) backgroundQuality = 'too_few_frames';
  else if (moved) backgroundQuality = 'motion';
  else if (exposureDrift || litChanged) backgroundQuality = 'exposure_or_missing_rim';
  else if (!(baseline - background >= 5)) backgroundQuality = 'weak_reference';
  const backgroundValid = backgroundQuality === 'usable';
  const center = median(reference, 'narrow');
  const dark = stable(darkPhase);
  const target = median(dark, 'wide');
  const darkCore = median(dark, 'narrow');
  const corrected = value => backgroundValid && Number.isFinite(value) ?
    (value - background) / (baseline - background) : null;
  const initialAreas = reference[0]?.area.map((_, i) =>
    median(reference.map(row => ({value: row.area[i]})), 'value')) || [];
  const region = regions?.find(item => item.label === label);
  for (const row of rows) {
    row.rawRatio = refBrightness > 0 && Number.isFinite(row.wide) ? row.wide / refBrightness : null;
    const controls = initialAreas.flatMap((value, i) => {
      const r = Math.floor(i / COLS), c = i % COLS;
      const inside = r >= region.top && r < region.top + region.height &&
        c >= region.left && c < region.left + region.width;
      return !inside && value >= 12 ? [{ratio: row.area[i] / value}] : [];
    });
    row.gain = controls.length >= 40 ? median(controls, 'ratio') : null;
    row.adjusted = row.gain > 0 && row.rawRatio !== null ? row.rawRatio / row.gain : null;
    row.backgroundRatio = corrected(row.fixed);
    row.backgroundQuality = backgroundQuality;
  }
  return {backgroundValid, raw: refBrightness > 0 && target !== null ? target / refBrightness : null,
    core: center > 0 && darkCore !== null ? darkCore / center : null,
    corrected: corrected(median(dark, 'fixed'))};
}

function saveDiagnosticCSV() {
  if (!diagnosticLog?.rows.length) return;
  const {label, rows} = diagnosticLog;
  const columns = [
    'phase', 'sent_ms', 'ack_ms', 'frame_ms', 'after_ack_ms', 'media_s', 'presented_frames', 'capture_ms',
    'v15_window', 'tracked', 'motion_led_pitch', 'TL_x', 'TL_y', 'TR_x', 'TR_y', 'BR_x', 'BR_y', 'BL_x', 'BL_y',
    'wide_luma', 'narrow_luma', 'fixed_luma', 'blue', 'clipped_pct', 'outer_luma',
    'raw_pct', 'control_gain', 'adjusted_pct', 'background_pct', 'background_quality', 'exposure_mode', 'exposure_time_100us',
    'exposure_compensation_ev', 'focus_mode', 'focus_distance',
    ...['A1', 'A2', 'A3', 'B1', 'B2', 'B3', 'C1', 'C2', 'C3'].map(name => `${name}_luma`)
  ];
  const asPercent = value => value === null ? '' : 100 * value;
  const values = rows.map(row => [
    row.phase, row.sent, row.ack, row.frame, row.afterAck, row.mediaTime, row.presentedFrames, row.captureTime,
    Number(row.v15Window), Number(row.tracked), row.motion, ...row.corners,
    row.wide, row.narrow, row.fixed, row.blue, asPercent(row.clipped), row.outer,
    asPercent(row.rawRatio), row.gain, asPercent(row.adjusted), asPercent(row.backgroundRatio), row.backgroundQuality,
    row.exposureMode, row.exposureTime, row.exposureCompensation, row.focusMode, row.focusDistance,
    ...row.blocks
  ].map(value => typeof value === 'string' ? `"${value.replaceAll('"', '""')}"` :
    Number.isFinite(value) ? Number(value.toFixed(4)) : '').join(','));
  const blob = new Blob([columns.join(','), '\r\n', values.join('\r\n'), '\r\n'], {type: 'text/csv;charset=utf-8'});
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `UNOQ_${label}_optics_diagnostic.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

async function runDiagnostic() {
  requireCamera();
  if (!calibration) throw new Error('請先完成自動定位。');
  const level = regionLightLevel();
  const label = $('diag-zone').value;
  const unchanged = $('diag-unchanged').checked;
  const note = $('diag-note');
  const rows = [];
  diagnosticLog = {label, rows};
  let revision;
  let anchor = calibration.model;
  let regions;
  let interrupted = '';
  let mayBeDark = false;
  async function capturePhase(phase, mode, hold, index = 0) {
    const sent = performance.now();
    const command = await board(mode, index, revision || '', level);
    const ack = performance.now();
    revision = command.revision;
    mayBeDark = mode === 'off' || mode === 'rect_off';
    if (!regions) {
      if (!Array.isArray(command.regions) || command.regions.length !== BLOCK_COUNT ||
          !command.regions.some(region => region.label === label)) {
        throw new Error('區塊資料不完整，請更新同一版的網頁及 Python。');
      }
      regions = command.regions;
    }
    const frozen = phase === 'all_off';
    let eligible = 0;
    for (let count = 0; count < 150 && performance.now() - ack < hold; count++) {
      const {luma, rgba} = await capture(true);
      const timing = frameTiming;
      const sample = await vision('diagnosticFrame', [luma, rgba, captureCanvas.width, captureCanvas.height,
        calibration.model, anchor, regions, label, frozen], [luma.buffer, rgba.buffer]);
      if (sample.tracked) {
        calibration.model = sample.model;
        if (phase === 'before' && count === 0) anchor = sample.model;
      }
      draw(sample.tracked || frozen ? sample.model : null);
      const afterAck = timing.now - ack;
      const v15Window = sample.tracked && afterAck >= 230 && eligible++ < 8;
      const {exposureMode, exposureTime, exposureCompensation, focusMode, focusDistance} =
        stream.getVideoTracks()[0].getSettings();
      const {model, ...measurements} = sample;
      rows.push({...measurements, phase, sent, ack, frame: timing.now, afterAck, v15Window,
        mediaTime: timing.mediaTime, presentedFrames: timing.presentedFrames, captureTime: timing.captureTime,
        exposureMode, exposureTime, exposureCompensation, focusMode, focusDistance});
    }
    await checkBoard(revision);
  }
  note.textContent = `正在記錄 ${label}。請保持板子不動。`;
  try {
    await capturePhase('before', 'rect_on', 900);
    const index = regions.findIndex(region => region.label === label);
    activeRegion = regions[index];
    await capturePhase(unchanged ? 'unchanged_control' : 'region_off', unchanged ? 'rect_on' : 'rect_off', 1500, index);
    await capturePhase('after', 'rect_on', 900);
    await capturePhase('all_off', 'off', 900);
    await capturePhase('final_on', 'rect_on', 900);
  } catch (error) {
    interrupted = error.message;
  } finally {
    if (mayBeDark) {
      try {
        await board('rect_on', 0, revision, level);
      } catch (error) {
        interrupted += ` 恢復全亮未確認。${error.message}`;
      }
    }
    activeRegion = null;
    draw();
  }
  const result = diagnosticSummary(rows, label, regions);
  const counts = `已記錄 ${rows.length} 幀。`;
  note.textContent = interrupted ? `${counts}${interrupted}` :
    `${label} 實測 ${percent(result.raw)}，中心 ${percent(result.core)}，扣底圖 ${percent(result.corrected)}。` +
    (result.backgroundValid ? counts : '底圖品質不足，CSV 仍保留原始量測。');
}

function renderSuite(message) {
  if (!suiteResults) return;
  const list = $('suite-rows');
  list.replaceChildren();
  for (const [label, result] of suiteResults) {
    addPair(list, label, `${result.state} · ${result.text}`);
  }
  $('suite-status').textContent = message;
}

async function sampleFrames(count, color = false) {
  const frames = [];
  let missed = 0;
  for (let i = 0; i < count + 4 && frames.length < count; i++) {
    const result = await trackFrame(calibration.model, color);
    if (result.error) {
      if (++missed <= 2) continue;
      needsRelock = true;
      calibration = null;
      draw(null);
      throw new Error(result.error);
    }
    missed = 0;
    calibration.model = result.model;
    frames.push(result);
    draw();
  }
  if (frames.length < count) throw new Error('可用影像不足');
  return frames;
}

async function setRGB(led, color) {
  const params = new URLSearchParams({led, color});
  const response = await fetch(`/rgb?${params}`, {method: 'POST', signal: AbortSignal.timeout(4000)});
  if (!response.ok) throw new Error(`RGB 控制 API 回覆 HTTP ${response.status}`);
  const result = await response.json();
  if (!result.ok) throw new Error(result.error || 'RGB 指令未確認');
}

async function withRgbCapture(led, inspect) {
  const ready = await board('rect_on', 0, '', regionLightLevel());
  let controlled = false;
  async function snapshot() {
    const frames = await sampleFrames(3, true);
    return vision('summarizeColor', [frames.map(({crop, mask}) => ({crop, mask}))]);
  }
  async function phase(color, confirm = false, hold = 550) {
    await setRGB(led, color);
    controlled = true;
    const settledAt = performance.now() + hold;
    do {
      await sampleFrames(1);
    } while (performance.now() < settledAt);
    const first = await snapshot();
    if (!confirm) return first;
    await sampleFrames(2);
    return [first, await snapshot()];
  }
  try {
    const result = await inspect(phase);
    await checkBoard(ready.revision);
    return result;
  } finally {
    if (controlled) await setRGB(led, led === 2 ? -1 : 0);
  }
}

async function locateRgbLed(led) {
  return withRgbCapture(led, async phase => {
    let off = await phase(0);
    let located;
    for (const color of [2, 1]) {
      status(`RGB ${led} 校正：${color === 2 ? '綠' : '紅'}光閃兩次。請讓整張板子入鏡。`);
      const pulses = [off];
      for (const next of [color, 0, color, 0]) pulses.push(await phase(next));
      off = pulses.at(-1);
      located = await vision('rgbLocate', [pulses]);
      if (located.position) break;
    }
    return located;
  });
}

// Display only the rectified LED neighborhood. No camera image is uploaded.
function rgbTile(frame, point, label) {
  const tile = document.createElement('canvas');
  tile.width = tile.height = 15;
  tile.className = 'rgb-tile';
  tile.setAttribute('aria-label',label);
  const ctx = tile.getContext('2d');
  const {width, height} = frame;
  for (let y = 0; y < 15; y++) for (let x = 0; x < 15; x++) {
    const u = Math.round(point.x) + x - 7, v = Math.round(point.y) + y - 7;
    const i = v * width + u;
    if (u < 0 || u >= width || v < 0 || v >= height || !frame.mask[i]) continue;
    ctx.fillStyle = 'rgb(' + frame.crop.slice(3*i, 3*i+3).join(',') + ')';
    ctx.fillRect(x,y,1,1);
  }
  return tile;
}

function recordRgb(led, round, position, second, result) {
  if (!result.measured) return;
  $('rgb-evidence').hidden = false;
  const row = document.createElement('tr');
  const title = document.createElement('th');
  title.textContent = 'RGB ' + led + (round === 1 ? ' 初測' : ' 複測');
  row.append(title);
  for (const [i, frame] of second.entries()) {
    const cell = document.createElement('td');
    cell.append(rgbTile(frame, position, i ? rgbNames[i-1] : '初始熄滅'));
    if (i) {
      const reading = result.measured[i-1];
      const info = document.createElement('p');
      const names = {halo:'光暈', core:'中心', baseline:'底圖比對'};
      const methods = [...new Set([reading.early.method,reading.late.method])].map(k=>names[k]).filter(Boolean);
      info.textContent = reading.state ? [reading.state, ...methods].join(' · ') : (reading.why || '無法判色');
      cell.append(info);
      for (const group of ['early','late']) {
        const s = reading[group];
        const triplet = a => a || ['','',''];
        rgbLog.push([led, round, Math.round(position.x), Math.round(position.y), rgbNames[i-1],
          group, s.state || 'NA', reading.state || 'NA', ...triplet(s.rgb), ...triplet(s.values),
          ...triplet(s.votes), s.clipped == null ? '' : (100*s.clipped).toFixed(1), reading.why,
          s.method, s.change, s.local, s.drift]);
      }
    }
    row.append(cell);
  }
  $('rgb-samples').append(row);
}

function saveRgbLog() {
  if (!rgbLog.length) return;
  const header = 'led,round,crop_x,crop_y,command,group,observed,consensus,raw_R,raw_G,raw_B,delta_R,delta_G,delta_B,votes_R,votes_G,votes_B,clip_pct,reason,method,center_change,local_change,drift';
  const url = URL.createObjectURL(new Blob(['\uFEFF',header,'\r\n',rgbLog.map(r => r.join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'UNOQ_V26_RGB.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function rgbTest(led, position, neighbors) {
  return withRgbCapture(led, async phase => {
    async function readRound(round) {
      const hold = round === 1 ? 550 : 900;
      const order = round === 1 ? [1,2,3] : [3,2,1];
      let off = await phase(0, false, hold);
      const first = [off], second = [off], precedingOff = [];
      for (const color of order) {
        status(`RGB ${led} ${round === 1 ? '初測' : '反向複測'} · ${rgbNames[color-1]}光`);
        precedingOff[color-1] = off;
        [first[color], second[color]] = await phase(color, true, hold);
        if (color === order.at(-1)) [first[4],second[4]] = await phase(0, true, hold);
        else off = await phase(0, false, hold);
      }
      const report = await vision('rgbReport', [first, position, second, neighbors, precedingOff]);
      recordRgb(led, round, position, second, report);
      return report;
    }
    const a = await readRound(1);
    if (a.reason) return {state:'SKIP', text:a.reason};
    const clean = a.states.every((color,i) => color === rgbNames[i]);
    const b = clean ? a : await readRound(2);
    if (b.reason) return {state:'SKIP',text:b.reason};
    const states = a.states.map((s,i) => s === b.states[i] ? s : null);
    const wrong = states.some((s,i) => s !== null && s !== rgbNames[i]);
    const state = wrong ? 'FAIL' : states.includes(null) ? 'SKIP' : 'PASS';
    const details = rgbNames.map((name,i) => name + ' → ' + (states[i] ??
      (a.measured?.[i].why || b.measured?.[i].why || '兩輪不一致'))).join('、');
    return {state,text:(clean ? '初測一致' : '已反向複測') + ' · ' + details};
  });
}

async function runRgbChecks(showProgress, showResult) {
  const leds = [1, 2, 3, 4];
  const skipped = new Map();
  async function tryStep(perform) {
    try {
      if (!calibration && needsRelock) await autoLocate(true, 5500);
      if (!calibration) throw new Error('尚未重新取得矩陣位置');
      return await perform();
    } catch (error) {
      return {state: 'SKIP', text: error.message};
    }
  }
  for (const led of leds) {
    showProgress(`正在定位 RGB ${led}。`);
    const result = await tryStep(() => locateRgbLed(led));
    if (result.position) {
      rgbLocations.set(led, result.position);
      draw();
    } else {
      skipped.set(led, {state: 'SKIP', text: result.reason || result.text});
    }
  }
  for (const led of leds) {
    showProgress(`正在判讀 RGB ${led} 的紅、綠、藍和熄滅。`);
    const others = [...rgbLocations].flatMap(([id, point]) => id === led ? [] : [point]);
    const result = skipped.get(led) || await tryStep(() => rgbTest(led, rgbLocations.get(led), others));
    showResult(`RGB ${led}`, result);
  }
}

async function runRgbCalibration() {
  requireCamera();
  if (!calibration) throw new Error('請先完成自動定位。');
  shownBits = null;
  clearSuite();
  clearRgbResults();
  verdict('RGB 檢測中');
  const totals = {PASS:0, SKIP:0, FAIL:0};
  $('summary').textContent = '正在逐顆檢查 RGB 指示燈。';
  $('rgb-report').hidden = false;
  await runRgbChecks(
    message => { $('rgb-status').textContent = message; },
    (label, result) => {
      totals[result.state]++;
      addPair($('rgb-rows'), label, `${result.state} · ${result.text}`);
    }
  );
  verdict(totals.FAIL ? 'FAIL' : totals.SKIP ? 'SKIP' : 'PASS');
  $('summary').textContent = `RGB 判色 · 通過 ${totals.PASS} · 不符 ${totals.FAIL} · 跳過 ${totals.SKIP}`;
  $('rgb-status').textContent = `定位 ${rgbLocations.size}/4 顆 · 判色通過 ${totals.PASS}/4 顆。黃色圓圈是定位位置。`;
  status('RGB 校正與測試已結束。');
}

async function finishSuite(power) {
  if (!suiteResults) return;
  suiteResults.set('電源指示燈（目視）', power);
  const states = [...suiteResults.values()].map(result => result.state);
  const outcome = states.includes('FAIL') ? 'FAIL' : states.includes('SKIP') ? 'SKIP' : 'PASS';
  $('suite-verdict').value = outcome;
  $('suite-verdict').dataset.state = outcome;
  powerPending = false;
  $('power-check').hidden = true;
  renderSuite('完整流程已結束。矩形區塊明細保留在上方。');
  await indicator(outcome.toLowerCase());
}

async function suiteTest() {
  requireCamera();
  if (!calibration) throw new Error('請先完成自動定位。');
  clearSuite();
  clearRgbResults();
  suiteResults = new Map();
  $('suite-details').hidden = false;
  $('suite-verdict').value = '測試中';
  $('suite-verdict').dataset.state = '';
  renderSuite('請將整塊 UNO Q 放在鏡頭內，盡量維持畫面清楚。');
  renderSuite('正在檢查矩陣九區亮暗。');
  try {
    suiteResults.set('矩陣九區亮暗', await rectangleTest(false));
  } catch (error) {
    suiteResults.set('矩陣九區亮暗', {state: 'SKIP', text: error.message});
  }
  await runRgbChecks(renderSuite, (label, result) => suiteResults.set(label, result));
  powerPending = true;
  $('power-check').hidden = false;
  suiteResults.set('電源指示燈（目視）', {state: 'SKIP', text: '請在即時畫面確認固定綠燈'});
  $('suite-verdict').value = '待確認電源燈';
  status('自動檢測已結束。請確認畫面中的綠色電源指示燈。');
  renderSuite('自動檢測已結束。請從即時畫面確認電源指示燈。');
}

function scheduleTracking() {
  clearTimeout(trackingTimer);
  if (!busy && (calibration || needsRelock)) trackingTimer = setTimeout(updateTracking, 12);
}

function updateTracking() {
  if (busy) return;
  if (needsRelock) {
    void run(() => autoLocate(!$('details').hidden || !$('rgb-report').hidden));
    return;
  }
  if (!calibration) return;
  trackingJob = (async () => {
    let result;
    try {
      result = await trackFrame(calibration.model);
    } catch (error) {
      result = {error: error.message};
    }
    if (!calibration) return;
    if (result.error) {
      missedFrames++;
      draw(null);
      if (missedFrames >= 2) {
        needsRelock = true;
        calibration = null;
        status('失去追蹤，將重新定位。');
      }
    } else {
      if (missedFrames) status('矩陣已回到畫面，繼續追蹤。');
      missedFrames = 0;
      calibration.model = result.model;
      draw();
    }
  })().finally(() => {
    trackingJob = null;
    setControls();
    scheduleTracking();
  });
}

async function run(operation) {
  if (busy) return;
  busy = true;
  clearTimeout(trackingTimer);
  setControls();
  try {
    await trackingJob;
    await operation();
  } catch (error) {
    status(error.message);
    $('summary').textContent = error.message;
    verdict('SKIP');
  } finally {
    busy = false;
    setControls();
    scheduleTracking();
  }
}

$('start').onclick = () => run(async () => {
  await acquireCamera($('cameras').value);
  await autoLocate();
});
$('cameras').onchange = $('start').onclick;
$('orientation').onchange = () => {
  if (!busy && stream) void run(autoLocate);
};
$('locate').onclick = () => run(autoLocate);
$('pause-locate').onclick = () => { pauseLocate = true; };
$('matrix-light').onchange = () => run(changeMatrixLight);
$('exposure-mode').onchange = () => run(() => {
  const mode = $('exposure-mode').value;
  showExposure(mode, stream.getVideoTracks()[0].getSettings());
  return applyExposure(mode, Number($('exposure-input').value));
});
$('exposure-input').oninput = () => {
  $('exposure-value').value = formatExposure($('exposure-mode').value, Number($('exposure-input').value));
};
$('exposure-input').onchange = () => run(() =>
  applyExposure($('exposure-mode').value, Number($('exposure-input').value)));
$('batch').onclick = () => run(() => { clearSuite(); return rectangleTest(); });
$('simulate-block').onclick = () => run(() => {
  clearSuite();
  return rectangleTest(true, $('simulate-zone').value);
});
$('simulate-points').onclick = () => run(() =>
  simulateRegionPoints($('simulate-zone').value, Number($('fault-count').value)));
$('diag-run').onclick = () => run(runDiagnostic);
$('diag-csv').onclick = saveDiagnosticCSV;
$('suite').onclick = () => run(suiteTest);
$('rgb-calibrate').onclick = () => run(runRgbCalibration);
$('rgb-csv').onclick = saveRgbLog;
$('power-on').onclick = () => { if (powerPending) void finishSuite({state: 'PASS', text: '目視確認綠色電源燈亮起'}); };
$('power-off').onclick = () => { if (powerPending) void finishSuite({state: 'FAIL', text: '位置清楚，目視未見綠色電源燈亮起'}); };
$('power-skip').onclick = () => { if (powerPending) void finishSuite({state: 'SKIP', text: '未能目視確認'}); };
window.addEventListener('pagehide', () => {
  clearTimeout(trackingTimer);
  calibration = null;
  needsRelock = false;
  stream?.getTracks().forEach(track => track.stop());
});
clearResults();
setControls();
