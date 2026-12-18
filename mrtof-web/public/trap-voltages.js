import {elementScale} from './layout-coordinates.js';

import {afgDecimalValue,formatAfgDecimal} from './afg-status.js';

// Shared validation uses the same stable field IDs as the Trap Voltages panel.
const fieldGroups = [
  ['analyte', ['acc', 'cool', 'xfer', 'thru'], ['shim', 'v3', 'v2', 'v1']],
  ['flat', ['acc-a', 'acc-r', 'cool', 'thru'], [...Array.from({length: 7}, (_, n) => 'f' + (n + 1)), 'rf-dc']],
  ['reference', ['acc', 'cool', 'xfer', 'thru'], ['v1', 'v2', 'v3', 'shim']],
];
export const trapVoltageFieldIds = Object.freeze(fieldGroups.flatMap(([trap, phases, electrodes]) =>
  phases.flatMap(phase => electrodes.map(electrode => `${trap}-${phase}-${electrode}`))));

// Map the voltage-grid field IDs to physical electrode rows and phase channels.
export const trapDacPhases = Object.freeze([
  ['acc-a', 'Acc. A'], ['acc-r', 'Acc. R'], ['cool', 'Cool'], ['xfer', 'Xfer'], ['thru', 'Thru'],
]);
const trapNames = {analyte: 'Analyte Trap', flat: 'Flat Trap', reference: 'Reference Trap'};
export const trapDacRows = Object.freeze(fieldGroups.flatMap(([trap, phases, electrodes]) =>
  electrodes.map(electrode => ({
    id: trap + '-' + electrode,
    trap,
    trapName: trapNames[trap],
    electrode: electrode === 'shim' ? 'Shim' : electrode === 'rf-dc' ? 'RF DC' : electrode.toUpperCase(),
    fields: Object.fromEntries(phases.map(phase => [
      phase === 'acc' ? (trap === 'analyte' ? 'acc-a' : 'acc-r') : phase,
      `${trap}-${phase}-${electrode}`,
    ])),
  }))));

export function emptyTrapDacConnections() {
  return Object.fromEntries(trapDacRows.map(row => [row.id, {
    dac: null,
    channels: Object.fromEntries(Object.keys(row.fields).map(phase => [phase, null])),
  }]));
}

// Legacy webserver.php explicitly labels DAC 0–15 in initControls()
// (lines 487–510). DAC 7 is RFm, the flat-trap RF DC bias.
// The Timing Controls panel identifies rQT as Analyte and fQT as Reference.
// Legacy channel 0 is eje for linear traps / Acc. A for the flat trap;
// channel 2 is the linear-trap accumulation / Acc. R for the flat trap.
const legacyTrapDacNumbers = Object.freeze({
  'analyte-shim': 15, // rShim
  'analyte-v3': 14,   // rR3
  'analyte-v2': 13,   // rR2
  'analyte-v1': 12,   // rR1
  'flat-f1': 0,
  'flat-f2': 5,
  'flat-f3': 4,
  'flat-f4': 6,      // F4(c)
  'flat-f5': 3,
  'flat-f6': 1,
  'flat-f7': 2,
  'flat-rf-dc': 7,   // RFm
  'reference-v1': 8,  // fR1
  'reference-v2': 9,  // fR2
  'reference-v3': 10, // fR3
  'reference-shim': 11, // fShim
});

const legacyTrapDacChannels = Object.freeze({
  analyte: {'acc-a': 2, cool: 1, xfer: 0, thru: 3},
  flat: {'acc-a': 0, 'acc-r': 2, cool: 1, thru: 3},
  reference: {'acc-r': 2, cool: 1, xfer: 0, thru: 3},
});

export function defaultTrapDacConnections() {
  return validateTrapDacConnections(Object.fromEntries(trapDacRows.map(row => [
    row.id, {dac: legacyTrapDacNumbers[row.id], channels: {...legacyTrapDacChannels[row.trap]}},
  ])));
}

function hasExactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function validateTrapDacConnections(connections, {allowLegacy = false} = {}) {
  if (!hasExactKeys(connections, trapDacRows.map(row => row.id))) {
    throw new Error('Define the connection mapping for all 16 trap DAC outputs.');
  }
  const usedDacs = new Set();
  return Object.fromEntries(trapDacRows.map(row => {
    const item = connections[row.id];
    const label = row.trapName + ' ' + row.electrode;
    if (!hasExactKeys(item, ['dac', 'channels'])) throw new Error('Invalid DAC mapping for ' + label);
    if (item.dac !== null && (!Number.isSafeInteger(item.dac) || item.dac < 0 || (!allowLegacy && item.dac > 15))) {
      throw new Error('DAC identifier must be 0–15: ' + label);
    }
    if (item.dac !== null) {
      if (!allowLegacy && usedDacs.has(item.dac)) throw new Error('DAC ' + item.dac + ' is assigned to more than one electrode.');
      usedDacs.add(item.dac);
    }
    const phases = Object.keys(row.fields);
    if (!hasExactKeys(item.channels, phases)) throw new Error('Invalid phase mapping for ' + label);
    const usedChannels = new Set();
    const channels = Object.fromEntries(phases.map(phase => {
      const channel = item.channels[phase];
      if (channel !== null && (!Number.isInteger(channel) || channel < 0 || channel > 3)) {
        throw new Error('DAC channel must be 0–3: ' + label + ' ' + phase);
      }
      if (channel !== null) {
        if (!allowLegacy && usedChannels.has(channel)) throw new Error('DAC channel ' + channel + ' is assigned to more than one phase: ' + label);
        usedChannels.add(channel);
      }
      return [phase, channel];
    }));
    return [row.id, {dac: item.dac, channels}];
  }));
}

// Extend a saved 15-electrode mapping without replacing any existing entry.
export function restoreSavedTrapDacConnections(connections, options = {}) {
  const oldIds = trapDacRows.map(row => row.id).filter(id => id !== 'flat-rf-dc');
  if (hasExactKeys(connections, oldIds)) {
    const rf = defaultTrapDacConnections()['flat-rf-dc'];
    // If the user assigned DAC 7 to an existing row, preserve that mapping.
    if (Object.values(connections).some(item => item?.dac === 7)) rf.dac = null;
    connections = {...connections, 'flat-rf-dc': rf};
  }
  return validateTrapDacConnections(connections, options);
}

export function stepTrapDacNumber(value, direction) {
  if (!Number.isInteger(value) || value < 0 || value > 15) return direction > 0 ? 0 : 15;
  return (value + (direction > 0 ? 1 : 15)) % 16;
}

// A newly submitted value wins; return the cells to clear without changing unrelated assignments.
export function conflictingTrapDacAssignments(connections, rowId, phase = null) {
  const row = connections[rowId];
  if (phase === null) {
    if (!Number.isInteger(row.dac) || row.dac < 0 || row.dac > 15) return [];
    return Object.entries(connections)
      .filter(([id, item]) => id !== rowId && item.dac === row.dac)
      .map(([id]) => ({id, phase: null}));
  }
  const channel = row.channels[phase];
  if (!Number.isInteger(channel) || channel < 0 || channel > 3) return [];
  return Object.entries(row.channels)
    .filter(([otherPhase, value]) => otherPhase !== phase && value === channel)
    .map(([otherPhase]) => ({id: rowId, phase: otherPhase}));
}

// Older versions permitted duplicate and out-of-range DAC assignments. Repair
// only the editable draft, so the user must explicitly Save any corrections.
export function repairLegacyTrapDacConnections(connections) {
  const draft = validateTrapDacConnections(connections, {allowLegacy: true});
  const usedDacs = new Set();
  for (const item of Object.values(draft)) {
    if (item.dac !== null && (item.dac > 15 || usedDacs.has(item.dac))) item.dac = null;
    if (item.dac !== null) usedDacs.add(item.dac);
    const usedChannels = new Set();
    for (const [phase, channel] of Object.entries(item.channels)) {
      if (channel === null) continue;
      if (usedChannels.has(channel)) item.channels[phase] = null;
      else usedChannels.add(channel);
    }
  }
  return validateTrapDacConnections(draft);
}

export function parseTrapVoltageText(text) {
  const value = text.trim();
  if (value === '') return null;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return NaN;
  const number = Number(value);
  return Number.isFinite(number) ? number : NaN;
}

export function trapVoltageCounts(value) {
  if (!Number.isFinite(value) || value < -327.68 || value > 327.67) {
    throw new Error('Voltage must be between -327.68 and 327.67 V (DAC protocol range).');
  }
  const counts = Math.round(value * 100);
  if (Math.abs(value * 100 - counts) > 1e-8) {
    throw new Error('The DAC resolution is 0.01 V. Enter a whole number of hundredths of a volt.');
  }
  return counts;
}

export function trapReadbackDiffers(readback, setpoint) {
  return Math.abs(readback - setpoint) > 0.015;
}

// The trap stepper adjusts the digit immediately left of the caret.
function hundredthsCaret(text) {
  const dot = text.indexOf('.');
  return dot < 0 ? text.length : Math.min(text.length, dot + 3);
}

export function bindAmplitudeInput(field, compare) {
  bindLocalAfgInput(field, compare, () => Number(field.max), () => 'Enter a value from 0 to '+field.max+' Vpp.');
}

export function bindFrequencyInput(field, compare) {
  bindLocalAfgInput(field, compare, () => Infinity, () => 'Enter a non-negative frequency in MHz.');
}

// The hundredths digit represents 10 kHz in MHz and 10 mV in Vpp.
function bindLocalAfgInput(field, compare, maximum, invalidMessage) {
  function clampCaret() {
    if (field.selectionStart !== field.selectionEnd) return;
    const min = hundredthsCaret(field.value);
    if (field.selectionStart < min) field.setSelectionRange(min, min);
  }
  for (const event of ['focus','click','selectionchange','keyup']) {
    field.addEventListener(event, clampCaret);
  }
  field.addEventListener('keydown', event => {
    if (event.shiftKey) return;
    const min = hundredthsCaret(field.value);
    if (event.key === 'Home' || (event.key === 'ArrowLeft' &&
        (event.ctrlKey || event.metaKey || event.altKey || field.selectionStart <= min))) {
      event.preventDefault();
      field.setSelectionRange(min, min);
    }
  });
  function validate() {
    const value = afgDecimalValue(field.value);
    const valid = !field.value || (Number.isFinite(value) && value <= maximum());
    field.setCustomValidity(valid ? '' : invalidMessage());
    return valid;
  }
  function commit() {
    if (!validate()) {
      field.reportValidity();
      return;
    }
    if (field.value) {
      const caret = field.selectionStart;
      field.value = formatAfgDecimal(afgDecimalValue(field.value));
      field.setSelectionRange(caret, caret);
      clampCaret();
    }
    compare();
  }
  field.addEventListener('input', validate);
  field.addEventListener('change', () => {
    if (!validate()) field.value = '';
    commit();
  });
  bindTrapKeys(field, commit, (text, caret, direction) => {
    if (field.disabled || !validate()) return {value:text, caret};
    // Pad short or empty entries before stepping, even if the browser has
    // not yet delivered a selectionchange event after a click or paste.
    const [whole, fraction=''] = text.split('.');
    const padded = (whole || '0') + '.' + fraction.padEnd(3,'0');
    const position = Math.max(hundredthsCaret(padded), caret + (text.startsWith('.') ? 1 : 0));
    const next = stepTrapVoltageText(padded, position, direction);
    const value = afgDecimalValue(next.value);
    return Number.isFinite(value) && value <= maximum() ? next : {value:text, caret};
  });
}

export function bindTrapKeys(input, write, step = stepTrapVoltageText) {
  input.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!event.repeat) void write(input);
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const next = step(input.value, input.selectionStart ?? 0, event.key === 'ArrowUp' ? 1 : -1);
      if (next.value !== input.value) {
        input.value = next.value;
        input.setSelectionRange(next.caret, next.caret);
        input.dispatchEvent(new Event('input', {bubbles: true}));
      }
    }
  });
}

// Decimal-place stepping with integer arithmetic: no binary floating-point
// rounding artifacts and no loss of the displayed fractional digits.
export function stepTrapVoltageText(value, caret, direction) {
  const step = direction > 0 ? 1n : -1n;
  if (value === '') return {value: direction > 0 ? '1.00' : '-1.00', caret: direction > 0 ? 4 : 5};
  const match = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(value);
  if (!match || !/\d/.test(value) || value.length > 40) return {value, caret};
  const [, sign, whole, fraction = ''] = match;
  const dot = value.indexOf('.');
  const decimalIndex = dot < 0 ? value.length : dot;
  caret = Math.max(0, Math.min(caret, value.length));
  let exponent;
  if (caret > 0 && value[caret - 1] === '.') exponent = -1;
  else {
    let index = caret - 1;
    if (!/\d/.test(value[index] || '')) {
      // Far left (or directly after the sign): use the first digit to the right.
      index = caret;
      while (index < value.length && !/[\d.]/.test(value[index])) index++;
    }
    if (value[index] === '.') exponent = -1;
    else if (/\d/.test(value[index] || '')) {
      exponent = index < decimalIndex ? decimalIndex - index - 1 : decimalIndex - index;
    } else return {value, caret};
  }
  const places = Math.max(fraction.length, -exponent, 0);
  const digits = (whole || '0') + fraction.padEnd(places, '0');
  const magnitude = BigInt(digits);
  const next = (sign === '-' ? -magnitude : magnitude) + step * 10n ** BigInt(exponent + places);
  const nextSign = next < 0n ? '-' : sign === '+' ? '+' : '';
  const nextDigits = (next < 0n ? -next : next).toString().padStart(1 + places, '0');
  const point = nextDigits.length - places;
  const nextValue = nextSign + (places ? nextDigits.slice(0, point) + '.' + nextDigits.slice(point) : nextDigits + (dot >= 0 ? '.' : ''));
  const nextDecimal = nextValue.indexOf('.') < 0 ? nextValue.length : nextValue.indexOf('.');
  const nextCaret = caret === 0 ? 0 : Math.max(0, Math.min(nextValue.length, caret + nextDecimal - decimalIndex));
  return {value: nextValue, caret: nextCaret};
}

export function scaleTrapVoltageText(text, factor) {
  if (!Number.isFinite(factor) || factor < 0 || factor > 2) {
    throw new Error('Scale factor must be between 0 and 2.');
  }
  const value = parseTrapVoltageText(text);
  if (value === null) return '';
  if (!Number.isFinite(value)) throw new Error('Correct invalid voltage entries before scaling.');
  if (factor === 1) return text;
  const result = value * factor;
  const scaled = Math.sign(result) * Math.round(Math.abs(result) * 100) / 100;
  trapVoltageCounts(scaled);
  return scaled.toFixed(2);
}

export function shiftTrapVoltageText(text, offset) {
  if (!Number.isFinite(offset) || offset < -1 || offset > 1) {
    throw new Error('Shift must be between -1.00 and 1.00 V.');
  }
  trapVoltageCounts(offset);
  const value = parseTrapVoltageText(text);
  if (value === null) return '';
  if (!Number.isFinite(value)) throw new Error('Correct invalid voltage entries before shifting.');
  if (offset === 0) return text;
  const result = value + offset;
  const shifted = Math.sign(result) * Math.round(Math.abs(result) * 100) / 100;
  trapVoltageCounts(shifted);
  return shifted.toFixed(2);
}

export function validateTrapVoltages(voltages, fieldIds = trapVoltageFieldIds) {
  if (!voltages || typeof voltages !== 'object' || Array.isArray(voltages) ||
      Object.keys(voltages).length !== fieldIds.length) {
    throw new Error(fieldIds === trapVoltageFieldIds ? 'The preset must contain exactly the trap voltage fields.' : 'The preset must contain exactly the voltage fields for this panel.');
  }
  return Object.fromEntries(fieldIds.map(id => {
    if (!Object.hasOwn(voltages, id)) throw new Error('Missing voltage field: ' + id);
    const value = voltages[id];
    if (value !== null && !Number.isFinite(value)) throw new Error('Invalid voltage value: ' + id);
    return [id, value];
  }));
}

export function validateTrapPreset(input, {allowLegacy = false, fieldIds = trapVoltageFieldIds} = {}) {
  if (typeof input?.name !== 'string' || !input.name.trim() || input.name.length > 40) {
    throw new Error('Enter a preset name of 1–40 characters.');
  }
  if (typeof input.description !== 'string' || input.description.length > 256) {
    throw new Error('The description must be at most 256 characters.');
  }
  let voltages = input.voltages;
  const rfFields = trapVoltageFieldIds.filter(id => id.endsWith('-rf-dc'));
  const oldFields = trapVoltageFieldIds.filter(id => !id.endsWith('-rf-dc'));
  // Old presets contain no RF DC values. Preserve the existing values and
  // represent the unknown voltages as blank, not as an invented zero.
  if (allowLegacy && fieldIds === trapVoltageFieldIds && hasExactKeys(voltages, oldFields)) {
    voltages = {...voltages, ...Object.fromEntries(rfFields.map(id => [id, null]))};
  }
  return {
    name: input.name.trim(),
    description: input.description,
    voltages: validateTrapVoltages(voltages, fieldIds),
  };
}

async function readTrapProgress(response, onProgress, operation) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '', result;
  function processLine(line) {
    if (!line.trim()) return;
    if (result) throw new Error('Unexpected data after the ' + operation + ' result.');
    const event = JSON.parse(line);
    if (event.error) throw new Error(event.error);
    if (event.done === true) result = event;
    else onProgress(event);
  }
  try {
    while (true) {
      const {done, value} = await reader.read();
      pending += done ? decoder.decode() : decoder.decode(value, {stream: true});
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) processLine(line);
      if (done) break;
    }
    processLine(pending);
    if (!result) throw new Error(operation + ' response ended before completion.' +
      (operation === 'Set All' ? ' Use Read to check device state.' : ''));
    return result;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function trapRequest(path, body, onProgress) {
  const session = await fetch('/api/session');
  if (!session.ok) throw new Error('Could not connect to the control server.');
  const {token} = await session.json();
  const response = await fetch('/api/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {'X-MRTOF-Token': token, ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });
  if (response.ok && onProgress && response.headers?.get('content-type')?.includes('application/x-ndjson')) {
    return readTrapProgress(response, onProgress, path === 'trap-dac/read' ? 'Read' : 'Set All');
  }
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || 'Trap configuration request failed.'), {status: response.status});
  return result;
}

export function initializeVoltagePresets(panel, {
  prefix = 'trap',
  route = 'trap-presets',
  fields = new Map([...panel.querySelectorAll('.trap-voltage-grid input[type="text"]')].map(input => [input.id, input])),
  fieldIds = prefix === 'trap' ? trapVoltageFieldIds : [...fields.keys()],
  onLoad = () => prefix === 'trap' && panel.dispatchEvent(new Event('trap-voltage-values-replaced')),
} = {}) {
  const presetRequest = (path, body) => trapRequest(route + path, body);
  const $ = id => panel.querySelector('#' + prefix + id);
  const status = $('PresetStatus');
  const saveDialog = $('SaveDialog');
  const saveForm = $('SaveForm');
  const nameInput = $('PresetName');
  const descriptionInput = $('PresetDescription');
  const saveStatus = $('SaveStatus');
  const saveConfirm = $('SaveConfirm');
  const saveCancel = $('SaveCancel');
  const names = $('SaveNames');
  let saving = false;
  let saveGeneration = 0;

  function count(input, output) {
    output.textContent = input.value.length + ' / ' + input.maxLength;
    output.classList.toggle('near-limit', input.value.length >= input.maxLength * 0.9);
  }
  function updateName() {
    count(nameInput, $('PresetNameCount'));
    const key = nameInput.value.trim().toLowerCase();
    names.selectedIndex = [...names.options].findIndex(option => option.value && option.textContent.toLowerCase() === key);
    saveConfirm.textContent = names.value ? 'Overwrite…' : 'Save';
  }
  nameInput.addEventListener('input', updateName);
  descriptionInput.addEventListener('input', () => count(descriptionInput, $('PresetDescriptionCount')));
  names.addEventListener('change', () => {
    if (!names.value) return;
    nameInput.value = names.selectedOptions[0].textContent;
    updateName();
  });
  async function refreshSaveNames() {
    const generation = ++saveGeneration;
    names.disabled = saveConfirm.disabled = true;
    try {
      const {presets} = await presetRequest('');
      if (generation !== saveGeneration || !saveDialog.open) return;
      names.replaceChildren(...presets.map(entry => new Option(entry.name, entry.id)));
      if (!presets.length) names.add(new Option('No saved presets yet', ''));
      names.disabled = !presets.length;
    } catch {
      if (generation !== saveGeneration || !saveDialog.open) return;
      names.replaceChildren(new Option('Could not retrieve saved names', ''));
    } finally {
      if (generation === saveGeneration && saveDialog.open) {
        updateName();
        saveConfirm.disabled = saving;
      }
    }
  }

  $('SavePreset').addEventListener('click', () => {
    saveForm.reset();
    saveStatus.textContent = '';
    names.replaceChildren(new Option('Loading saved names…', ''));
    count(descriptionInput, $('PresetDescriptionCount'));
    updateName();
    saveDialog.showModal();
    void refreshSaveNames();
    nameInput.focus();
  });
  saveCancel.addEventListener('click', () => saveDialog.close());
  saveDialog.addEventListener('cancel', event => {
    if (saving) event.preventDefault();
  });
  saveForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (saving || saveConfirm.disabled) return;
    try {
      const voltages = Object.fromEntries([...fields].map(([id, input]) => {
        const value = parseTrapVoltageText(input.value);
        if (Number.isNaN(value)) throw new Error('Invalid voltage in ' + input.getAttribute('aria-label'));
        return [id, value];
      }));
      const preset = validateTrapPreset({name: nameInput.value, description: descriptionInput.value, voltages}, {fieldIds});
      updateName();
      if (names.value) {
        if (!window.confirm('Overwrite “' + names.selectedOptions[0].textContent + '” with the current voltages and description?')) return;
        preset.overwriteId = names.value;
      }
      saving = true;
      names.disabled = true;
      saveConfirm.disabled = saveCancel.disabled = true;
      nameInput.disabled = descriptionInput.disabled = true;
      saveStatus.textContent = 'Saving preset…';
      const result = await presetRequest('', preset);
      status.textContent = 'Saved preset: ' + result.preset.name + '. No hardware was contacted.';
      saveDialog.close();
    } catch (error) {
      saveStatus.textContent = 'Could not save preset: ' + error.message;
      if (error.status === 409) await refreshSaveNames();
    } finally {
      saving = false;
      names.disabled = !names.options[0]?.value;
      saveConfirm.disabled = saveCancel.disabled = false;
      nameInput.disabled = descriptionInput.disabled = false;
    }
  });

  const loadDialog = $('LoadDialog');
  const list = $('PresetList');
  const description = $('SelectedDescription');
  const loadStatus = $('LoadStatus');
  const loadConfirm = $('LoadConfirm');
  const loadCancel = $('LoadCancel');
  const deleteButton = $('DeletePreset');
  let entries = [];
  let loadingList = false;
  let committing = false;
  let generation = 0;

  const selected = () => entries.find(preset => preset.id === list.value);
  function updateSelection() {
    const entry = selected();
    description.textContent = entry ? (entry.description || '(No description)') : 'Select a preset.';
    list.disabled = loadingList || committing || entries.length === 0;
    loadConfirm.disabled = deleteButton.disabled = loadingList || committing || !entry;
    loadCancel.disabled = committing;
  }
  function renderList(presets, selectedId) {
    entries = presets;
    list.replaceChildren(...entries.map(entry => {
      const option = document.createElement('option');
      option.value = entry.id;
      option.textContent = entry.name;
      return option;
    }));
    list.value = entries.some(entry => entry.id === selectedId) ? selectedId : (entries[0]?.id || '');
    updateSelection();
  }
  list.addEventListener('change', updateSelection);
  loadCancel.addEventListener('click', () => loadDialog.close());
  loadDialog.addEventListener('cancel', event => {
    if (committing) event.preventDefault();
  });
  async function refreshPresets(open = false) {
    if (!open && (!loadDialog.open || committing)) return;
    const selectedId = list.value;
    const requestGeneration = ++generation;
    loadingList = true;
    if (open) renderList([]);
    else updateSelection();
    loadStatus.textContent = 'Loading saved presets…';
    if (open) loadDialog.showModal();
    try {
      const result = await presetRequest('');
      if (!loadDialog.open || requestGeneration !== generation) return;
      renderList(result.presets, selectedId);
      loadStatus.textContent = entries.length ? '' : 'No presets have been saved yet.';
    } catch (error) {
      if (loadDialog.open && requestGeneration === generation) {
        loadStatus.textContent = 'Could not retrieve presets: ' + error.message;
      }
    } finally {
      if (requestGeneration === generation) {
        loadingList = false;
        updateSelection();
      }
    }
  }
  $('LoadPreset').addEventListener('click', () => void refreshPresets(true));
  panel.ownerDocument?.defaultView?.addEventListener('mrtof-control-update', ({detail:{key}}) => {
    if (key !== '/api/' + route) return;
    void refreshPresets();
    if (saveDialog.open && !saving) void refreshSaveNames();
  });

  loadConfirm.addEventListener('click', async () => {
    const entry = selected();
    if (!entry || committing || loadingList) return;
    committing = true;
    updateSelection();
    loadStatus.textContent = 'Loading preset…';
    try {
      const result = await presetRequest('/load', {id: entry.id});
      const voltages = validateTrapVoltages(result.preset.voltages, fieldIds);
      // Apply only after the full preset has passed validation. Never contact hardware.
      for (const [id, input] of fields) {
        const value = voltages[id];
        input.value = value === null ? '' : String(value);
      }
      onLoad();
      status.textContent = 'Loaded preset: ' + result.preset.name + '. No hardware was contacted.';
      loadDialog.close();
    } catch (error) {
      loadStatus.textContent = 'Could not load preset: ' + error.message;
    } finally {
      committing = false;
      updateSelection();
    }
  });

  deleteButton.addEventListener('click', async () => {
    const entry = selected();
    if (!entry || committing || loadingList) return;
    if (!window.confirm('Delete the preset "' + entry.name + '"? This cannot be undone.')) return;
    committing = true;
    updateSelection();
    loadStatus.textContent = 'Deleting preset…';
    try {
      const result = await presetRequest('/delete', {id: entry.id, confirm: true});
      renderList(result.presets);
      loadStatus.textContent = 'Deleted preset: ' + entry.name;
      status.textContent = 'Deleted preset: ' + entry.name + '. Current voltage values are unchanged.';
    } catch (error) {
      loadStatus.textContent = 'Could not delete preset: ' + error.message;
    } finally {
      committing = false;
      updateSelection();
    }
  });
}

function initializeTrapDacConnections(panel) {
  const $ = id => panel.querySelector('#' + id);
  const dialog = $('trapDacDialog');
  const form = $('trapDacForm');
  const save = $('trapDacSave');
  const cancel = $('trapDacCancel');
  const status = $('trapDacStatus');
  const body = $('trapDacRows');
  const controls = new Map();
  let loading = false, saving = false, loaded = false, generation = 0;
  let savedConnections = emptyTrapDacConnections();

  // Render rows in the same left-to-right order as the three voltage arrays.
  for (const row of trapDacRows) {
    const tr = document.createElement('tr');
    if (trapDacRows.find(entry => entry.trap === row.trap) === row) {
      tr.className = 'trap-dac-group-start';
      const group = document.createElement('th');
      group.scope = 'rowgroup';
      group.rowSpan = trapDacRows.filter(entry => entry.trap === row.trap).length;
      group.textContent = row.trapName;
      tr.append(group);
    }
    const electrode = document.createElement('th');
    electrode.scope = 'row';
    electrode.textContent = row.electrode;
    tr.append(electrode);

    const label = row.trapName + ' ' + row.electrode;
    const dacCell = document.createElement('td');
    const dac = document.createElement('input');
    dac.type = 'number';
    dac.min = '0';
    dac.max = '15';
    dac.step = '1';
    dac.placeholder = '--';
    dac.setAttribute('aria-label', label + ' DAC identifier (0–15)');
    const stepper = document.createElement('div');
    stepper.className = 'trap-dac-stepper';
    const stepButtons = document.createElement('div');
    stepButtons.className = 'trap-dac-step-buttons';
    const steppers = [];
    for (const [direction, symbol, action] of [[1, '▲', 'Increase'], [-1, '▼', 'Decrease']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.tabIndex = -1;
      button.textContent = symbol;
      button.setAttribute('aria-label', action + ' ' + label + ' DAC identifier');
      // Keep focus on the numeric field while stepping so intermediate
      // numbers are drafts, not newly submitted assignments.
      button.addEventListener('mousedown', event => event.preventDefault());
      button.addEventListener('click', () => {
        dac.focus();
        stepDac(row.id, direction);
      });
      steppers.push(button);
      stepButtons.append(button);
    }
    dac.addEventListener('input', updateDirty);
    dac.addEventListener('change', () => submitAssignment(row.id));
    dac.addEventListener('blur', () => submitAssignment(row.id));
    dac.addEventListener('keydown', event => {
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        stepDac(row.id, event.key === 'ArrowUp' ? 1 : -1);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        submitAssignment(row.id);
      }
    });
    stepper.append(dac, stepButtons);
    dacCell.append(stepper);
    tr.append(dacCell);

    const channels = new Map();
    for (const [phase, phaseLabel] of trapDacPhases) {
      const cell = document.createElement('td');
      if (Object.hasOwn(row.fields, phase)) {
        const select = document.createElement('select');
        select.setAttribute('aria-label', label + ' ' + phaseLabel + ' DAC channel');
        for (const value of ['', '0', '1', '2', '3']) {
          const option = document.createElement('option');
          option.value = value;
          option.textContent = value === '' ? '--' : value;
          select.append(option);
        }
        select.addEventListener('change', () => submitAssignment(row.id, phase));
        channels.set(phase, select);
        cell.append(select);
      } else {
        cell.className = 'trap-dac-not-applicable';
        cell.textContent = '—';
        cell.setAttribute('aria-label', 'Not applicable');
      }
      tr.append(cell);
    }
    controls.set(row.id, {dac, channels, steppers});
    body.append(tr);
  }

  function updateControls() {
    const disabled = loading || saving || !loaded;
    save.disabled = disabled;
    cancel.disabled = saving;
    for (const {dac, channels, steppers} of controls.values()) {
      dac.disabled = disabled;
      for (const button of steppers) button.disabled = disabled;
      for (const select of channels.values()) select.disabled = disabled;
    }
  }
  function display(connections) {
    for (const [id, {dac, channels}] of controls) {
      const item = connections[id];
      dac.value = item.dac === null ? '' : String(item.dac);
      for (const [phase, select] of channels) {
        select.value = item.channels[phase] === null ? '' : String(item.channels[phase]);
      }
    }
  }
  function readDraft() {
    return Object.fromEntries([...controls].map(([id, {dac, channels}]) => [id, {
      dac: dac.validity.badInput ? NaN : (dac.value === '' ? null : dac.valueAsNumber),
      channels: Object.fromEntries([...channels].map(([phase, select]) =>
        [phase, select.value === '' ? null : Number(select.value)])),
    }]));
  }
  panel.ownerDocument?.defaultView?.addEventListener('mrtof-control-update', ({detail:{key,value}}) => {
    if (key !== 'trap-connections') return;
    panel.dispatchEvent(new Event('trap-dac-connections-changed'));
    if (!dialog.open || !loaded || loading || saving) return;
    const draft = readDraft();
    const next = structuredClone(value);
    for (const id of controls.keys()) {
      if (draft[id].dac !== savedConnections[id].dac) next[id].dac = draft[id].dac;
      for (const phase of Object.keys(draft[id].channels)) {
        if (draft[id].channels[phase] !== savedConnections[id].channels[phase]) next[id].channels[phase] = draft[id].channels[phase];
      }
    }
    savedConnections = value;
    display(next);
    updateDirty();
  });

  function updateDirty() {
    const draft = readDraft();
    let dirty = false;
    for (const [id, {dac, channels}] of controls) {
      const dacChanged = draft[id].dac !== savedConnections[id].dac;
      dac.classList.toggle('trap-dac-dirty', dacChanged);
      dirty ||= dacChanged;
      for (const [phase, select] of channels) {
        const changed = draft[id].channels[phase] !== savedConnections[id].channels[phase];
        select.classList.toggle('trap-dac-dirty', changed);
        dirty ||= changed;
      }
    }
    return dirty;
  }

  function submitAssignment(id, phase = null) {
    if (!loaded || loading || saving) return;
    const draft = readDraft();
    const conflicts = conflictingTrapDacAssignments(draft, id, phase);
    for (const conflict of conflicts) {
      const other = controls.get(conflict.id);
      if (conflict.phase === null) other.dac.value = '';
      else other.channels.get(conflict.phase).value = '';
    }
    const dirty = updateDirty();
    if (conflicts.length) {
      status.textContent = phase === null
        ? 'DAC ' + draft[id].dac + ' reassigned; previous electrode assignment cleared. Save to apply.'
        : 'Channel ' + draft[id].channels[phase] + ' reassigned; previous phase assignment cleared. Save to apply.';
    } else status.textContent = dirty ? 'Unsaved changes are highlighted in yellow.' : '';
  }

  function stepDac(id, direction) {
    if (!loaded || loading || saving) return;
    const {dac} = controls.get(id);
    dac.value = String(stepTrapDacNumber(dac.valueAsNumber, direction));
    status.textContent = updateDirty() ? 'Unsaved changes are highlighted in yellow.' : '';
  }

  $('trapDefineDac').addEventListener('click', async () => {
    const requestGeneration = ++generation;
    loading = true;
    loaded = false;
    savedConnections = emptyTrapDacConnections();
    display(savedConnections);
    updateDirty();
    updateControls();
    status.textContent = 'Loading DAC connections…';
    dialog.showModal();
    try {
      const result = await trapRequest('trap-dac-connections');
      if (!dialog.open || requestGeneration !== generation) return;
      savedConnections = validateTrapDacConnections(result.connections, {allowLegacy: true});
      display(repairLegacyTrapDacConnections(savedConnections));
      loaded = true;
      status.textContent = updateDirty()
        ? 'Conflicting or out-of-range legacy assignments were cleared in the draft. Review and Save to keep the corrections.'
        : '';
    } catch (error) {
      if (dialog.open && requestGeneration === generation) {
        status.textContent = 'Could not load DAC connections: ' + error.message;
      }
    } finally {
      if (requestGeneration === generation) {
        loading = false;
        updateControls();
      }
    }
  });
  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => {
    if (saving) event.preventDefault();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!loaded || loading || saving) return;
    try {
      const connections = validateTrapDacConnections(readDraft());
      saving = true;
      updateControls();
      status.textContent = 'Saving DAC connections…';
      await trapRequest('trap-dac-connections', {connections});
      savedConnections = connections;
      updateDirty();
      panel.dispatchEvent(new Event('trap-dac-connections-changed'));
      $('trapPresetStatus').textContent = 'DAC connections saved. No hardware was contacted.';
      dialog.close();
    } catch (error) {
      status.textContent = 'Could not save DAC connections: ' + error.message;
    } finally {
      saving = false;
      updateControls();
    }
  });
}

export function initializeTrapDacReadback(panel) {
  const button = panel.querySelector('#trapRead');
  const status = panel.querySelector('#trapReadStatus');
  const inputs = new Map([...panel.querySelectorAll('.trap-voltage-grid input[type="text"]')]
    .map(input => [input.id, input]));
  const baseline = new Map([...inputs].map(([id, input]) => [id, parseTrapVoltageText(input.value)]));
  let reading = false, writing = false, automaticAttempted = false, revision = 0;

  function updateDirty(input) {
    const value = parseTrapVoltageText(input.value);
    const dirty = Number.isNaN(value) || value !== baseline.get(input.id);
    input.classList.toggle('trap-voltage-dirty', dirty);
  }
  function updateAllDirty() {
    for (const input of inputs.values()) updateDirty(input);
  }
  panel.ownerDocument?.defaultView?.addEventListener('mrtof-control-update', ({detail:{key,value}}) => {
    if (!key.startsWith('trap:') || reading || writing) return;
    const input = inputs.get(key.slice('trap:'.length));
    if (!input) return;
    if (!input.classList.contains('trap-voltage-dirty') && document.activeElement !== input) input.value = value.toFixed(2);
    baseline.set(input.id, value);
    revision++;
    updateDirty(input);
  });

  panel.addEventListener('input', event => {
    if (inputs.get(event.target.id) === event.target) {
      revision++;
      updateDirty(event.target);
    }
  });
  panel.addEventListener('trap-voltage-values-replaced', () => {
    revision++;
    updateAllDirty();
  });
  panel.addEventListener('trap-dac-connections-changed', () => {
    revision++;
    for (const id of baseline.keys()) baseline.set(id, null);
    updateAllDirty();
    status.textContent = 'DAC connections changed. Read again to refresh voltages.';
  });

  const scaleButton = panel.querySelector('#trapScale');
  const scaleFactor = panel.querySelector('#trapScaleFactor');
  const shiftButton = panel.querySelector('#trapShift');
  const shiftOffset = panel.querySelector('#trapShiftOffset');
  const setAllButton = panel.querySelector('#trapSetAll');
  const setAllProgress = panel.querySelector('#trapSetAllProgress');
  let bulkWriting = false;
  function updateOperationControls() {
    const busy = reading || writing;
    button.disabled = setAllButton.disabled = busy;
    scaleFactor.disabled = shiftOffset.disabled = busy;
    scaleButton.disabled = busy || !scaleFactor.value || !scaleFactor.validity.valid;
    shiftButton.disabled = busy || !shiftOffset.value || !shiftOffset.validity.valid;
    for (const input of inputs.values()) input.disabled = bulkWriting;
    panel.querySelector('#trapLoadPreset').disabled = bulkWriting;
    panel.querySelector('#trapDefineDac').disabled = bulkWriting;
  }
  for (const control of [scaleFactor, shiftOffset]) {
    control.addEventListener('input', updateOperationControls);
    control.addEventListener('blur', () => {
      if (control.value && control.validity.valid) {
        control.value = control.valueAsNumber.toFixed(2);
      }
    });
  }
  scaleButton.addEventListener('click', () => {
    if (reading || writing) return;
    try {
      if (!scaleFactor.value || !scaleFactor.validity.valid) throw new Error('Enter a scale factor from 0 to 2.');
      const factor = scaleFactor.valueAsNumber;
      // Compute and validate every value before changing any field.
      const scaled = [...inputs.values()].map(input => [input, scaleTrapVoltageText(input.value, factor)]);
      for (const [input, value] of scaled) input.value = value;
      panel.dispatchEvent(new Event('trap-voltage-values-replaced'));
      scaleFactor.value = '1.00';
      setAllButton.hidden = false;
      updateOperationControls();
      status.textContent = 'Voltages scaled by ' + factor.toFixed(2) + '. Press Set All to submit all voltages.';
    } catch (error) {
      status.textContent = 'Scale failed: ' + error.message;
    }
  });

  shiftButton.addEventListener('click', () => {
    if (reading || writing) return;
    try {
      if (!shiftOffset.value || !shiftOffset.validity.valid) throw new Error('Enter a shift from -1.00 to 1.00 V.');
      const offset = shiftOffset.valueAsNumber;
      // Validate the entire shifted table before changing any displayed value.
      const shifted = [...inputs.values()].map(input => [input, shiftTrapVoltageText(input.value, offset)]);
      for (const [input, value] of shifted) input.value = value;
      panel.dispatchEvent(new Event('trap-voltage-values-replaced'));
      shiftOffset.value = '0.00';
      setAllButton.hidden = false;
      updateOperationControls();
      status.textContent = 'Voltages shifted by ' + offset.toFixed(2) + ' V. Press Set All to submit all voltages.';
    } catch (error) {
      status.textContent = 'Shift failed: ' + error.message;
    }
  });

  setAllButton.addEventListener('click', async () => {
    if (reading || writing || setAllButton.hidden) return;
    try {
      const voltages = Object.fromEntries([...inputs].map(([id, input]) => {
        const value = parseTrapVoltageText(input.value);
        if (value === null) return [id, null];
        try {
          return [id, trapVoltageCounts(value) / 100];
        } catch (error) {
          throw new Error(input.getAttribute('aria-label') + ': ' + error.message);
        }
      }));
      const populated = Object.entries(voltages).filter(([, value]) => value !== null);
      if (!populated.length) throw new Error('No voltage values to submit.');
      writing = bulkWriting = true;
      updateOperationControls();
      const total = populated.length;
      setAllProgress.max = total;
      setAllProgress.value = 0;
      setAllProgress.hidden = false;
      const confirmed = new Set();
      function validEntry(entry) {
        return entry && typeof entry.fieldId === 'string' && Object.hasOwn(voltages, entry.fieldId) &&
          voltages[entry.fieldId] !== null && entry.setpoint === voltages[entry.fieldId] &&
          Number.isFinite(entry.readback);
      }
      function markSubmitted(id, submitted) {
        const input = inputs.get(id);
        baseline.set(id, submitted);
        if (parseTrapVoltageText(input.value) === submitted && submitted !== null) {
          input.value = submitted.toFixed(2);
        }
        updateDirty(input);
      }
      function showProgress({completed, total: reportedTotal, entry}) {
        if (reportedTotal !== total || !Number.isInteger(completed) ||
            completed < setAllProgress.value || completed > total) {
          throw new Error('Invalid Set All progress response. Use Read to check device state.');
        }
        // Older servers may report only a count. Never infer the electrode
        // or clear a field without its own successful write/readback result.
        if (entry !== undefined) {
          if (completed !== setAllProgress.value + 1 || !validEntry(entry) ||
              confirmed.has(entry.fieldId)) {
            throw new Error('Invalid Set All channel result. Use Read to check device state.');
          }
          confirmed.add(entry.fieldId);
          markSubmitted(entry.fieldId, entry.setpoint);
          revision++;
        }
        setAllProgress.value = completed;
        status.textContent = 'Set All: ' + completed + ' / ' + total + ' voltages submitted (' +
          Math.floor(completed * 100 / total) + '%)…';
      }
      showProgress({completed: 0, total});
      const result = await trapRequest('trap-dac/write-all', {voltages, progress: true}, showProgress);
      if (result.mode === 'simulation') {
        status.textContent = 'Simulation mode. Voltages were not sent to hardware.';
        return;
      }
      const results = result.results;
      const received = new Set();
      if (result.mode !== 'live' || !Array.isArray(results) || results.length !== populated.length ||
          results.some(entry => {
            if (!validEntry(entry) || received.has(entry.fieldId)) return true;
            received.add(entry.fieldId);
            return false;
          })) {
        throw new Error('Unexpected or incomplete DAC write response. Read back before retrying.');
      }
      for (const id of inputs.keys()) markSubmitted(id, voltages[id]);
      revision++;
      setAllButton.hidden = true;
      const different = results.filter(entry => trapReadbackDiffers(entry.readback, entry.setpoint)).length;
      status.textContent = 'Set All: ' + results.length + ' voltages submitted with readback.' +
        (different ? ' ' + different + ' readbacks differ from the requested setpoints.' : '');
    } catch (error) {
      status.textContent = 'Set All not verified: ' + error.message;
    } finally {
      setAllProgress.hidden = true;
      writing = bulkWriting = false;
      updateOperationControls();
    }
  });

  async function write(input) {
    if (reading || writing) {
      status.textContent = 'A DAC operation is in progress. Press Enter again when it finishes.';
      return;
    }
    const number = parseTrapVoltageText(input.value);
    try {
      if (number === null || Number.isNaN(number)) throw new Error('Enter a valid voltage.');
      const voltage = trapVoltageCounts(number) / 100;
      if (!input.classList.contains('trap-voltage-dirty')) return;
      writing = true;
      updateOperationControls();
      const submitted = input.value;
      const label = input.getAttribute('aria-label');
      status.textContent = 'Writing ' + label + ': ' + voltage.toFixed(2) + ' V…';
      const result = await trapRequest('trap-dac/write', {fieldId: input.id, voltage});
      if (result.mode === 'simulation') {
        status.textContent = 'Simulation mode. Voltage was not sent to hardware.';
        return;
      }
      if (result.mode !== 'live' || result.fieldId !== input.id ||
          result.setpoint !== voltage || !Number.isFinite(result.readback)) {
        throw new Error('Unexpected DAC write response. Read back before retrying.');
      }
      baseline.set(input.id, result.setpoint);
      if (input.value === submitted) {
        const caret = input.selectionStart;
        const formatted = result.setpoint.toFixed(2);
        input.value = formatted;
        if (document.activeElement === input && caret !== null) {
          input.setSelectionRange(Math.min(caret, formatted.length), Math.min(caret, formatted.length));
        }
      }
      revision++;
      updateDirty(input);
      status.textContent = 'DAC ' + result.dac + ' channel ' + result.channel +
        ': submitted ' + voltage.toFixed(2) + ' V; readback ' + result.readback.toFixed(2) + ' V' +
        (trapReadbackDiffers(result.readback, voltage) ? ' (different from requested setpoint).' : '.');
    } catch (error) {
      status.textContent = 'Voltage not verified: ' + error.message;
    } finally {
      writing = false;
      updateOperationControls();
    }
  }

  for (const input of inputs.values()) {
    bindTrapKeys(input, write);
  }

  async function read() {
    if (reading || writing) return;
    reading = true;
    updateOperationControls();
    const initialRevision = revision;
    const initial = new Map([...inputs].map(([id, input]) => [id, input.value]));
    status.textContent = 'Reading trap DAC voltages…';
    setAllProgress.max = inputs.size;
    setAllProgress.value = 0;
    setAllProgress.hidden = false;
    let readTotal = null;
    try {
      const result = await trapRequest('trap-dac/read', {progress: true}, ({completed, total}) => {
        if (!Number.isInteger(total) || total < 1 || total > inputs.size ||
            (readTotal !== null && total !== readTotal) || !Number.isInteger(completed) ||
            completed < setAllProgress.value || completed > total) {
          throw new Error('Invalid DAC readback progress response.');
        }
        readTotal = total;
        setAllProgress.max = total;
        setAllProgress.value = completed;
        status.textContent = 'Read: ' + completed + ' / ' + total + ' voltages read (' +
          Math.floor(completed * 100 / total) + '%)…';
      });
      if (result.mode === 'simulation') {
        status.textContent = 'Simulation mode. Live trap DAC readings are unavailable.';
        return;
      }
      if (result.mode === 'unconfigured') {
        status.textContent = 'Set the 16-ch DAC IP in Preferences to read trap voltages.';
        return;
      }
      if (result.mode === 'unassigned') {
        status.textContent = 'No DAC channels are assigned. Define DAC Connections first.';
        return;
      }
      if (result.mode !== 'live' || !result.readings || typeof result.readings !== 'object') {
        throw new Error('Unexpected DAC readback response.');
      }
      const readings = Object.entries(result.readings);
      if (!readings.length || (readTotal !== null && readings.length !== readTotal) ||
          readings.some(([id, value]) => !inputs.has(id) || !Number.isFinite(value))) {
        throw new Error('Invalid DAC readback values.');
      }
      // Do not replace edits or a newly loaded preset made while the read is pending.
      if (revision !== initialRevision || [...inputs].some(([id, input]) => input.value !== initial.get(id))) {
        status.textContent = 'Voltages changed during readback; the snapshot was discarded. Click Read to refresh.';
        return;
      }
      for (const [id, value] of readings) {
        inputs.get(id).value = value.toFixed(2);
        baseline.set(id, value);
      }
      panel.dispatchEvent(new Event('trap-voltage-values-replaced'));
      const unassigned = inputs.size - readings.length;
      status.textContent = 'DAC readback: ' + readings.length + ' voltage fields updated from ' +
        result.target.ip + ':' + result.target.port + (unassigned ? '; ' + unassigned + ' unassigned fields unchanged.' : '.');
    } catch (error) {
      status.textContent = 'Readback unavailable: ' + error.message + ' Existing voltages unchanged.';
    } finally {
      setAllProgress.hidden = true;
      reading = false;
      updateOperationControls();
    }
  }
  button.addEventListener('click', () => {
    automaticAttempted = true;
    return read();
  });
  function readOnFirstOpen() {
    if (location.hash !== '#trap-voltages' || automaticAttempted) return;
    // Reopening the tab later must not silently overwrite an edited or loaded preset.
    automaticAttempted = true;
    void read();
  }
  window.addEventListener('hashchange', readOnFirstOpen);
  readOnFirstOpen();
}

export function scanParameters(type, selection) {
  if (type === 'dc') {
    return trapDacRows.filter(row => row.fields[selection]).map(row => ({
      id: row.fields[selection], label: row.trapName + ' · ' + row.electrode, unit: 'V',
    }));
  }
  const trap = selection;
  return [
    {id: trap + '-frequency', label: 'Frequency', unit: 'MHz'},
    {id: trap + '-v-afg', label: 'Amplitude', unit: 'Vpp'},
    ...(trap === 'flat' ? [{id: 'flat-phase', label: 'Phase', unit: '°'}] : []),
  ];
}

export function minimumScanStep(unit) {
  return unit === 'MHz' ? 0.000001 : 0.1;
}

export function scanBounds(id, preferences, frequency) {
  if (id.endsWith('-v-afg')) {
    const max = Number(preferences[id.split('-')[0] + 'AfgMaxVpp']);
    return Number.isFinite(max) && max >= 0.01 ? {min: 0.01, max}
      : {error: 'Save an AFG maximum of at least 0.01 Vpp for this trap in Preferences.'};
  }
  if (id.endsWith('-frequency')) {
    if (!Number.isFinite(frequency) || frequency < 0) {
      return {error: 'Enter or read the initial RF frequency for this trap above.'};
    }
    // Remove binary rounding noise at the inclusive 100 kHz boundaries.
    return {min: Math.max(0, Number((frequency - 0.1).toPrecision(15))),
            max: Number((frequency + 0.1).toPrecision(15))};
  }
  if (id === 'flat-phase') return {min: -359, max: 359};
  const max = {'100V': 50, '140V': 70, '200V': 100, '350V': 175}[preferences.dacVersion];
  return max ? {min: -max, max} : {error: 'Select the 16-ch DAC version in Preferences.'};
}

function commitScanInput(input) {
  const value = parseTrapVoltageText(input.value);
  if (!Number.isFinite(value)) input.value = '';
  else if (input.min !== '' && value < Number(input.min)) input.value = input.min;
  else if (input.max !== '' && value > Number(input.max)) input.value = input.max;
  else input.value = input.value.trim();
}

export function bindScanInput(input, onCommit) {
  const commit = () => {
    commitScanInput(input);
    onCommit?.();
  };
  input.addEventListener('blur', commit);
  input.addEventListener('change', commit);
  bindTrapKeys(input, commit, (text, caret, direction) => {
    const next = stepTrapVoltageText(text, caret, direction);
    const value = Number(next.value);
    if ((input.min !== '' && value < Number(input.min)) ||
        (input.max !== '' && value > Number(input.max))) {
      if (text !== '') return {value: text, caret};
      const boundary = value < Number(input.min) ? input.min : input.max;
      return {value: boundary, caret: boundary.length};
    }
    return next;
  });
}

const scanMetrics = {
  Rate: 'events/s', 'ToF center': 'ns', FWHM: 'ns', Skewness: '%', Temperature: '°C',
};

export function scanTofShift(rows, reference = rows[0]) {
  const y = [], errors = [];
  for (const row of rows) {
    const valid = Number.isFinite(reference.center_us) && Number.isFinite(row.center_us);
    y.push(valid ? (row.center_us - reference.center_us) * 1000 : null);
    // The first point is subtracted from itself. Later fits use separate intervals.
    const a = reference.center_us_uncertainty, b = row.center_us_uncertainty;
    if (valid && row === reference) errors.push(0);
    else errors.push(valid && Number.isFinite(a) && Number.isFinite(b) ? Math.hypot(a, b) * 1000 : null);
  }
  return {y, errors};
}

const scanCaptions = new Map();
for (const [phase, state] of trapDacPhases) {
  for (const row of trapDacRows) {
    if (!row.fields[phase]) continue;
    const prefix = row.trap === 'flat' ? '' : row.trapName + ' ';
    scanCaptions.set(row.fields[phase], prefix + row.electrode + ' ' + state);
  }
}
for (const [trap, name] of Object.entries(trapNames)) {
  for (const field of scanParameters('rf', trap)) scanCaptions.set(field.id, name + ' ' + field.label);
}

export function scanPlotLayout(left, right, parameterId, unit, lower, upper, position, firstCenterUs) {
  const centerTitle = Number.isFinite(firstCenterUs)
    ? 'ToF center - ' + (firstCenterUs * 1000).toFixed(2) + ' [ns]'
    : 'ToF center shift [ns]';
  const running = Number.isFinite(position);
  const hasRange = Number.isFinite(lower) && Number.isFinite(upper) && lower < upper;
  const axis = (metric, color) => ({
    title: {text: metric === 'ToF center' ? centerTitle : metric + ' [' + scanMetrics[metric] + ']'},
    color, visible: true, showticklabels: false, zeroline: false, showgrid: false,
  });
  return {
    margin: {l: 48, r: 48, t: 16, b: 52}, showlegend: false,
    xaxis: {title: {text: scanCaptions.get(parameterId) + ' [' + unit + ']'}, visible: true, nticks: 5,
      showticklabels: hasRange, range: hasRange ? [lower, upper] : [0, 1]},
    yaxis: axis(left, '#14745f'),
    ...(right === 'None' ? {} : {yaxis2: {...axis(right, '#a95012'), overlaying: 'y', side: 'right'}}),
    plot_bgcolor: '#f8fafc',
    shapes: running ? [{
      type: 'line', xref: 'x', x0: position, x1: position, yref: 'paper', y0: 0, y1: 1,
      line: {color: '#245b9c', width: 3, dash: 'dash'},
    }] : [],
    annotations: running ? [] : [{xref: 'paper', yref: 'paper', x: 0.5, y: 0.5,
      text: 'No scan data yet', showarrow: false, font: {color: '#64748b'}}],
  };
}

function bindScanMenu(plot, menu) {
  const launch = menu.querySelector('#detachScan');
  let viewer;
  function open(x, y) {
    menu.showPopover();
    const scale = elementScale(plot);
    menu.style.left = Math.max(0, Math.min(x / scale, innerWidth / scale - menu.offsetWidth - 4)) + 'px';
    menu.style.top = Math.max(0, Math.min(y / scale, innerHeight / scale - menu.offsetHeight - 4)) + 'px';
    launch.focus({preventScroll:true});
  }
  plot.addEventListener('contextmenu', event => {
    event.preventDefault();
    open(event.clientX, event.clientY);
  });
  plot.addEventListener('keydown', event => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    event.preventDefault();
    const box = plot.getBoundingClientRect();
    open(box.left + box.width / 2, box.top + box.height / 2);
  });
  launch.addEventListener('click', () => {
    menu.hidePopover();
    if (!viewer || viewer.closed) viewer = window.open('/scan-viewer.html', 'mrtof-scan-viewer', 'popup,width=960,height=640');
    if (viewer) viewer.focus();
    else window.alert('Allow pop-ups for this site to open the scan viewer.');
  });
}

export function initializeScanPlot(settings, parameter, endpoints) {
  const plot = settings.querySelector('#scanPlot');
  const detached = !parameter;
  if (!detached) bindScanMenu(plot, settings.querySelector('#scanMenu'));
  const left = settings.querySelector('#scanLeft');
  const right = settings.querySelector('#scanRight');
  for (const select of [left, right]) {
    select.replaceChildren(...Object.keys(scanMetrics).map(name => new Option(name, name)));
    if (detached && select === right) select.append(new Option('None', 'None'));
    select.value = select === left ? 'Rate' : 'FWHM';
    select.addEventListener('change', updateAxes);
  }

  const columns = {Rate:'rate_Hz','ToF center':'center_us',FWHM:'FWHM_ns',Skewness:'skewness_percent',Temperature:'temperature_C'};
  let active;
  function draw() {
    if (!plot.clientWidth || (detached && !active)) return;
    const unit = active?.unit ?? parameter.selectedOptions[0].dataset.unit;
    const [lower, upper] = active ? [active.lower, active.upper]
      : Array.from(endpoints, input => parseTrapVoltageText(input.value));
    const layout = scanPlotLayout(left.value, right.value, active?.parameter ?? parameter.value,
      unit, lower, upper, active?.running ? active.value : null, active?.rows?.[0]?.center_us);
    plot.setAttribute('aria-label', layout.xaxis.title.text + ', left ' + layout.yaxis.title.text +
      (layout.yaxis2 ? ', right ' + layout.yaxis2.title.text : '') + (active?.running ? '. Current value ' + active.value :
        active?.rows?.length ? '. Completed points ' + active.rows.length : '. No scan data yet.'));
    const axes = layout.yaxis2 ? [layout.yaxis, layout.yaxis2] : [layout.yaxis];
    const rows = active?.rows ?? [];
    if (rows.length) {
      layout.annotations = [];
      for (const axis of axes) axis.showticklabels = axis.automargin = true;
    }
    const overlays = detached && active.scans?.length > 1;
    const series = (detached && active.scans) || [{rows}];
    const traces = series.flatMap(({rows, style, hidden}, index) => axes.map(({color},i) => {
      const select = i ? right : left;
      const key = columns[select.value];
      const {y, errors} = key === 'center_us' ? scanTofShift(rows, series[0].rows[0]) : {
        y: rows.map(row=>row[key]??null), errors: rows.map(row=>row[key+'_uncertainty']??null),
      };
      return {type:'scatter',visible:!hidden,mode:'lines+markers',name:overlays ? '#' + (index + 1) + ' ' + select.value : select.value,yaxis:i?'y2':'y',
        marker:{color, symbol:style?.symbol ?? 'circle'},
        line:{color, dash:style?.dash ?? 'solid'},
        x:rows.map(row=>row.value),y,
        error_y:{type:'data',array:errors,visible:true,color}};
    }));
    layout.width = plot.clientWidth;
    layout.height = plot.clientHeight;
    if (layout.height < 320) {
      for (const axis of axes) {
        if (axis.title.text.length > 22) axis.title.font = {size: 11};
      }
    }
    if (detached) {
      layout.margin.t = 38;
      layout.uirevision = active.id;
      layout.yaxis.uirevision = active.id + left.value;
      if (layout.yaxis2) layout.yaxis2.uirevision = active.id + right.value;
      layout.hovermode = 'x unified';
      if (lower === upper && !active.running) {
        delete layout.xaxis.range;
        layout.xaxis.showticklabels = true;
        layout.xaxis.autorange = true;
      }
    }
    window.Plotly.react(plot, traces, layout, {staticPlot: !detached, displaylogo:false});
  }

  function updateAxes() {
    for (const option of left.options) option.disabled = option.value === right.value;
    for (const option of right.options) option.disabled = option.value === left.value;
    draw();
  }
  updateAxes();
  new ResizeObserver(draw).observe(plot);
  return {draw, reset() { if (!active?.running) active = null; }, setProgress(state) {
    active = state.running || state.rows?.length ? state : null;
    draw();
  }};
}

export function scanFolderDefault(path, platform) {
  const folder = platform === 'win32' ? path : path.replace(/^[a-z]:/i, '').replaceAll('\\', '/');
  return folder.replace(/([\\/])runs\1$/, '$1scans$1');
}

export function scanFilenameDefault(label, timeZone, now = new Date()) {
  const time = now.toLocaleTimeString('en-GB', {
    timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).replaceAll(':', '');
  return time + '_' + label.replace(/[^a-z0-9]+/gi, '_') + '.txt';
}

export function initializeTrapScans(panel) {
  const button = panel.querySelector('#trapParameterScans');
  const settings = panel.querySelector('#trapScanSettings');
  const state = settings.querySelector('#scanState');
  const trap = settings.querySelector('#scanTrap');
  const parameter = settings.querySelector('#scanParameter');
  const range = settings.querySelectorAll('#scanLower, #scanUpper, #scanStep');
  const folder = settings.querySelector('#scanFolder');
  const filename = settings.querySelector('#scanFilename');
  let timeZone;
  function refreshFilename() {
    if (filename.value && filename.value !== filename.defaultValue) return;
    filename.value = filename.defaultValue = scanFilenameDefault(parameter.selectedOptions[0].text, timeZone);
  }
  state.replaceChildren(...trapDacPhases.map(([id, label]) => new Option(label, id)));

  const endpoints = settings.querySelectorAll('#scanLower, #scanUpper');
  const {draw: drawPlot, reset, setProgress} = initializeScanPlot(settings, parameter, endpoints);
  const note = settings.querySelector('#scanBounds');
  let preferences = {};
  let initialFrequency;

  for (const input of endpoints) {
    bindScanInput(input, drawPlot);
    input.addEventListener('input', () => { reset(); drawPlot(); });
  }
  const stepInput = settings.querySelector('#scanStep');
  bindScanInput(stepInput);
  bindScanInput(settings.querySelector('#scanTime'));
  bindScanInput(settings.querySelector('#scanSettling'));

  function updateBounds() {
    const id = parameter.value;
    if (id.endsWith('-frequency') && !Number.isFinite(initialFrequency)) {
      initialFrequency = afgDecimalValue(document.getElementById(id).value);
    }
    const {min, max, error} = scanBounds(id, preferences, initialFrequency);
    const unit = parameter.selectedOptions[0].dataset.unit;
    stepInput.min = String(minimumScanStep(unit));
    note.textContent = error || 'Allowed range: ' + min + ' to ' + max + ' ' + unit +
      ' · Minimum step: ' + stepInput.min + ' ' + unit + (unit === 'MHz' ? ' (1 Hz)' : '');
    for (const input of endpoints) {
      input.disabled = Boolean(error);
      input.min = error ? '' : String(min);
      input.max = error ? '' : String(max);
      if (error) input.value = '';
      else commitScanInput(input);
    }
    drawPlot();
  }

  function updateRange() {
    reset();
    const unit = parameter.selectedOptions[0].dataset.unit;
    for (const input of range) {
      input.previousElementSibling.textContent = '(' + unit + ')';
      input.value = '';
    }
    refreshFilename();
    initialFrequency = undefined;
    updateBounds();
  }

  function updateParameters() {
    const type = settings.querySelector('input:checked').value;
    state.parentElement.hidden = type !== 'dc';
    trap.parentElement.hidden = type !== 'rf';
    const selection = type === 'dc' ? state.value : trap.value;
    parameter.replaceChildren(...scanParameters(type, selection).map(({id, label, unit}) => {
      const option = new Option(label, id);
      option.dataset.unit = unit;
      return option;
    }));
    updateRange();
  }

  function expand(open) {
    settings.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
  }
  button.addEventListener('click', () => {
    expand(settings.hidden);
    if (!settings.hidden) {
      refreshFilename();
      settings.scrollIntoView({block: 'start'});
    }
  });
  settings.querySelector('.scan-type').addEventListener('change', updateParameters);
  state.addEventListener('change', updateParameters);
  trap.addEventListener('change', updateParameters);
  parameter.addEventListener('change', updateRange);
  updateParameters();
  return {
    setProgress,
    restore(config) {
      const dc = config.type === 'dc';
      settings.querySelector(dc ? 'input[value="dc"]' : 'input[value="rf"]').checked = true;
      (dc ? state : trap).value = config.selection;
      updateParameters();
      parameter.value = config.parameter;
      updateRange();
      initialFrequency = config.initialFrequency;
      settings.querySelector('#scanLower').value = config.lower;
      settings.querySelector('#scanUpper').value = config.upper;
      settings.querySelector('#scanStep').value = config.step;
      settings.querySelector('#scanTime').value = config.seconds;
      settings.querySelector('#scanSettling').value = config.settling;
      folder.defaultValue = config.defaultFolder ? config.folder : '';
      folder.value = config.folder;
      filename.defaultValue = config.defaultFilename ? config.filename : '';
      filename.value = config.filename;
      updateBounds();
    },
    setRunning(running) {
      button.disabled = running;
      if (running) {
        expand(true);
        settings.scrollIntoView({block:'start'});
      }
    },
    setTimeZone(zone) {
      timeZone = zone;
      refreshFilename();
    },
    setFolder(path, platform) {
      if (!folder.value || folder.value === folder.defaultValue) {
        folder.value = folder.defaultValue = scanFolderDefault(path, platform);
      }
    },
    configuration(simulation) {
      refreshFilename();
      const type = settings.querySelector('input:checked').value;
      const [lower, upper, step, seconds, settling] = Array.from(settings.querySelectorAll('.scan-range input'),
        input => parseTrapVoltageText(input.value));
      return {type, selection: type === 'dc' ? state.value : trap.value,
        parameter: parameter.value, initialFrequency, lower, upper, step, seconds, settling,
        simulatedOriginal:simulation?parseTrapVoltageText(document.getElementById(parameter.value).value):undefined,
        folder:folder.value, defaultFolder:folder.value===folder.defaultValue, filename:filename.value,
        defaultFilename:filename.value===filename.defaultValue};
    },
    setPreferences(values) {
      const keys = ['IP', 'Channel', 'Model'].map(key => trap.value + 'Afg' + key);
      const changed = keys.some(key => preferences[key] !== values[key]);
      preferences = values;
      if (changed && parameter.value.endsWith('-frequency')) updateRange();
      else updateBounds();
    },
    frequencyReady() {
      if (parameter.value.endsWith('-frequency') && !Number.isFinite(initialFrequency)) updateBounds();
    },
  };
}

if (typeof document !== 'undefined') {
  const panel = document.querySelector('[data-page="trap-voltages"]');
  if (panel) {
    initializeVoltagePresets(panel);
    initializeTrapDacConnections(panel);
    initializeTrapDacReadback(panel);
  }
}
