export const afgNames = {analyte:'Analyte', flat:'Flat', reference:'Reference'};

export function afgConfiguration(values = {}) {
  return JSON.stringify(Object.keys(afgNames).map(trap =>
    ['IP','Model','MaxVpp'].map(key => values[trap+'Afg'+key] || '')));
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
  result.frequency = exceeds(data.frequencyHz, mhz * 1e6, 1000);
  result.amplitude = data.amplitudeUnit === 'VPP' &&
    exceeds(data.amplitude, vpp, Math.max(0.010, Math.abs(vpp)*0.01));
  return result;
}
