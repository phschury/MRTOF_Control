export const afgNames = {analyte:'Analyte', flat:'Flat', reference:'Reference'};

export function afgConfiguration(values = {}) {
  return JSON.stringify(Object.keys(afgNames).map(trap =>
    ['IP','Channel','Model','MaxVpp'].map(key => values[trap+'Afg'+key] || '')));
}

function exceeds(actual, expected, tolerance) {
  if (!Number.isFinite(actual) || !Number.isFinite(expected)) return false;
  // Allow for floating-point rounding at the inclusive tolerance boundary.
  const rounding = Number.EPSILON * Math.max(Math.abs(actual), Math.abs(expected)) * 2;
  return Math.abs(actual - expected) > tolerance + rounding;
}

export function afgStatus(data, mhz, vpp) {
  const result = {frequency:false, amplitude:false, error:''};
  if (!data) return result;
  if (data.error) return {...result, error:'offline or unreadable ('+data.error+')'};
  if (!/^SIN(E|USOID(AL)?)?$/i.test(data.waveform)) {
    result.error = 'expected a sine wave, received '+data.waveform;
  }
  if (data.outputActive === false) {
    result.error = [result.error, 'output is off'].filter(Boolean).join(', ');
  }
  result.frequency = exceeds(data.frequencyHz, mhz * 1e6, 1000);
  result.amplitude = data.amplitudeUnit === 'VPP' &&
    exceeds(data.amplitude, vpp, Math.max(0.010, Math.abs(vpp)*0.01));
  return result;
}

const threeDecimalMinimum = new Intl.NumberFormat('en-US', {
  useGrouping:false, minimumFractionDigits:3, maximumFractionDigits:20,
});

export function formatAfgDecimal(value) {
  return Number.isFinite(value) ? threeDecimalMinimum.format(value) : '';
}

// Polls seed blank fields. An explicit read replaces the local baseline.
export function populateAfgInputs(trap, data, fieldById, refresh = false) {
  if (!data || data.error) return;
  function fill(suffix, value) {
    const field = fieldById(trap+'-'+suffix);
    if (!refresh && !field.disabled && (field.value !== '' || field.ownerDocument?.activeElement === field)) return;
    if (Number.isFinite(value)) {
      field.value = suffix === 'phase' ? String(value) : formatAfgDecimal(value);
      field.setCustomValidity?.('');
    }
  }
  if (Number.isFinite(data.frequencyHz)) fill('frequency', data.frequencyHz / 1e6);
  const amplitude = fieldById(trap+'-v-afg');
  if (data.amplitudeUnit === 'VPP' && data.amplitude >= 0 &&
      (amplitude.disabled || data.amplitude <= Number(amplitude.max))) {
    fill('v-afg', data.amplitude);
  }
  if (trap === 'flat' && data.burst) fill('phase', data.phaseDeg);
}

export function afgDecimalValue(text) {
  return /^(?:\d+\.?\d*|\.\d+)$/.test(text) ? Number(text) : NaN;
}
