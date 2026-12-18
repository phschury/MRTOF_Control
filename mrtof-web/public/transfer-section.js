import {initializeVoltagePresets,bindTrapKeys,scanFilenameDefault,scanFolderDefault,stepTrapVoltageText} from './trap-voltages.js';
export const transferFields = Object.freeze([
  ['eject-negative', '−Trap Eject', 3, 4], ['eject-positive', '+Trap Eject', 14, 4],
  ['h1', 'H1', 28, 24], ['v1', 'V1', 35.2, 24], ['h2', 'H2', 42.4, 24], ['v2', 'V2', 49.6, 24],
  ['accel-1', 'Accel. 1', 18, 85], ['accel-2', 'Accel. 2', 25.2, 85], ['accel-3', 'Accel. 3', 32.4, 85],
  ['pdt-low', 'PDT Low', 55, 85], ['pdt-high', 'PDT High', 82, 72],
]);
export function stepTransferChannel(value, caret, direction) {
  if (!value) return {value: direction > 0 ? '1' : '0', caret: 1};
  if (!/^\d+$/.test(value)) return {value, caret};
  const next = stepTrapVoltageText(value, caret, direction);
  return next.value.startsWith('-') ? {value, caret} : next;
}

export function transferReadbackText(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(2) + ' V' : '';
}
let nodeTimeZone;
export function configureTransferScan({folder, platform, timeZone}) {
  nodeTimeZone = timeZone ?? nodeTimeZone;
  const input = globalThis.document?.getElementById('transferScanFolder');
  if (input && folder !== undefined && (!input.value || input.value === input.defaultValue)) {
    input.value = input.defaultValue = scanFolderDefault(folder, platform);
  }
}

const panel = globalThis.document?.querySelector('[data-page="transfer-section"]');
if (panel) {
  const diagram = panel.querySelector('#transferDiagram');
  const parameter = panel.querySelector('#transferScanParameter');
  const fields = new Map();
  for (const [id, text, left, top] of transferFields) {
    const label = document.createElement('label');
    label.className = 'transfer-field';
    label.style.left = left + '%'; label.style.top = top + '%';
    label.append(document.createTextNode(text));
    const input = document.createElement('input');
    input.id = 'transfer-' + id; input.type = 'text'; input.inputMode = 'decimal';
    input.autocomplete = 'off'; input.spellcheck = false;
    const output = document.createElement('output');
    output.id = input.id + '-read'; output.htmlFor = input.id;
    output.setAttribute('aria-label', text + ' readback');
    input.setAttribute('aria-label', text);
    output.textContent = transferReadbackText(null);
    label.append(input, output); diagram.append(label);
    bindTrapKeys(input, () => {});
    fields.set(id, input);
    parameter.add(new Option(text, id));
  }
  initializeVoltagePresets(panel, {prefix: 'transfer', route: 'transfer-presets', fields});
  const range = panel.querySelector('#transferScanRange');
  for (const [id, text, value, min] of [
    ['Lower', 'Lower limit (V)', '', null], ['Upper', 'Upper limit (V)', '', null],
    ['Step', 'Step size (V)', '', 0], ['Time', 'Time per step (s)', '', 0],
    ['Settling', 'Settling Time (s)', '0.50', 0],
  ]) {
    const label = document.createElement('label'); label.textContent = text;
    const input = document.createElement('input');
    input.id = 'transferScan' + id; input.type = 'text'; input.inputMode = 'decimal'; input.value = value;
    input.autocomplete = 'off';
    if (min !== null) input.min = String(min);
    bindTrapKeys(input, () => {}, (value, caret, direction) => {
      // Reuse caret stepping while preventing negative accumulation/settling times.
      const next = stepTrapVoltageText(value, caret, direction);
      return min !== null && Number(next.value) < min ? {value, caret} : next;
    });
    if (min !== null) input.addEventListener('blur', () => {
      if (input.value.trim() && Number.isFinite(Number(input.value)) && Number(input.value) < min) input.value = String(min);
    });
    label.append(input); range.append(label);
  }
  function filename() {
    const input = panel.querySelector('#transferScanFilename');
    if (!input.value || input.value === input.defaultValue)
      input.value = input.defaultValue = scanFilenameDefault(parameter.selectedOptions[0].text.replace('−', 'Negative ').replace('+', 'Positive '), nodeTimeZone);
  }
  parameter.addEventListener('change', () => {
    for (const id of ['Lower', 'Upper', 'Step']) panel.querySelector('#transferScan' + id).value = '';
    filename(); draw();
  });
  const toggle = panel.querySelector('#transferScanToggle');
  const settings = panel.querySelector('#transferScanSettings');
  toggle.addEventListener('click', () => {
    settings.hidden = !settings.hidden;
    toggle.setAttribute('aria-expanded', String(!settings.hidden));
    if (!settings.hidden) { filename(); draw(); }
  });
  const metrics = ['Rate', 'ToF center', 'FWHM', 'Skewness', 'Temperature'];
  for (const [id, selected] of [['transferScanLeft', 'Rate'], ['transferScanRight', 'FWHM']]) {
    const select = panel.querySelector('#' + id);
    select.replaceChildren(...metrics.map(name => new Option(name, name)));
    select.value = selected; select.addEventListener('change', draw);
  }
  function draw() {
    const plot = panel.querySelector('#transferScanPlot');
    if (!plot.clientWidth || !globalThis.Plotly) return;
    const units = {Rate:'Hz', 'ToF center':'µs', FWHM:'ns', Skewness:'%', Temperature:'°C'};
    const axis = id => {const name = panel.querySelector('#' + id).value; return name + ' [' + units[name] + ']';};
    const lower = Number(panel.querySelector('#transferScanLower').value);
    const upper = Number(panel.querySelector('#transferScanUpper').value);
    globalThis.Plotly.react(plot, [], {
      margin:{l:70,r:70,t:20,b:55},
      xaxis:{title:{text:parameter.selectedOptions[0].text + ' [V]'}, range:upper > lower ? [lower, upper] : [0,1]},
      yaxis:{title:{text:axis('transferScanLeft')},range:[0,1]},
      yaxis2:{title:{text:axis('transferScanRight')},overlaying:'y',side:'right',range:[0,1]},
      annotations:[{xref:'paper',yref:'paper',x:.5,y:.5,text:'No scan data yet',showarrow:false}],
    }, {responsive:true,displayModeBar:false});
  }
  for (const input of range.querySelectorAll('input')) input.addEventListener('input', draw);
  new ResizeObserver(draw).observe(panel.querySelector('#transferScanPlot'));
  const dialog = panel.querySelector('#transferSourceDialog');
  const form = panel.querySelector('#transferSourceForm');
  const rows = form.querySelector('tbody');
  for (const [id, label] of transferFields) {
    if (['h1', 'v1', 'h2', 'v2'].includes(id)) continue;
    const row = rows.insertRow();
    const heading = document.createElement('th');
    heading.scope = 'row';
    heading.textContent = label;
    row.append(heading);
    for (const key of ['supply', 'channel']) {
      const input = document.createElement('input');
      input.type = 'text';
      input.name = id + '-' + key;
      input.setAttribute('aria-label', label + (key === 'supply' ? ' power supply' : ' channel'));
      if (key === 'channel') {
        input.inputMode = 'numeric';
        input.pattern = '[0-9]+';
        input.title = 'Enter a nonnegative channel number or leave blank.';
        bindTrapKeys(input, () => form.requestSubmit(), stepTransferChannel);
      }
      row.insertCell().append(input);
    }
  }
  // The form defaults hold the last applied assignments until Preferences owns them.
  form.addEventListener('submit', () => {
    for (const input of form.querySelectorAll('input')) input.defaultValue = input.value.trim();
  });
  panel.querySelector('#transferSources').addEventListener('click', () => {
    form.reset();
    dialog.showModal();
  });
  panel.querySelector('#transferSourceClose').addEventListener('click', () => dialog.close());
}
