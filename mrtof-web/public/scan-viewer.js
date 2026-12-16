import {initializeScanPlot, scanParameters, trapDacPhases} from './trap-voltages.js';

// Match the labels written by scanPlan without using file text as Plotly markup.
const parameters = new Map();
for (const [phase, name] of trapDacPhases) {
  for (const field of scanParameters('dc', phase)) parameters.set(name + ' · ' + field.label, field);
}
for (const name of ['Analyte', 'Flat', 'Reference']) {
  for (const field of scanParameters('rf', name.toLowerCase())) parameters.set(name + ' · ' + field.label, field);
}

const metrics = ['rate_Hz', 'center_us', 'FWHM_ns', 'skewness_percent', 'temperature_C'];
export function parseScanFile(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const header = lines.findIndex(line => line.startsWith('value\t'));
  const meta = lines.slice(0, header).find(line => /^(LIVE|SIMULATION)\t/.test(line));
  if (header < 1 || !meta) throw Error('Choose a tab-separated MRTOF scan output file.');
  const [mode, label, unit, tag] = meta.split('\t');
  const field = parameters.get(label);
  if (!field || field.unit !== unit) throw Error('Unrecognized scan parameter or units.');
  const names = lines[header].split('\t');
  if (!names.includes('rate_Hz')) throw Error('Missing scan rate column.');
  const columns = ['value', ...metrics.flatMap(key => [key, key + '_uncertainty'])]
    .map(key => [key, names.indexOf(key)]).filter(([, index]) => index >= 0);
  const rows = [];
  let lower = Infinity, upper = -Infinity;
  for (let i = header + 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const cells = lines[i].split('\t');
    if (cells.length !== names.length) throw Error('Incomplete scan data on line ' + (i + 1) + '.');
    const row = {};
    for (const [key, index] of columns) {
      const raw = cells[index].trim();
      if (key !== 'value' && (!raw || /^nan$/i.test(raw))) row[key] = null;
      else {
        const value = Number(raw);
        if (!raw || !Number.isFinite(value)) throw Error('Invalid ' + key + ' on line ' + (i + 1) + '.');
        row[key] = value;
      }
    }
    lower = Math.min(lower, row.value);
    upper = Math.max(upper, row.value);
    rows.push(row);
  }
  if (!rows.length) throw Error('This file contains no completed scan points.');
  return {parameter:field.id, mode, label, unit, tag, lower, upper, rows, running:false};
}

export function scanComparison(scans) {
  const first = scans[0];
  let {lower, upper} = first;
  for (const scan of scans) {
    if (scan.parameter !== first.parameter || scan.unit !== first.unit) {
      throw Error('Choose the same scan parameter and units as ' + first.label + ' (' + first.unit + ').');
    }
    lower = Math.min(lower, scan.lower);
    upper = Math.max(upper, scan.upper);
  }
  return {...first, lower, upper, scans, id:scans.map(scan => scan.id).join('/')};
}

const markers = [
  ['circle','●'], ['square','■'], ['diamond','◆'],
  ['triangle-up','▲'], ['cross','✚'], ['triangle-down','▼'],
];
const patterns = ['solid','dash','dot','dashdot','longdash','longdashdot'];
const strokes = ['none','7 5','2 3','7 3 2 3','12 5','12 3 2 3'];

export function scanFileStyle(slot) {
  const [symbol, glyph] = markers[slot % markers.length];
  const pattern = (slot + Math.floor(slot / markers.length)) % patterns.length;
  return {symbol, glyph, dash:patterns[pattern], stroke:strokes[pattern]};
}

function styleSample({symbol, glyph, dash, stroke}) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 56 16');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', dash + ' line, ' + symbol + ' markers');
  const line = document.createElementNS(svg.namespaceURI, 'path');
  line.setAttribute('d', 'M0 8H56');
  line.setAttribute('stroke-dasharray', stroke);
  const marker = document.createElementNS(svg.namespaceURI, 'text');
  marker.setAttribute('x', '28');
  marker.setAttribute('y', '12');
  marker.textContent = glyph;
  svg.append(line, marker);
  return svg;
}

function startViewer() {
  const byId = id => document.getElementById(id);
  const fileInput = byId('scanFile'), follow = byId('followScan');
  const plot = byId('scanPlot'), source = byId('viewerSource'), error = byId('viewerError');
  const chart = initializeScanPlot(document.querySelector('main'));
  const files = byId('viewerFiles');
  let events, revision = 0, nextId = 0;
  let scans = [], pending = Promise.resolve();

  function show(state, title) {
    const count = state.rows?.length ?? 0;
    plot.hidden = !count && !state.running;
    byId('viewerEmpty').hidden = !plot.hidden;
    source.textContent = [title, state.mode, state.label, state.tag,
      count + (count === 1 ? ' point' : ' points')].filter(Boolean).join(' · ');
    chart.setProgress(state);
  }

  function followCurrent() {
    revision++;
    scans = [];
    files.replaceChildren();
    pending = Promise.resolve();
    error.hidden = true;
    follow.disabled = true;
    show({}, 'No current scan');
    events = new EventSource('/api/acquisition/events?controls=1');
    events.addEventListener('control', event => {
      if (!follow.disabled) return;
      const {key, value} = JSON.parse(event.data);
      if (key === 'scan') show(value, value.running ? 'Current scan' : 'Last scan');
    });
    events.onerror = () => { if (follow.disabled) source.textContent = 'Reconnecting to the scan server…'; };
  }

  function displayFiles() {
    events.close();
    follow.disabled = false;
    const comparison = scanComparison(scans);
    show(comparison, scans[0].name);
    if (scans.length > 1) {
      source.textContent = comparison.label + ' · Green: left axis · Orange: right axis · ToF reference: #1';
    }
    files.replaceChildren(...scans.map((scan, index) => {
      const item = document.createElement('span');
      if (scans.length > 1) item.append(styleSample(scan.style));
      const remove = document.createElement('button');
      remove.textContent = '×';
      remove.title = 'Remove ' + scan.name;
      remove.setAttribute('aria-label', remove.title);
      remove.onclick = () => {
        scans = scans.filter(other => other !== scan);
        error.hidden = true;
        if (scans.length) displayFiles();
        else followCurrent();
      };
      const label = scans.length === 1 ? 'Remove file' :
        ['#' + (index + 1), scan.name, scan.mode, scan.tag, scan.rows.length + ' pts'].join(' · ');
      item.append(label, remove);
      return item;
    }));
  }

  function load(selection) {
    const batch = Array.from(selection);
    const id = revision;
    pending = pending.then(async () => {
      const problems = [];
      let added = false;
      for (const file of batch) {
        try {
          const state = parseScanFile(await file.text());
          if (id !== revision) return;
          if (scans.length) scanComparison([scans[0], state]);
          const used = new Set(scans.map(scan => scan.slot));
          let slot = 0;
          while (used.has(slot)) slot++;
          scans.push({...state, name:file.name, slot, style:scanFileStyle(slot), id:'file-' + ++nextId});
          added = true;
        } catch (problem) {
          if (id !== revision) return;
          problems.push(file.name + ' — ' + problem.message);
        }
      }
      if (added) displayFiles();
      error.textContent = problems.join(' ');
      error.hidden = !problems.length;
    });
  }

  byId('openScanFile').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    load(fileInput.files);
    fileInput.value = '';
  });
  document.addEventListener('dragover', event => event.preventDefault());
  document.addEventListener('drop', event => {
    event.preventDefault();
    load(event.dataTransfer.files);
  });
  follow.addEventListener('click', followCurrent);
  followCurrent();
}

if (typeof document !== 'undefined') startViewer();
