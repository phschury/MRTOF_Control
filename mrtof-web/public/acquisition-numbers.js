const decimalPattern = /^([+-]?)(\d*)(?:\.(\d*))?([eE][+-]?\d+)?$/;

export function acquisitionNumber(value) {
  const match = decimalPattern.exec(value.trim());
  if (!match || (!match[2] && !match[3])) return NaN;
  return Number(value);
}

export function acquisitionNickname(nuclide, laps) {
  const analyte = nuclide.trim().replace(/[:;]/g, '-');
  return analyte && Number.isSafeInteger(laps) && laps >= 0 ? `${analyte}@${laps}` : '';
}

export function nextRunFromMcsFilename(filename) {
  const match = /_(\d+)(?:\.(?:mpa|lst))?$/i.exec(filename);
  if (!match) return undefined;
  const run = Number(match[1]);
  return run <= 999 ? run + 1 : undefined;
}

export const relativePositionLimits = { min: 0.2, max: 0.8 };
export const mcsBinWidths = Array.from({ length: 11 }, (_, exponent) => 2 ** exponent / 10);
export const mcsDelayStepNs = 6.4;
export function mcsFirstChannel(offsetUs) {
  return Math.floor(offsetUs * 1000 / mcsDelayStepNs);
}
const chargeRule = { integer: true, min: 1, max: 3 };

export const acquisitionNumberRules = {
  unknownCharge: chargeRule,
  referenceCharge: chargeRule,
  laps: { integer: true, min: 0 },
  unknownPosition: relativePositionLimits,
  referencePosition: relativePositionLimits,
  sweeps: { integer: true, min: 1 },
  histogramWidth: { integer: true, min: 1, max: 1000000 },
  binWidth: { allowed: mcsBinWidths },
  run: { integer: true, min: 0 },
  t0: {},
  blind: { min: 0 },
};

export const timingReferenceNumberRules = {
  charge: chargeRule,
  injectionCloseTime: {},
  pdtTime: {},
  noLapTime: {},
  bValue: {},
  referenceLaps: { integer: true, min: 0 },
  referenceTime: {},
};

export function validAcquisitionNumber(value, {integer, min = -Infinity, max = Infinity, allowed}) {
  return Number.isFinite(value) && (!integer || Number.isSafeInteger(value)) &&
    value >= min && value <= max && (!allowed || allowed.includes(value));
}

export function stepAcquisitionNumber(text, caret, direction) {
  if (!text) {
    const value = String(direction);
    return {value,caret:value.length};
  }
  const match = decimalPattern.exec(text);
  if (!match || (!match[2] && !match[3]) || text.length > 128) return null;
  const [, sign, whole, fraction = '', exponent = ''] = match;
  const hasPoint = match[3] !== undefined;
  const point = sign.length + whole.length;
  const end = point + (hasPoint ? 1 + fraction.length : 0);
  const index = Math.min(caret, end);
  let power;
  if (index <= sign.length) power = whole.length ? whole.length - 1 : -1;
  else if (index < point) power = point - index - 1;
  else if (index === end) power = -fraction.length;
  else power = Math.min(-1, point - index);

  const precision = Math.max(fraction.length, -power);
  const base = BigInt((whole || '0') + fraction.padEnd(precision, '0'));
  const next = (sign === '-' ? -base : base) + BigInt(direction) * 10n ** BigInt(power + precision);
  const newSign = next < 0n ? '-' : sign === '+' ? '+' : '';
  const digits = (next < 0n ? -next : next).toString().padStart(Math.max(whole.length, 1) + precision, '0');
  const integerLength = digits.length - precision;
  const value = newSign + digits.slice(0, integerLength) +
    (hasPoint || precision ? '.' + digits.slice(integerLength) : '') + exponent;
  if (!Number.isFinite(acquisitionNumber(value))) return null;
  const shift = integerLength + newSign.length - point;
  return {value,caret:caret === text.length ? value.length : caret === 0 ? 0 : Math.max(0, caret + shift)};
}
