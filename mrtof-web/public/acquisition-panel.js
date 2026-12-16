import { captureAcquisitionPanel } from './acquisition-png.js';
import { updateScanFolder, acquisitionDefaults, mcsAcquisitionAvailable, previewAcquisitionTiming, receiveControlUpdate, requestMcsAcquisition, requestMcsHeaderPreview, requestMcsState, requestMcsStop, saveAcquisitionDefault, saveTimingReference, scaledTimingWarning } from './app.js';
import { calculateAcquisition, defaultAcquisitionNuclide, defaultAnalyteLaps, defaultRelativePosition, defaultTofOffsetUs, lookupIon, memoHeader, memoHeaderLimits, parseNubase, tagIonRoles } from './acquisition.js';
import { acquisitionNickname, acquisitionNumber, acquisitionNumberRules, mcsBinWidths, relativePositionLimits, nextRunFromMcsFilename, stepAcquisitionNumber, timingReferenceNumberRules, validAcquisitionNumber } from './acquisition-numbers.js';

const setup = document.getElementById('daqSetup');
const panels = document.getElementById('daqPanels');
const status = document.getElementById('daqStatus');
const fields = {};
const outputs = {};
const savedValues = new Map();
const start = document.getElementById('startAcquisition');
const stop = document.getElementById('stopAcquisition');
const readState = document.getElementById('readMcsState');
const exec = document.getElementById('acquisitionExec');
const execStatus = document.getElementById('acquisitionExecStatus');
const runStatus = document.getElementById('acquisitionRunStatus');
const dialog = document.getElementById('acquisitionTimingDialog');
const previewStatus = document.getElementById('acquisitionTimingStatus');
const summary = document.getElementById('acquisitionTimingSummary');
const chart = document.getElementById('acquisitionTimingChart');
const previewParameters = document.getElementById('acquisitionTimingParameters');
const edges = document.getElementById('acquisitionTimingEdges');
let candidate;
let masses;
let mcsBusy = false;
let readingState = false;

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

function input(group, name, title, value, type = 'number', hint) {
  const label = document.createElement('label');
  label.textContent = title;
  if (hint) label.title = hint;
  const control = document.createElement('input');
  control.type = type;
  control.name = name;
  control.value = value;
  if (type === 'number') control.step = 'any';
  label.append(control);
  group.append(label);
  fields[name] = control;
}

function readout(group, name, title, digits = 4, hint) {
  const label = document.createElement('label');
  if (hint) label.title = hint;
  const value = document.createElement('output');
  value.id = 'daq-' + name;
  value.textContent = '—';
  label.htmlFor = value.id;
  label.append(title, value);
  group.append(label);
  outputs[name] = { value, digits };
}

function ejectionTimeLabel() {
  const label = document.createElement('span');
  const subscript = document.createElement('sub');
  subscript.textContent = 'Eject';
  label.append('t', subscript, ' (µs)');
  return label;
}

function relativePositionInput(group, name) {
  input(group, name, 'Relative Position', defaultRelativePosition, 'number',
    `Fraction of one lap used to place ejection before the calculated arrival time. Allowed range: ${relativePositionLimits.min} to ${relativePositionLimits.max}.`);
  fields[name].min = relativePositionLimits.min;
  fields[name].max = relativePositionLimits.max;
  fields[name].required = true;
}

const ionHint = 'Enter a nuclide such as Rb85 or an isotope composition such as 2C12:O16. Masses come from NUBASE2020.';
const chargeHint = 'Positive charge in units of the elementary charge. Use 1, 2, or 3 to calculate the ion mass and mass-to-charge ratio.';
const flightTimeHint = 'Global Reference no-lap time scaled by √[(m/q) of this ion ÷ (m/q) of the global ion], plus Laps × b.';
const ejectHint = 'Delay from flat-trap ejection to MRTOF ejection opening. Calculated as Flight time minus Relative ToF.';
const lapTimeHint = 'Time per lap. Global Reference b-value scaled by √[(m/q) of this ion ÷ (m/q) of the global ion].';
const relativeTofHint = 'Time from ejection opening to the calculated ion arrival. Equal to b × Relative Position.';

function chargeSelect(group, name) {
  const label = document.createElement('label');
  label.textContent = 'Charge state (+e)';
  label.title = chargeHint;
  const select = document.createElement('select');
  select.name = name;
  for (const charge of [1, 2, 3]) select.add(new Option(String(charge), String(charge)));
  label.append(select);
  group.append(label);
  fields[name] = select;
}

const unknown = panel('Analyte', 'daq-unknown');
input(unknown, 'unknownNuclide', 'Nuclide or composition', defaultAcquisitionNuclide, 'text', ionHint);
chargeSelect(unknown, 'unknownCharge');
input(unknown, 'laps', 'Laps (i)', defaultAnalyteLaps, 'number', 'Requested whole number of laps in the MRTOF. Used for both Analyte and Reference.');
relativePositionInput(unknown, 'unknownPosition');
readout(unknown, 'unknownTime', 'Flight time (µs)', 4, flightTimeHint);
readout(unknown, 'unknownOffset', ejectionTimeLabel(), 4, ejectHint);
readout(unknown, 'unknownB', 'b (µs/lap)', 6, lapTimeHint);
readout(unknown, 'unknownRelativeTof', 'Relative ToF (µs)', 4, relativeTofHint);

const reference = panel('Reference', 'daq-reference');
input(reference, 'referenceNuclide', 'Nuclide or composition', defaultAcquisitionNuclide, 'text', ionHint);
chargeSelect(reference, 'referenceCharge');
readout(reference, 'referenceRunLaps', 'Laps (i)', 0, 'Mirrors the Analyte lap count. Edit Laps in the Analyte card.');
relativePositionInput(reference, 'referencePosition');
readout(reference, 'referenceFlightTime', 'Flight time (µs)', 4, flightTimeHint);
readout(reference, 'referenceOffset', ejectionTimeLabel(), 4, ejectHint);
readout(reference, 'referenceB', 'b (µs/lap)', 6, lapTimeHint);
readout(reference, 'referenceRelativeTof', 'Relative ToF (µs)', 4, relativeTofHint);

for (const [prefix, group] of [['unknown', unknown], ['reference', reference]]) {
  readout(group, prefix + 'Neutral', 'Neutral mass (u)', 9, 'NUBASE2020 mass of the neutral nuclide, or the sum of the neutral isotope masses in a composition.');
  readout(group, prefix + 'IonMass', 'Ion mass (u)', 9, 'Neutral mass minus one electron mass for each unit of positive charge.');
  readout(group, prefix + 'MassToCharge', 'm/q (u/e)', 9, 'Ion mass divided by the charge state. Used to scale flight time and time per lap.');
  readout(group, prefix + 'Source', 'Mass evaluation', 4, 'Indicates whether the NUBASE2020 values are evaluated or include a mass flagged as estimated (#).');
}

panels.append(document.getElementById('daqGlobalReference'));
const timingReferenceForm = document.getElementById('timingReference');
for (const name of ['ion', 'charge', 'bValue', 'noLapTime', 'referenceTime', 'referenceLaps', 'injectionCloseTime', 'pdtTime']) {
  fields[name] = timingReferenceForm.elements.namedItem(name);
}

const mcs = panel('MCS settings');
mcs.classList.add('daq-mcs-fields');
const mcsInputs = document.createElement('div');
mcsInputs.className = 'daq-mcs-inputs';
mcs.append(mcsInputs);
input(mcsInputs, 'sweeps', 'Sweep count', 300000000, 'number', 'Number of sweeps the MCS is configured to acquire before stopping.');
input(mcsInputs, 'histogramWidth', 'Histogram bins', 20000, 'number', 'Number of time bins requested from the MCS. It must be at least as large as Bins needed.');
const binWidthLabel = document.createElement('label');
binWidthLabel.textContent = 'Bin width (ns)';
binWidthLabel.title = 'Time covered by one MCS histogram bin. Smaller bins give finer time resolution and require more bins for the same window.';
const binWidth = document.createElement('select');
binWidth.name = 'binWidth';
for (const width of mcsBinWidths) {
  const label = width.toFixed(1);
  binWidth.add(new Option(label, label));
}
binWidth.value = '6.4';
binWidthLabel.append(binWidth);
mcsInputs.append(binWidthLabel);
fields.binWidth = binWidth;
readout(mcsInputs, 'histogramSpan', 'Histogram span (µs)', 4, 'Requested recording span. Histogram bins × Bin width, converted to microseconds.');
const mcsReadouts = document.createElement('div');
mcsReadouts.className = 'daq-mcs-readouts';
mcs.append(mcsReadouts);
readout(mcsReadouts, 'window', 'Spectrum Span (µs)', 4, 'Calculated span from the earliest ejection time to the later of the two window ends.');
readout(mcsReadouts, 'windowBins', 'Bins needed', 0, 'Minimum bins needed to cover Spectrum Span. The span divided by the bin width, rounded up.');
readout(mcsReadouts, 'ratio', 'TOF ratio', 8, 'Analyte-to-Reference TOF ratio, calculated as √[(m/q) of the Analyte ÷ (m/q) of the Reference].');
const mcsMassRange = document.createElement('div');
mcsMassRange.className = 'daq-mcs-readouts';
mcs.append(mcsMassRange);
readout(mcsMassRange, 'lowestMassToCharge', 'Lowest m/q', 4, 'Mass-to-charge ratio in u/e at the first configured MCS bin, calculated from its TOF after subtracting t₀.');
readout(mcsMassRange, 'highestMassToCharge', 'Highest m/q', 4, 'Mass-to-charge ratio in u/e at the last configured MCS bin, calculated from its TOF after subtracting t₀.');

const run = panel('Run details');
input(run, 'nickname', 'Nickname', '', 'text', 'Defaults to the Analyte name followed by @ and the lap count, such as Rb85@100. Molecular separators become hyphens. Enter your own nickname or clear the field and leave it to restore the default.');
input(run, 'run', 'Run#', 1, 'number', 'Nonnegative integer appended to Nickname. On load, a live MCS filename ending in _0 through _999 sets Run# to the suffix plus one. Increments after every live start attempt, including failed attempts. Press Enter to save a manual change. It resets to 1 when the Node server advances the dated output folder at midnight.');
fields.run.min = String(acquisitionNumberRules.run.min);
fields.run.step = '1';
fields.run.required = true;
input(run, 'path', 'Output folder', '', 'text', 'MCS output directory. Defaults to h:\\data\\YYMMDD\\runs\\ using the Node server’s local date. A path in that format advances at midnight. Custom paths are kept.');
fields.path.addEventListener('input', () => updateScanFolder(fields.path.value));
input(run, 'filename', 'Current Filename', '', 'text', 'Read-only base filename. Combines Nickname, an underscore, and Run#, for example Rb85@100_1.');
fields.filename.readOnly = true;
let defaultNickname = '';

const memo = panel('Memo', 'daq-memo');
memo.parentElement.title = 'The MCS writes these notes as comments in the .lst file header when acquisition starts.';
fields.memo = document.createElement('textarea');
fields.memo.name = 'memo';
fields.memo.rows = 3;
fields.memo.setAttribute('aria-label', 'Memo');
fields.memo.setAttribute('aria-describedby', 'acquisitionMemoLimits acquisitionMemoCounter acquisitionMemoWarning');
const memoLimits = document.createElement('p');
memoLimits.id = 'acquisitionMemoLimits';
memoLimits.textContent = `.lst header: ${memoHeaderLimits.lines} lines, ${memoHeaderLimits.charactersPerLine} characters per line. Long lines wrap. Use printable ASCII.`;
const memoWarning = document.createElement('p');
memoWarning.id = 'acquisitionMemoWarning';
memoWarning.className = 'daq-warning';
memoWarning.setAttribute('role', 'status');
memoWarning.hidden = true;
const memoCounter = document.createElement('p');
memoCounter.id = 'acquisitionMemoCounter';
memoCounter.textContent = `0 / ${memoHeaderLimits.lines} header lines used.`;
memo.append(fields.memo, memoLimits, memoCounter, memoWarning);
fields.memo.addEventListener('input', () => {
  const { lines, warning } = memoHeader(fields.memo.value);
  memoCounter.textContent = `${lines.length} / ${memoHeaderLimits.lines} header lines used.`;
  fields.memo.setAttribute('aria-invalid', String(!!warning));
  memoWarning.textContent = warning;
  memoWarning.hidden = !warning;
  updateStart();
});

function isDatedRunsFolder(path) {
  const match = /^h:\\data\\(\d{2})(\d{2})(\d{2})\\runs\\$/i.exec(path);
  if (!match) return false;
  const [, year, month, day] = match.map(Number);
  const date = new Date(Date.UTC(2000 + year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

const diagnosticsDialog = document.getElementById('acquisitionDiagnosticsDialog');
const diagnosticsStatus = document.getElementById('acquisitionDiagnosticsStatus');
const marginWarning = document.getElementById('acquisitionMarginWarning');
const diagnosticsItems = document.getElementById('acquisitionDiagnosticsItems');
const headerPreview = document.getElementById('acquisitionHeaderPreview');
const diagnosticsReadouts = document.getElementById('acquisitionDiagnosticsReadouts');
readout(diagnosticsReadouts, 'lowerOffset', 'Earliest ejection time (µs)', 4, 'Earlier of the Analyte and Reference ejection times. Used to set the MCS start delay.');
input(diagnosticsReadouts, 't0', 't₀ (µs)', defaultTofOffsetUs);
readout(diagnosticsReadouts, 'referenceAtLaps', 'TOF minus t₀ at i (µs)');
readout(diagnosticsReadouts, 'unknownLow', 'Analyte window start (µs)');
readout(diagnosticsReadouts, 'unknownHigh', 'Analyte window end (µs)');
readout(diagnosticsReadouts, 'refLow', 'Reference window start (µs)');
readout(diagnosticsReadouts, 'refHigh', 'Reference window end (µs)');
readout(diagnosticsReadouts, 'unknownMassLow', 'Analyte window mass low (u)');
readout(diagnosticsReadouts, 'unknownMassHigh', 'Analyte window mass high (u)');
readout(diagnosticsReadouts, 'centerMass', 'Analyte window center mass (u)');
readout(diagnosticsReadouts, 'refMassLow', 'Reference window mass low (u)');
readout(diagnosticsReadouts, 'refMassHigh', 'Reference window mass high (u)');
readout(diagnosticsReadouts, 'factor', 'TOF factor (µs/√(u/e))', 6);
input(diagnosticsReadouts, 'blind', 'Window edge margin (µs)', 5);
fields.blind.parentElement.title = 'Time excluded at each end of the calculated Analyte and Reference windows. It affects the minimum bins needed to cover the calculated window.';
document.getElementById('openAcquisitionDiagnostics').addEventListener('click', () => {
  diagnosticsDialog.showModal();
  void updateHeaderPreview();
});

const acquisitionEvents = new EventSource('/api/acquisition/events?controls=1');
const controlRevisions = new Map();
acquisitionEvents.addEventListener('control', event => {
  const change = JSON.parse(event.data);
  if (controlRevisions.get(change.key) === change.id) return;
  controlRevisions.set(change.key, change.id);
  if (change.key === 'panel-png:status') {
    const note = document.getElementById('panelPngStatus');
    note.hidden = !change.value.message;
    note.classList.toggle('daq-warning', change.value.warning);
    note.textContent = (change.value.warning ? 'Warning: ' : '') + change.value.message;
    return;
  }
  receiveControlUpdate(change);
});
acquisitionEvents.addEventListener('diagnostics', event => {
  const entries = JSON.parse(event.data);
  const nodes = entries.flatMap(({ label, value }) => {
    const term = document.createElement('dt');
    const description = document.createElement('dd');
    term.textContent = label;
    description.textContent = value;
    return [term, description];
  });
  diagnosticsItems.replaceChildren(...nodes);
  diagnosticsItems.hidden = !nodes.length;
  diagnosticsStatus.hidden = true;
});
acquisitionEvents.addEventListener('error', () => {
  diagnosticsStatus.hidden = false;
  diagnosticsStatus.textContent = 'Reconnecting to the Node server…';
});
let serverFolder;
let runChanged = false;
acquisitionEvents.onmessage = event => {
  const folder = JSON.parse(event.data);
  const current = fields.path.value;
  if (serverFolder === undefined && current === '') {
    fields.path.value = folder;
  } else if (serverFolder !== undefined && folder !== serverFolder &&
      current !== folder && isDatedRunsFolder(current)) {
    fields.path.value = folder;
    runChanged = true;
    fields.run.value = '1';
    savedValues.set(fields.run, 1);
    fields.run.classList.remove('pending-write');
  }
  serverFolder = folder;
  updateScanFolder(fields.path.value);
  update();
};

const hint = document.createElement('p');
hint.className = 'daq-hint';
hint.textContent = 'Use NUBASE notation such as Rb85 or Ta180m. For compositions, enter isotope counts with a colon or semicolon between terms, e.g. 2C12:O16.';
setup.append(hint);

function showValues(values) {
  for (const [key, { value, digits }] of Object.entries(outputs)) {
    const result = values[key];
    value.textContent = Number.isFinite(result) ? result.toFixed(digits) : result ?? '—';
  }
}

function mcsAcquisitionSetup(settings, values) {
  return {
    folder: settings.path, filename: settings.filename, sweeps: settings.sweeps,
    bins: settings.histogramWidth, binWidthNs: settings.binWidth, offsetUs: values.lowerOffset,
    header: {
      reference: {
        flightTime: values.referenceFlightTime, mass: values.referenceNeutral,
        relativeTof: values.referenceRelativeTof, b: values.referenceB,
      },
      analyte: {
        flightTime: values.unknownTime, mass: values.unknownNeutral,
        relativeTof: values.unknownRelativeTof, b: values.unknownB,
      },
    },
    memo: settings.memo,
  };
}

let headerPreviewRequest = 0;
async function updateHeaderPreview() {
  const requestId = ++headerPreviewRequest;
  if (!candidate) {
    headerPreview.textContent = 'Complete the acquisition settings to preview the header.';
    return;
  }
  const { settings, values } = candidate;
  const tags = acquisitionTags(settings, values);
  headerPreview.textContent = 'Preparing the header preview…';
  let text;
  try {
    const { commentCommands } = await requestMcsHeaderPreview(
      mcsAcquisitionSetup(settings, values), settings, tags,
    );
    text = commentCommands.join('\n');
  } catch (error) {
    text = error.message;
  }
  if (requestId === headerPreviewRequest && diagnosticsDialog.open) headerPreview.textContent = text;
}

function update() {
  const laps = acquisitionNumber(fields.laps.value);
  const nextNickname = acquisitionNickname(fields.unknownNuclide.value, laps);
  if (fields.nickname.value === defaultNickname) fields.nickname.value = nextNickname;
  defaultNickname = nextNickname;

  const nickname = fields.nickname.value;
  const runNumber = acquisitionNumber(fields.run.value);
  const validRun = validAcquisitionNumber(runNumber, acquisitionNumberRules.run);
  fields.filename.value = nickname && validRun ? `${nickname}_${runNumber}` : '';

  const values = { referenceRunLaps: fields.laps.value || null };
  if (!masses) {
    showValues(values);
    return;
  }
  const settings = Object.fromEntries(Object.entries(fields).map(([name, field]) =>
    [name, field.hasAttribute('data-acquisition-number') ? acquisitionNumber(field.value) : field.value]));
  const errors = [];
  try {
    settings.globalIon = lookupIon(masses, settings.ion, Number(settings.charge));
  } catch (error) {
    errors.push('Global Reference — ' + error.message);
  }
  for (const [prefix, title] of [['unknown', 'Analyte'], ['reference', 'Reference']]) {
    try {
      const chargeField = prefix + 'Charge';
      const charge = settings[chargeField];
      if (!validAcquisitionNumber(charge, acquisitionNumberRules[chargeField])) {
        throw new Error('Charge state must be 1, 2, or 3.');
      }
      const mass = lookupIon(masses, settings[prefix + 'Nuclide'], charge);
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
  if (!validRun) {
    errors.push('Run# must be a nonnegative integer.');
  }
  candidate = errors.length ? null : { settings, values };
  updateStart();
  showValues(values);
  marginWarning.hidden = !values.edgeMarginAdjusted;
  marginWarning.textContent = values.edgeMarginAdjusted
    ? `Window edge margin of ${settings.blind} µs reaches or exceeds the ${values.edgeMarginLimit.toFixed(4)} µs limit. Calculations use ${values.effectiveEdgeMargin.toFixed(4)} µs.`
    : '';
  const marginNote = values.edgeMarginAdjusted ? 'Window edge margin adjusted for calculations. Check Diagnostics.' : '';
  status.textContent = [errors.join(' '), marginNote].filter(Boolean).join(' ') || 'NUBASE2020 loaded. Setup preview updated.';
  status.dataset.error = String(errors.length > 0);
}

function updateStart() {
  start.disabled = mcsBusy || !candidate || dialog.open ||
    (exec.checked && (!mcsAcquisitionAvailable() || !fields.path.value || !fields.filename.value || !memoWarning.hidden));
  stop.disabled = mcsBusy || dialog.open || !mcsAcquisitionAvailable();
  readState.disabled = stop.disabled || readingState;
  start.textContent = exec.checked ? 'Start MCS Acquisition' : 'Start Acquisition';
  if (exec.checked) start.removeAttribute('aria-haspopup');
  else start.setAttribute('aria-haspopup', 'dialog');
}

function setMcsBusy(busy) {
  mcsBusy = busy;
  exec.disabled = busy;
  updateStart();
}

function updateExecMode() {
  execStatus.textContent = exec.checked ? 'Exec On' : 'Exec Off';
  runStatus.hidden = !exec.checked;
  if (exec.checked) runStatus.textContent = mcsAcquisitionAvailable()
    ? 'Ready to start the MCS.' : 'Live acquisition is unavailable in simulation.';
  updateStart();
}

exec.addEventListener('change', updateExecMode);
const tagRoles = ['tag0Role', 'tag1Role'].map(id => document.getElementById(id));
const [tag0Role, tag1Role] = tagRoles;
[tag0Role.value, tag1Role.value] = tagIonRoles(acquisitionDefaults.tag0Role);
tag0Role.addEventListener('change', () => {
  tag1Role.value = tagIonRoles(tag0Role.value)[1];
});
tag1Role.addEventListener('change', () => {
  tag0Role.value = tagIonRoles(tag1Role.value)[1];
  tag0Role.dispatchEvent(new Event('change', { bubbles: true }));
});
enableSaving(tag0Role, value => value, undefined, true);
dialog.addEventListener('close', updateStart);
updateExecMode();

readState.addEventListener('click', async () => {
  const modal = document.getElementById('mcsStateDialog');
  const note = document.getElementById('mcsStateStatus');
  const values = document.getElementById('mcsStateValues');
  function section(title, rows, error) {
    const heading = document.createElement('h3');
    heading.textContent = title;
    values.append(heading);
    if (error) {
      const warning = document.createElement('p');
      warning.textContent = error;
      values.append(warning);
      return;
    }
    const list = document.createElement('dl');
    for (const [label, value] of rows) {
      const term = document.createElement('dt');
      const detail = document.createElement('dd');
      term.textContent = label;
      detail.textContent = value ?? '—';
      list.append(term, detail);
    }
    values.append(list);
  }
  readingState = true;
  updateStart();
  values.replaceChildren();
  note.textContent = 'Reading status and settings…';
  modal.showModal();
  try {
    const state = await requestMcsState();
    const {status:s, settings:a, files:f} = state;
    note.textContent = state.ip + ':' + state.port + ' · ' + new Date(state.readAt).toLocaleString();
    const labels = {0:'Stopped', 1:'Running', 3:'Halting'};
    section('Acquisition status', s && [
      ['State (started)', (labels[s.started] ?? 'Unknown') + ' (' + s.started + ')'],
      ['Runtime (s)', s.runtimeSeconds], ['Start events', s.startEvents], ['Sweeps', s.sweeps],
      ['Total counts', s.totalCounts], ['ROI counts', s.roiCounts], ['ROI rate (counts/s)', s.roiRate],
      ['Maximum bin count', s.maxValue],
    ], state.statusError);
    const us = ns => ns == null ? '—' : Number((ns / 1000).toPrecision(14));
    section('Timing and histogram', a && [
      ['Raw fstchan', a.fstchan], ['Bitshift', a.shift], ['Bin width (ns)', a.binWidthNs],
      ['Acquisition delay (µs)', us(a.acquisitionDelayNs)],
      ['Display length', a.displayLength], ['X bins', a.xBins], ['Bins per TAG', a.binsPerTag],
      ['Spectrum bins', a.numberOfBins], ['Sweep preset', a.sweepPreset],
      ['Sweep preset enabled', a.presetFlags & 4 ? 'Yes' : 'No'], ['Preset flags (prena)', a.presetFlags],
    ], state.settingsError);
    if (a) section('File settings', f && [
      ['Filename', f.filename || '—'], ['Save flags (savedata)', f.saveFlags],
      ['Save mode', f.saveFlags & 7], ['Auto-increment', f.autoIncrement],
    ], state.fileError);
  } catch (error) {
    note.textContent = error.message;
  } finally {
    readingState = false;
    updateStart();
  }
});

stop.addEventListener('click', async () => {
  if (stop.disabled) return;
  setMcsBusy(true);
  runStatus.hidden = false;
  runStatus.textContent = 'Checking MCS status before stopping…';
  try {
    const result = await requestMcsStop({ folder: fields.path.value, filename: fields.filename.value });
    runStatus.textContent = result.stopped
      ? 'MCS acquisition stopped. Screenshot requested at ' + result.screenshotPath
      : 'No MCS acquisition is running.';
  } catch (error) {
    runStatus.textContent = error.message;
  } finally {
    setMcsBusy(false);
  }
});

function acquisitionTags(settings, values) {
  const ions = {
    analyte: { nuclide: settings.unknownNuclide, delay: values.unknownOffset },
    reference: { nuclide: settings.referenceNuclide, delay: values.referenceOffset },
  };
  return tagRoles.map(({ value: role }) => ({ role, ...ions[role] }));
}

start.addEventListener('click', async () => {
  if (start.disabled || !candidate) return;
  const { settings, values } = candidate;
  const tags = acquisitionTags(settings, values);
  if (exec.checked) {
    const snapshot = Promise.race([
      captureAcquisitionPanel(setup.closest('.system-page')).catch(() => null),
      new Promise(resolve => setTimeout(() => resolve(null), 2500)),
    ]).then(png => png?.length < 11000000 ? png : null);
    setMcsBusy(true);
    runStatus.textContent = 'Checking for a previous run and preparing the next acquisition…';
    runChanged = true;
    let result;
    try {
      const setup = { ...mcsAcquisitionSetup(settings, values), run: settings.run };
      result = await requestMcsAcquisition(setup, settings, tags, snapshot);
      if (result.readbackWarning) {
        const warning = document.createElement('strong');
        warning.className = 'daq-warning';
        warning.textContent = 'MCS started. Check the active settings. Node did not send Halt.\n' + result.readbackWarning;
        runStatus.replaceChildren(warning);
      } else {
        runStatus.textContent = 'MCS acquisition started. Expected list file: ' + result.listPath;
      }
    } catch (error) {
      result = error.diagnostic ?? {};
      runStatus.textContent = error.message;
    } finally {
      const nextRun = result.nextRun ?? settings.run + 1;
      const saved = result.nextRun !== undefined && !result.runSaveError;
      if (Number.isSafeInteger(nextRun) && fields.path.value === settings.path &&
          acquisitionNumber(fields.run.value) === settings.run) {
        fields.run.value = String(nextRun);
        if (saved) savedValues.set(fields.run, nextRun);
        fields.run.classList.toggle('pending-write', !saved);
        update();
        if (!saved) runStatus.textContent += '\n' + (result.runSaveError ?? 'Next Run# is local. Press Enter in Run# to save it.');
      }
      setMcsBusy(false);
    }
    return;
  }
  summary.replaceChildren();
  edges.replaceChildren();
  previewParameters.replaceChildren();
  chart.hidden = true;
  previewStatus.textContent = 'Calculating timing preview…';

  const rows = [
    ...tags.map(({ role, nuclide }, index) => [`TAG${index} ${role}`, nuclide]),
    ...tags.map(({ delay }, index) => [`TAG${index} FT ejection to MT ejection`, delay.toFixed(4) + ' µs']),
    ['MCS earliest ejection time', values.lowerOffset.toFixed(4) + ' µs'],
    ['Spectrum Span', values.window.toFixed(4) + ' µs'],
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
    const fallback = await previewAcquisitionTiming(settings, tags, previewParameters, chart, edges);
    previewStatus.textContent = 'Test preview only. All times and widths are in µs.' +
      (fallback.length ? ' Using current Timing Controls values for ' + fallback.join(' and ') +
        ' because the corresponding Global Reference timing is blank.' : '');
  } catch (error) {
    chart.hidden = true;
    previewStatus.textContent = 'Could not calculate the timing preview. ' + error.message;
  } finally {
    updateStart();
  }
});

function enableSaving(field, readValue, validate = () => '', saveOnChange = false) {
  field.dataset.acquisitionSavedInput = '';
  savedValues.set(field, readValue(field.value));
  let saving = false;
  function showPending() {
    field.classList.toggle('pending-write', !Object.is(readValue(field.value), savedValues.get(field)));
  }
  field.addEventListener('input', () => {
    field.setCustomValidity('');
    showPending();
  });
  field.addEventListener('blur', showPending);
  let queuedChange = false;
  async function save() {
    if (saving) return;
    field.setCustomValidity('');
    const value = readValue(field.value);
    const error = validate(value);
    if (error) {
      field.setCustomValidity(error);
      field.reportValidity();
      return;
    }
    saving = true;
    const originalBaseline = savedValues.get(field);
    try {
      const saved = await saveAcquisitionDefault(field.name, value);
      if (Object.is(savedValues.get(field), originalBaseline)) savedValues.set(field, saved.value);
      showPending();
      if (field.name === 'referenceTime') showScaledTimingWarning(saved.scaledTimingWarning);
    } catch (error) {
      field.setCustomValidity(error.message);
      field.reportValidity();
      field.setCustomValidity('');
    } finally {
      saving = false;
      if (queuedChange) {
        queuedChange = false;
        void save();
      }
    }
  }
  if (saveOnChange) {
    field.addEventListener('change', () => {
      showPending();
      if (saving) queuedChange = true;
      else void save();
    });
  } else {
    field.addEventListener('keydown', event => {
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== 'Enter') return;
      event.preventDefault();
      void save();
    });
  }
}

function enableNumericEditing(field, rules) {
  field.dataset.acquisitionNumber = '';
  if (field.tagName === 'SELECT') {
    enableSaving(field, acquisitionNumber, undefined, true);
    return;
  }
  field.type = 'text';
  field.maxLength = 128;
  field.inputMode = rules.integer ? 'numeric' : 'decimal';
  enableSaving(field, acquisitionNumber, value => {
    if (validAcquisitionNumber(value, rules)) return '';
    const bounds = rules.max !== undefined && rules.min !== undefined
      ? ` between ${rules.min} and ${rules.max}` : rules.min !== undefined ? ` of at least ${rules.min}` : '';
    return `Enter a valid ${rules.integer ? 'whole number' : 'number'}${bounds}.`;
  });
  field.addEventListener('keydown', event => {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const next = stepAcquisitionNumber(field.value, field.selectionStart, event.key === 'ArrowUp' ? 1 : -1);
    if (!next || !validAcquisitionNumber(acquisitionNumber(next.value), rules)) return;
    field.value = next.value;
    field.setSelectionRange(next.caret, next.caret);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

for (const name of ['unknownNuclide', 'referenceNuclide', 'ion']) {
  if (typeof acquisitionDefaults[name] === 'string') fields[name].value = acquisitionDefaults[name];
  enableSaving(fields[name], value => value.trim());
}
for (const [name, rules] of Object.entries(acquisitionNumberRules)) {
  const field = fields[name];
  if (validAcquisitionNumber(acquisitionDefaults[name], rules)) field.value = acquisitionDefaults[name];
  enableNumericEditing(field, rules);
}
for (const [name, rules] of Object.entries(timingReferenceNumberRules)) {
  if (name !== 'noLapTime') enableNumericEditing(timingReferenceForm.elements.namedItem(name), rules);
}

const setGlobalFromReference = document.getElementById('setGlobalFromReference');
const setGlobalStatus = document.getElementById('setGlobalFromReferenceStatus');
const setGlobalError = document.getElementById('setGlobalFromReferenceError');
const scaledTimingAdvice = 'Confirm the b-value and Calibration TOF with measurements before relying on the scaled values.';
function showScaledTimingWarning(visible) {
  setGlobalStatus.textContent = visible ? 'Global reference and scaled timings saved. ' + scaledTimingAdvice : '';
  setGlobalStatus.hidden = !visible;
}
showScaledTimingWarning(scaledTimingWarning);
window.addEventListener('mrtof-control-update', ({detail:{key,value}}) => {
  if (!key.startsWith('acquisition:')) return;
  const name = key.slice('acquisition:'.length);
  if (name === 'run' && value.folder !== serverFolder) return;
  const field = name === 'tag0Role' ? tag0Role : fields[name];
  if (!field || !savedValues.has(field)) return;
  if (field === fields.run) runChanged = true;
  const edited = field.classList.contains('pending-write');
  savedValues.set(field, value.value);
  if (!edited) {
    field.value = name === 'binWidth' ? value.value.toFixed(1) : String(value.value);
    field.setCustomValidity('');
  }
  if (name === 'tag0Role') tag1Role.value = tagIonRoles(tag0Role.value)[1];
  if (name === 'referenceTime') showScaledTimingWarning(value.scaledTimingWarning);
  if (field.form === timingReferenceForm) fields.noLapTime.dispatchEvent(new Event('input', {bubbles:true}));
  if (name === 'sweeps') updateSweepHint();
  update();
});
setGlobalFromReference.addEventListener('click', async () => {
  setGlobalError.hidden = true;
  const ion = fields.referenceNuclide.value.trim();
  const charge = acquisitionNumber(fields.referenceCharge.value);
  const globalFields = timingReferenceForm.elements;
  let timingReference;
  try {
    if (!masses?.size) throw new Error('Wait for the NUBASE2020 mass table to load.');
    const current = lookupIon(masses, fields.ion.value, acquisitionNumber(fields.charge.value));
    const next = lookupIon(masses, ion, charge);
    const scale = Math.sqrt(next.massToCharge / current.massToCharge);
    timingReference = { ion, charge };
    for (const [name, rules] of Object.entries(timingReferenceNumberRules)) {
      if (name === 'charge') continue;
      const field = globalFields.namedItem(name);
      const value = acquisitionNumber(field.value);
      if (!validAcquisitionNumber(value, rules)) {
        throw new Error('Complete the numeric fields in Global Reference Timings before scaling them.');
      }
      timingReference[name] = name === 'referenceLaps' ? value : value * scale;
    }
  } catch (error) {
    setGlobalError.textContent = error.message;
    setGlobalError.hidden = false;
    return;
  }
  if (!window.confirm(
    `Set Global Reference Timings to ${ion} (charge +${charge}) and save the scaled timings?\n\n` +
    scaledTimingAdvice,
  )) return;
  setGlobalFromReference.disabled = true;
  for (const field of globalFields) field.disabled = true;
  try {
    const { timingReference: saved, scaledTimingWarning: warning } = await saveTimingReference(timingReference);
    for (const [name, value] of Object.entries(saved)) {
      const field = globalFields.namedItem(name);
      field.value = value;
      field.setCustomValidity('');
      savedValues.set(field, value);
      field.classList.remove('pending-write');
    }
    fields.noLapTime.dispatchEvent(new Event('input', { bubbles: true }));
    showScaledTimingWarning(warning);
  } catch (error) {
    setGlobalError.textContent = error.message;
    setGlobalError.hidden = false;
  } finally {
    for (const field of globalFields) field.disabled = false;
    setGlobalFromReference.disabled = false;
  }
});

function updateSweepHint() {
  const count = acquisitionNumber(fields.sweeps.value);
  fields.sweeps.title = validAcquisitionNumber(count, acquisitionNumberRules.sweeps)
    ? count.toExponential().replace('e+', 'e') + ' sweeps'
    : 'Enter a positive whole sweep count.';
}
fields.sweeps.addEventListener('input', updateSweepHint);
updateSweepHint();

panels.addEventListener('input', event => {
  if (fields[event.target.name] === event.target || event.target.form === timingReferenceForm) update();
});
diagnosticsReadouts.addEventListener('input', update);
fields.nickname.addEventListener('blur', () => {
  if (fields.nickname.value !== '') return;
  fields.nickname.value = defaultNickname;
  update();
});
update();
async function initializeRun() {
  if (!mcsAcquisitionAvailable()) return;
  let state;
  try {
    state = await requestMcsState();
  } catch {
    return; // Keep the saved default when MCS is unavailable.
  }
  const number = nextRunFromMcsFilename(state.files?.filename);
  if (runChanged || number === undefined) return;
  fields.run.value = String(number);
  savedValues.set(fields.run, number);
  update();
}
fields.run.addEventListener('input', () => { runChanged = true; }, {once: true});
initializeRun();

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
