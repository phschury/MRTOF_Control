// NUBASE2020 fixed-width columns and mass conversion from calcme2/render.js.
const kevPerU = 931494.10372;
const electronMassU = 510.99895069 / kevPerU;

export function parseNubase(text) {
  const entries = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('#') || line.length < 42) continue;
    const massNumber = Number(line.slice(0, 3));
    const element = line.slice(11, 16).trim().replace(/^\d+/, '');
    const state = line[16].trim();
    const massExcess = line.slice(18, 31);
    const excess = parseFloat(massExcess);
    if (!massNumber || !element || !Number.isFinite(excess)) continue;
    const key = (element + massNumber + state).toLowerCase();
    if (!entries.has(key)) {
      entries.set(key, {
        mass: massNumber + excess / kevPerU,
        estimated: massExcess.includes('#'),
      });
    }
  }
  return entries;
}

export function lookupIon(entries, formula, charge) {
  if (!Number.isSafeInteger(charge) || charge < 1) {
    throw new Error('Charge must be a positive integer.');
  }
  let neutral = 0;
  let estimated = false;
  for (const part of formula.split(/[:;]/)) {
    const match = part.trim().match(/^(\d*)([A-Za-z]{1,3}\d+[A-Za-z]?)$/);
    const count = match ? Number(match[1] || 1) : 0;
    const entry = match && entries.get(match[2].toLowerCase());
    if (!entry || !Number.isSafeInteger(count) || count < 1) {
      throw new Error('No NUBASE2020 mass for ' + (part.trim() || 'the empty nuclide') + '.');
    }
    neutral += count * entry.mass;
    estimated ||= entry.estimated;
  }
  const ion = neutral - charge * electronMassU;
  if (!Number.isFinite(ion) || ion <= 0) throw new Error('Ion mass must be positive.');
  return { neutral, ion, massToCharge: ion / charge, estimated };
}

// Formula Node from set a+bi mass MCS fpga ame2012 kiss.vi. Times are in µs.
export function calculateAcquisition({
  laps, referenceLaps, referenceTime, referenceA, referenceB, t0, blind,
  shift, unknownIon, referenceIon, unknownCharge, referenceCharge, binWidth, histogramWidth,
}) {
  if (![laps, referenceLaps, referenceTime, referenceA, referenceB, t0, blind,
    shift, binWidth, histogramWidth].every(Number.isFinite)) {
    throw new Error('Complete all numeric setup fields.');
  }
  if ([laps, referenceLaps].some(value => !Number.isSafeInteger(value) || value < 0) ||
    referenceB <= 0 || blind < 0 || binWidth <= 0 ||
    !Number.isSafeInteger(histogramWidth) || histogramWidth < 1) {
    throw new Error('Use nonnegative whole lap counts, positive b and histogram settings, and a nonnegative blind time.');
  }

  const ratio = Math.sqrt(unknownIon.massToCharge / referenceIon.massToCharge);
  const unknownB = referenceB * ratio;
  const startResidual = referenceTime - t0 - referenceA - referenceLaps * referenceB;
  const referenceAtLaps = referenceA + referenceB * laps + startResidual;
  const unknownTime = ratio * referenceAtLaps + t0;
  const unknownA = unknownTime - t0 - laps * unknownB - startResidual - shift;
  const factor = referenceAtLaps / Math.sqrt(referenceIon.massToCharge);
  if (factor <= 0 || 2 * blind >= Math.min(unknownB, referenceB)) {
    throw new Error('The reference flight time and both blind-time windows must be positive.');
  }

  const referenceOffset = referenceA + laps * referenceB;
  const unknownOffset = unknownA + laps * unknownB;
  const refLow = referenceOffset + blind;
  const refHigh = referenceOffset + referenceB - blind;
  const unknownLow = unknownOffset + blind;
  const unknownHigh = unknownOffset + unknownB - blind;
  const window = Math.max(refHigh, unknownHigh) - Math.min(referenceOffset, unknownOffset);
  const binUs = binWidth / 1000;
  const lowerOffset = Math.min(referenceOffset, unknownOffset);

  return {
    ratio, unknownA, unknownB, referenceAtLaps, unknownTime, factor,
    referenceOffset, unknownOffset, refLow, refHigh, unknownLow, unknownHigh,
    refMassLow: referenceCharge * (refLow / factor) ** 2,
    refMassHigh: referenceCharge * (refHigh / factor) ** 2,
    unknownMassLow: unknownCharge * (unknownLow / factor) ** 2,
    unknownMassHigh: unknownCharge * (unknownHigh / factor) ** 2,
    centerMass: unknownCharge * (((unknownHigh + unknownLow) / 2) / factor) ** 2,
    lowerOffset, window, windowBins: Math.ceil(window / binUs), histogramSpan: histogramWidth * binUs,
  };
}
