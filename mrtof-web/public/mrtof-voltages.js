import {initializeVoltagePresets, stepTrapVoltageText} from './trap-voltages.js';

function voltageInput(label) {
  const input = document.createElement('input');
  input.type = 'number';
  input.step = 'any';
  input.placeholder = '—';
  input.setAttribute('aria-label', label);
  return input;
}

function inactiveButton(label, accessibleLabel = label) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.setAttribute('aria-label', accessibleLabel);
  button.disabled = true;
  return button;
}

function field(label) {
  const wrapper = document.createElement('label');
  wrapper.append(label, voltageInput(label));
  return wrapper;
}

const readbackFields = new Map();
const editedVoltages = new WeakSet();

function attachReadback(name, input, container) {
  const temperatureCell = document.createElement('span');
  temperatureCell.className = 'hv-temperature-cell';
  const temperature = document.createElement('span');
  temperature.className = 'hv-temperature-value';
  temperature.textContent = '—';
  temperature.title = 'Channel temperature';
  temperatureCell.append(temperature);
  container.append(temperatureCell);
  input.type = 'text';
  input.inputMode = 'decimal';
  input.title = 'Use Up and Down to step the digit at the caret. Press Enter to set the voltage.';
  input.addEventListener('input', () => editedVoltages.add(input));
  input.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!event.repeat) void setKekVoltage(name, input);
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const next = stepTrapVoltageText(input.value, input.selectionStart ?? 0, event.key === 'ArrowUp' ? 1 : -1);
      if (next.value !== input.value) {
        editedVoltages.add(input);
        input.value = next.value;
        input.setSelectionRange(next.caret, next.caret);
      }
    }
  });
  readbackFields.set(name, {input, temperature});
}

const adjustments = document.querySelector('#hvAdjustments');
for (const [name, fields, action] of [
  ['Spare', ['Spare 1 (V)', 'Spare 2 (V)']],
  ['Scale', ['Factor'], 'Rescale'],
  ['Shift', ['Offset (V)'], 'Shift'],
]) {
  const group = document.createElement('fieldset');
  group.className = 'hv-card';
  const legend = document.createElement('legend');
  legend.textContent = name;
  group.append(legend, ...fields.map(label => field(label)));
  if (name === 'Spare') {
    group.querySelectorAll('label').forEach((label, index) => {
      attachReadback('spare' + (index + 1), label.querySelector('input'), label);
    });
  }
  if (action) group.append(inactiveButton(action));
  adjustments.append(group);
}

const extras = document.querySelector('#hvExtraFields');
extras.append(...[
  'Lens 1', 'Lens 2', 'Lens 3', 'MRTOF Lens', 'Trap −', 'Trap +',
  'FT Amplitude', 'FT Frequency', 'RF Off to Ejection',
].map(field));

const electrodes = document.querySelector('#hvElectrodes');
// Guide positions are measured from the top of the 1403px electrode image.
for (const [guideY, closedKey, closed, openKey, open] of [
  [150, 'inj0', 'Injection Mirror Electrode 0', 'injOpen', 'Injection Mirror'],
  [201, 'inj1', 'Injection Mirror Electrode 1'],
  [250, 'inj2', 'Injection Mirror Electrode 2'],
  [609, 'drift', 'Drift Tube'],
  [961, 'lens', 'Ejection Mirror Lens'],
  ...Array.from({length: 7}, (_, index) => [
    1011 + 49.6 * index,
    'ej' + (6 - index),
    'Ejection Mirror Electrode ' + (6 - index),
    index === 6 ? 'ejOpen' : undefined,
    index === 6 ? 'Ejection Mirror' : undefined,
  ]),
]) {
  const row = document.createElement('div');
  row.className = 'hv-electrode-row';
  row.style.top = guideY / 1403 * 100 + '%';

  for (const [state, key, name] of [['open', openKey, open], ['closed', closedKey, closed]]) {
    if (!name) continue;
    const fieldGroup = document.createElement('div');
    fieldGroup.className = 'hv-electrode-field hv-' + state;
    if (key === 'drift') fieldGroup.classList.add('hv-drift');
    const input = voltageInput(name + ' ' + state + ' voltage in volts');
    fieldGroup.append(input);
    attachReadback(key, input, fieldGroup);
    row.append(fieldGroup);
  }
  electrodes.append(row);
}

const hvChannelDefaults = [
  ['spare2', '100.0000', '0.0'],
  ['spare1', '1118.800', '0.0'],
  ['ejOpen', '454.2830', '17.0'],
  ['ej0', '212.6060', '-4.3'],
  ['ej1', '91.16600', '-19.0'],
  ['ej2', '212.6000', '32.4'],
  ['ej3', '212.6210', '-80.1'],
  ['ej4', '99.86000', '12.4'],
  ['ej5', '212.4450', '-2.5'],
  ['ej6', '212.6728', '42.3'],
  ['lens', '999.0000', '43.0'],
  ['drift', '499.7010', '-297.6'],
  ['inj2', '90.57510', '66.7'],
  ['inj1', '90.55190', '-5.4'],
  ['inj0', '99.91350', '51.5'],
  ['injOpen', '467.6930', '-103.0'],
];

const hvChannelRows = document.querySelector('#hvChannelRows');
const hvCalibrationFields = new Map();

function calibrationInput(label, baseline = '') {
  const input = voltageInput(label);
  input.defaultValue = baseline;
  input.addEventListener('input', () => {
    const baseline = input.defaultValue;
    const changed = input.validity.badInput ||
      (input.value !== baseline && (input.value === '' || baseline === '' || Number(input.value) !== Number(baseline)));
    input.classList.toggle('hv-calibration-edited', changed);
  });
  return input;
}

hvChannelDefaults.forEach(([name, gain, offset], index) => {
  const row = document.createElement('div');
  row.className = 'hv-faceplate-row';
  // Align each row with the connector centers in the 1588px source image.
  row.style.top = (228 + index * 62.94) / 1588 * 100 + '%';
  const label = document.createElement('span');
  label.textContent = name;
  const gainInput = calibrationInput(name + ' gain', gain);
  const offsetInput = calibrationInput(name + ' offset in millivolts', offset);
  hvCalibrationFields.set(name, [gainInput, offsetInput]);
  row.append(label, gainInput, offsetInput);
  hvChannelRows.append(row);
});

const setup = document.querySelector('#hvSetup');
const calibrationStatus = document.querySelector('#hvCalibrationStatus');
let loadingCalibration = false;

async function loadCalibration() {
  if (loadingCalibration) return;
  loadingCalibration = true;
  calibrationStatus.textContent = 'Reading gain and offset from the KEK crate…';
  try {
    const session = await fetch('/api/session');
    if (!session.ok) throw new Error('Could not open the local server session.');
    const {token, mode, devicePreferences} = await session.json();
    if (mode === 'SIMULATION') {
      calibrationStatus.textContent = 'Simulation mode. Showing reference calibration values.';
      return;
    }
    const ip = devicePreferences?.mrtofHvIP ?? document.querySelector('#mrtofHvIP').value.trim();
    if (!ip) throw new Error('Set the MRTOF HV IP in Preferences.');
    const response = await fetch('/api/hv/calibration', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-MRTOF-Token': token},
      body: JSON.stringify({ip}),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    for (const [name, fields] of hvCalibrationFields) {
      const {gain, offsetMillivolts} = result.calibration[name];
      fields.forEach((input, index) => {
        const value = index === 0 ? gain : offsetMillivolts;
        const edited = input.classList.contains('hv-calibration-edited');
        input.defaultValue = value;
        if (!edited) input.value = value;
        input.dispatchEvent(new Event('input'));
      });
    }
    calibrationStatus.textContent = 'Calibration loaded from the KEK crate.';
  } catch (error) {
    calibrationStatus.textContent = 'Calibration not refreshed. ' + error.message;
  } finally {
    loadingCalibration = false;
  }
}

document.querySelector('#hvOpenSetup').addEventListener('click', () => {
  setup.showModal();
  void loadCalibration();
});
let presetRevision = 0;
initializeVoltagePresets(document.querySelector('[data-page="mrtof-voltages"]'), {
  prefix: 'hv',
  route: 'mrtof-presets',
  fields: new Map([...readbackFields].map(([name, {input}]) => [name, input])),
  onLoad: () => {
    presetRevision++;
    for (const {input} of readbackFields.values()) editedVoltages.add(input);
  },
});

const hvStatus = document.querySelector('#hvReadStatus');
let writingVoltage = null;

function showVoltage(input, voltage) {
  const start = input.selectionStart;
  const end = input.selectionEnd;
  const direction = input.selectionDirection;
  input.value = voltage.toFixed(4);
  if (start !== null && end !== null) input.setSelectionRange(start, end, direction);
}

async function setKekVoltage(channel, input) {
  if (writingVoltage) return;
  const submitted = input.value;
  const revision = presetRevision;
  const voltage = Number(submitted);
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(submitted.trim()) || !Number.isFinite(voltage)) {
    hvStatus.textContent = 'Enter a valid voltage.';
    return;
  }

  writingVoltage = input;
  hvStatus.textContent = 'Setting ' + channel + ' to ' + voltage + ' V…';
  try {
    const session = await fetch('/api/session');
    if (!session.ok) throw new Error('Could not open the local server session.');
    const {token, mode, devicePreferences} = await session.json();
    if (mode === 'SIMULATION') {
      hvStatus.textContent = 'Simulation mode. Voltage was not sent to hardware.';
      return;
    }
    const ip = devicePreferences?.mrtofHvIP ?? document.querySelector('#mrtofHvIP').value.trim();
    const port = devicePreferences?.mrtofHvPort ?? document.querySelector('#mrtofHvPort').value.trim();
    if (!ip) throw new Error('Set the MRTOF HV IP in Preferences.');
    if (port && !/^\d+$/.test(port)) throw new Error('Enter a valid MRTOF HV port in Preferences.');

    const response = await fetch('/api/hv/write', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-MRTOF-Token': token},
      body: JSON.stringify({channel, voltage, ip, port: port ? Number(port) : undefined}),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    if (result.mode !== 'live' || result.channel !== channel || !Number.isFinite(result.voltageV)) {
      throw new Error('Unexpected voltage readback response.');
    }
    if (presetRevision === revision && input.value === submitted) {
      showVoltage(input, result.voltageV);
      editedVoltages.delete(input);
    }
    hvStatus.textContent = channel + ' readback: ' + result.voltageV.toFixed(4) + ' V.';
  } catch (error) {
    hvStatus.textContent = error.message;
  } finally {
    writingVoltage = null;
  }
}

let reading = false;

window.addEventListener('mrtof-control-update', ({detail:{key,value}}) => {
  if (!key.startsWith('hv:')) return;
  const field = readbackFields.get(key.slice('hv:'.length));
  const ip = document.querySelector('#mrtofHvIP').value.trim();
  const port = Number(document.querySelector('#mrtofHvPort').value.trim()) || 5001;
  if (!field || value.target.ip !== ip || value.target.port !== (port === 80 ? 5001 : port)) return;
  const {input,temperature} = field;
  if (!reading && writingVoltage !== input && !editedVoltages.has(input)) {
    showVoltage(input,value.voltageV);
  }
  if (Number.isFinite(value.temperatureC)) temperature.textContent = value.temperatureC.toFixed(2) + ' °C';
});

async function loadKekReadback() {
  if (location.hash !== '#mrtof-voltages' || reading) return;
  reading = true;
  const revision = presetRevision;
  hvStatus.textContent = 'Reading KEK crate channels (0 of ' + readbackFields.size + ')…';
  const initial = new Map();
  for (const {input, temperature} of readbackFields.values()) {
    initial.set(input, input.value);
    temperature.textContent = '—';
  }
  try {
    const sessionResponse = await fetch('/api/session');
    if (!sessionResponse.ok) throw new Error('Could not open the local server session.');
    const {token, mode, devicePreferences} = await sessionResponse.json();
    if (mode === 'SIMULATION') {
      hvStatus.textContent = 'Simulation mode. Live crate readings are unavailable.';
      return;
    }

    const ip = devicePreferences?.mrtofHvIP ?? document.querySelector('#mrtofHvIP').value.trim();
    const port = devicePreferences?.mrtofHvPort ?? document.querySelector('#mrtofHvPort').value.trim();
    if (!ip) {
      hvStatus.textContent = 'Set the MRTOF HV IP in Preferences to load KEK crate readings.';
      return;
    }

    if (port && !/^\d+$/.test(port)) throw new Error('Enter a valid MRTOF HV port in Preferences.');
    const response = await fetch('/api/hv/read', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-MRTOF-Token': token},
      body: JSON.stringify({ip, port: port ? Number(port) : undefined, progress: true}),
    });
    if (!response.ok) throw new Error((await response.json()).error);
    if (response.headers.get('content-type')?.includes('application/json')) {
      hvStatus.textContent = 'Simulation mode. Live crate readings are unavailable.';
      return;
    }

    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = '';
    let completed = false;
    let count = 0;
    try {
      while (!completed) {
        const {value, done} = await reader.read();
        if (done) throw new Error('Connection closed before the KEK snapshot finished.');
        pending += value;
        const lines = pending.split('\n');
        pending = lines.pop();
        for (const line of lines) {
          const update = JSON.parse(line);
          if (update.error) throw new Error(update.error);
          if (update.done) {
            completed = true;
            break;
          }

          const {input, temperature} = readbackFields.get(update.name);
          if (presetRevision === revision && !editedVoltages.has(input) && writingVoltage !== input && input.value === initial.get(input)) showVoltage(input, update.voltageV);
          temperature.textContent = update.temperatureC.toFixed(2) + ' °C';
          count++;
          if (!writingVoltage) hvStatus.textContent = 'Reading KEK crate channels (' + count + ' of ' + readbackFields.size + ')…';
        }
      }
    } finally {
      await reader.cancel();
    }
    if (!writingVoltage) hvStatus.textContent = 'KEK crate snapshot · Voltages calculated from direct DAC readback.';
  } catch (error) {
    hvStatus.textContent = error.message;
  } finally {
    reading = false;
  }
}

window.addEventListener('hashchange', loadKekReadback);
loadKekReadback();

const temperatureChart = document.querySelector('#hvTemperatureChart');
const temperatureStatus = document.querySelector('#hvTemperatureStatus');
let historyToken;
let historyTarget;
let historyOffset = 0;
let historySamples = [];
let checkingHistory = false;

async function updateTemperatureHistory() {
  if (location.hash !== '#mrtof-voltages' || checkingHistory) return;
  checkingHistory = true;
  try {
    if (!historyToken) {
      const session = await fetch('/api/session');
      if (!session.ok) throw new Error('Could not open the local server session.');
      historyToken = (await session.json()).token;
    }
    const query = new URLSearchParams({offset: historyOffset, target: historyTarget ?? ''});
    const response = await fetch('/api/hv/temperatures?' + query, {
      headers: {'X-MRTOF-Token': historyToken},
    });
    if (response.status === 403) historyToken = undefined;
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    const reset = historyTarget !== result.target || result.start < historyOffset;
    if (reset) historySamples = [];
    historyTarget = result.target;
    historyOffset = result.next;
    for (const sample of result.samples) historySamples.push(sample);

    if (result.simulation) {
      temperatureStatus.textContent = 'Temperature logging is off in simulation mode.';
    } else if (result.error) {
      temperatureStatus.textContent = 'Latest temperature poll failed: ' + result.error;
    } else if (historySamples.length) {
      temperatureStatus.textContent = 'Sampling every 30 seconds · Below-absolute-zero readings appear as gaps.';
    } else {
      temperatureStatus.textContent = result.target ? 'Waiting for the first temperature sample…' : 'Configure the KEK crate in Preferences to start logging.';
    }

    const latest = result.samples.at(-1);
    if (latest && !reading) {
      for (const [name, {temperature}] of readbackFields) {
        temperature.textContent = latest.temperatures[name].toFixed(2) + ' °C';
      }
    }

    if (window.Plotly && (reset || latest || !temperatureChart.data)) {
      // Plotly date axes display wall-clock values directly. JST is UTC+9 year-round.
      const jstOffsetMs = 9 * 60 * 60 * 1000;
      const x = historySamples.map(sample =>
        new Date(Date.parse(sample.time) + jstOffsetMs).toISOString().slice(0, -1),
      );
      const traces = [...readbackFields.keys()].map(name => ({
        name, x, type: 'scatter', mode: 'lines+markers', marker: {size: 3},
        y: historySamples.map(sample => {
          const value = sample.temperatures[name];
          return value >= -273.15 ? value : null;
        }),
        hovertemplate: '%{x|%b %d, %Y %H:%M:%S} JST<br>%{y:.2f} °C<extra>%{fullData.name}</extra>',
      }));
      await window.Plotly.react(temperatureChart, traces, {
        autosize: true, height: 360, uirevision: historyTarget ?? 'temperature',
        margin: {l: 60, r: 20, t: 16, b: 85},
        xaxis: {type: 'date', title: {text: 'Time (JST)'}},
        yaxis: {title: {text: 'Temperature (°C)'}},
        legend: {orientation: 'h', y: -0.22},
      }, {responsive: true, displaylogo: false});
    }
  } catch (error) {
    temperatureStatus.textContent = 'Temperature history unavailable: ' + error.message;
  } finally {
    checkingHistory = false;
  }
}

window.addEventListener('hashchange', updateTemperatureHistory);
window.setInterval(updateTemperatureHistory, 5000);
updateTemperatureHistory();
