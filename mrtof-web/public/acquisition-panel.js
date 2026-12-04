import { previewAcquisitionTiming } from './app.js';
import { calculateAcquisition, lookupIon, parseNubase } from './acquisition.js';

const form = document.getElementById('daqSetup');
const panels = document.getElementById('daqPanels');
const status = document.getElementById('daqStatus');
const fields = {};
const outputs = {};
const start = document.getElementById('startAcquisition');
const exec = document.getElementById('acquisitionExec');
const execStatus = document.getElementById('acquisitionExecStatus');
const runStatus = document.getElementById('acquisitionRunStatus');
const dialog = document.getElementById('acquisitionTimingDialog');
const previewStatus = document.getElementById('acquisitionTimingStatus');
const summary = document.getElementById('acquisitionTimingSummary');
const chart = document.getElementById('acquisitionTimingChart');
const edges = document.getElementById('acquisitionTimingEdges');
let candidate;
let masses;

function panel(title, tone = '') {
  const group = document.createElement('fieldset');
  group.className = 'daq-card ' + tone;
  const legend = document.createElement('legend');
  legend.textContent = title;
  group.append(legend);
  const body = document.createElement('div');
  body.className = 'daq-fields';
  group.append(body);
  panels.append(group);
  return body;
}

function input(group, name, title, value, type = 'number') {
  const label = document.createElement('label');
  label.textContent = title;
  const control = document.createElement('input');
  control.type = type;
  control.name = name;
  control.value = value;
  if (type === 'number') control.step = 'any';
  label.append(control);
  group.append(label);
  fields[name] = control;
}

function readout(group, name, title, digits = 4) {
  const label = document.createElement('label');
  const value = document.createElement('output');
  value.id = 'daq-' + name;
  value.textContent = '—';
  label.htmlFor = value.id;
  label.append(title, value);
  group.append(label);
  outputs[name] = { value, digits };
}

const unknown = panel('Analyte', 'daq-unknown');
input(unknown, 'laps', 'Laps (i)', 100);
input(unknown, 'shift', 'Offset shift (µs)', 0);
readout(unknown, 'unknownTime', 'Flight time (µs)');
readout(unknown, 'unknownA', 'a (µs)');
readout(unknown, 'unknownB', 'b (µs/lap)', 6);
readout(unknown, 'unknownOffset', 'a + bi (µs)');
readout(unknown, 'unknownLow', 'Window start (µs)');
readout(unknown, 'unknownHigh', 'Window end (µs)');
readout(unknown, 'unknownMassLow', 'Window mass low (u)');
readout(unknown, 'unknownMassHigh', 'Window mass high (u)');
readout(unknown, 'centerMass', 'Window center mass (u)');

const reference = panel('Reference', 'daq-reference');
input(reference, 'referenceLaps', 'Calibration laps', 1000);
input(reference, 'referenceTime', 'Calibration TOF (µs)', 16231.51560);
input(reference, 'referenceA', 'a (µs)', 7);
input(reference, 'referenceB', 'b (µs/lap)', 16.216493);
input(reference, 't0', 't₀ (µs)', 0.62);
input(reference, 'blind', 'Blind time (µs)', 5);
readout(reference, 'referenceAtLaps', 'TOF minus t₀ at i (µs)');
readout(reference, 'referenceOffset', 'a + bi (µs)');
readout(reference, 'refLow', 'Window start (µs)');
readout(reference, 'refHigh', 'Window end (µs)');
readout(reference, 'refMassLow', 'Window mass low (u)');
readout(reference, 'refMassHigh', 'Window mass high (u)');

const mcs = panel('MCS settings');
input(mcs, 'run', 'Run number', 12);
input(mcs, 'sweeps', 'Sweep count', 300000000);
input(mcs, 'histogramWidth', 'Histogram bins', 20000);
const binWidthLabel = document.createElement('label');
binWidthLabel.textContent = 'Bin width (ns)';
const binWidth = document.createElement('select');
binWidth.name = 'binWidth';
for (let exponent = 0; exponent <= 10; exponent++) {
  const width = (2 ** exponent / 10).toFixed(1);
  binWidth.add(new Option(width, width));
}
binWidth.value = '6.4';
binWidthLabel.append(binWidth);
mcs.append(binWidthLabel);
fields.binWidth = binWidth;
readout(mcs, 'lowerOffset', 'Earliest a + bi (µs)');
readout(mcs, 'window', 'MCS window (µs)');
readout(mcs, 'windowBins', 'Bins needed', 0);
readout(mcs, 'histogramSpan', 'Histogram span (µs)');
readout(mcs, 'ratio', 'TOF ratio', 8);
readout(mcs, 'factor', 'TOF factor (µs/√(u/e))', 6);

for (const [prefix, title] of [['unknown', 'Analyte mass'], ['reference', 'Reference mass']]) {
  const mass = panel(title, 'daq-' + prefix);
  input(mass, prefix + 'Nuclide', 'Nuclide or composition', 'Rb85', 'text');
  input(mass, prefix + 'Charge', 'Charge state (+e)', 1);
  readout(mass, prefix + 'Neutral', 'Neutral mass (u)', 9);
  readout(mass, prefix + 'IonMass', 'Ion mass (u)', 9);
  readout(mass, prefix + 'MassToCharge', 'm/q (u/e)', 9);
  readout(mass, prefix + 'Source', 'Mass evaluation');
}

const run = panel('Run details');
input(run, 'nickname', 'Nickname', '1Rb85', 'text');
input(run, 'path', 'Output folder', '', 'text');
input(run, 'memo', 'Memo', '', 'text');

const hint = document.createElement('p');
hint.className = 'daq-hint';
hint.textContent = 'Use NUBASE2020 notation such as Rb85 or Ta180m. For compositions, enter isotope counts with a colon or semicolon between terms, e.g. 2C12:O16.';
form.append(hint);

function showValues(values) {
  for (const [key, { value, digits }] of Object.entries(outputs)) {
    const result = values[key];
    value.textContent = Number.isFinite(result) ? result.toFixed(digits) : result ?? '—';
  }
}

function update() {
  if (!masses) return;
  const settings = Object.fromEntries(Object.entries(fields).map(([name, field]) =>
    [name, field.type === 'number' ? field.valueAsNumber : field.value]));
  settings.binWidth = Number(binWidth.value);
  const values = {};
  const errors = [];
  for (const [prefix, title] of [['unknown', 'Analyte'], ['reference', 'Reference']]) {
    try {
      const mass = lookupIon(masses, settings[prefix + 'Nuclide'], settings[prefix + 'Charge']);
      settings[prefix + 'Ion'] = mass;
      values[prefix + 'Neutral'] = mass.neutral;
      values[prefix + 'IonMass'] = mass.ion;
      values[prefix + 'MassToCharge'] = mass.massToCharge;
      values[prefix + 'Source'] = mass.estimated ? 'Includes estimated mass (#)' : 'Evaluated';
    } catch (error) {
      errors.push(title + ' — ' + error.message);
    }
  }
  if (!errors.length) {
    try {
      Object.assign(values, calculateAcquisition(settings));
      if (values.windowBins > settings.histogramWidth) {
        errors.push('The calculated window exceeds the configured histogram width.');
      }
    } catch (error) {
      errors.push(error.message);
    }
  }
  candidate = errors.length ? null : { settings, values };
  updateStart();
  showValues(values);
  status.textContent = errors.join(' ') || 'NUBASE2020 loaded. Setup preview updated.';
  status.dataset.error = String(errors.length > 0);
}

function updateStart() {
  start.disabled = exec.checked || !candidate || dialog.open;
}

function updateExecMode() {
  execStatus.textContent = exec.checked ? 'Exec On' : 'Exec Off';
  runStatus.hidden = !exec.checked;
  updateStart();
}

exec.addEventListener('change', updateExecMode);
dialog.addEventListener('close', updateStart);
updateExecMode();

start.addEventListener('click', async () => {
  if (exec.checked || !candidate) return;
  const { settings, values } = candidate;
  summary.replaceChildren();
  edges.replaceChildren();
  chart.hidden = true;
  previewStatus.textContent = 'Calculating timing preview…';

  const rows = [
    ['TAG1 analyte', settings.unknownNuclide],
    ['TAG2 reference', settings.referenceNuclide],
    ['TAG1 FT ejection to MT ejection', values.unknownOffset.toFixed(4) + ' µs'],
    ['TAG2 FT ejection to MT ejection', values.referenceOffset.toFixed(4) + ' µs'],
    ['MCS earliest a + bi', values.lowerOffset.toFixed(4) + ' µs'],
    ['MCS window', values.window.toFixed(4) + ' µs'],
    ['Bins needed', String(values.windowBins)],
  ];
  for (const [label, value] of rows) {
    const item = document.createElement('dl');
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = label;
    description.textContent = value;
    item.append(term, description);
    summary.append(item);
  }

  start.disabled = true;
  dialog.showModal();
  try {
    chart.hidden = false;
    await previewAcquisitionTiming(values.unknownOffset, values.referenceOffset, chart, edges);
    previewStatus.textContent = 'Preview uses the current Timing Controls durations with the acquisition ejection delays.';
  } catch (error) {
    chart.hidden = true;
    previewStatus.textContent = 'Could not calculate the timing preview. ' + error.message;
  } finally {
    updateStart();
  }
});

form.addEventListener('input', update);
form.addEventListener('submit', event => event.preventDefault());
fetch('/nubase_4.mas20.txt')
  .then(response => {
    if (!response.ok) throw new Error('Table request failed (' + response.status + ').');
    return response.text();
  })
  .then(text => {
    masses = parseNubase(text);
    if (!masses.size) throw new Error('The table contains no readable masses.');
    update();
  })
  .catch(error => {
    status.textContent = 'Could not load NUBASE2020. ' + error.message;
    status.dataset.error = 'true';
  });
