import {mcsDelayStepNs,mcsFirstChannel,relativePositionLimits} from './acquisition-numbers.js';

export const memoHeaderLimits = { lines: 6, charactersPerLine: 60 };

export function memoHeader(memo) {
  const { lines: limit, charactersPerLine } = memoHeaderLimits;
  const linePattern = new RegExp('.{1,' + charactersPerLine + '}', 'g');
  const text = memo.trim().replace(/\r\n?/g, '\n');
  const lines = text ? text.split('\n').flatMap(line => line.match(linePattern) ?? ['']) : [];
  let warning = '';
  if (/[^ -~\r\n]/.test(memo)) {
    warning = 'Use printable ASCII in Memo. Remove tabs, emoji, or accented characters.';
  } else if (lines.length > limit) {
    warning = 'Memo uses ' + lines.length + ' header lines after wrapping. Shorten it to ' + limit + ' lines.';
  }
  return { lines, warning };
}

export function mcsHeaderCommands(path, header, memo) {
  const {tag0Eject,tag1Eject,cycleUs,reference,analyte}=header??{};
  if (typeof memo !== 'string' || ![tag0Eject,tag1Eject,cycleUs,
    reference?.flightTime,reference?.mass,reference?.relativeTof,reference?.b,
    analyte?.flightTime,analyte?.mass,analyte?.relativeTof,analyte?.b].every(Number.isFinite) || cycleUs <= 0) {
    throw Error('Complete the timing and mass values for the .lst header.');
  }
  const {lines, warning} = memoHeader(memo);
  if (warning) throw Error(warning);
  const comments = [
    path,
    'TP:' + [tag0Eject,tag1Eject,Math.min(tag0Eject,tag1Eject)].map(value=>value.toFixed(3)).join(','),
    `R:${reference.flightTime.toFixed(3)},${reference.mass.toFixed(6)},T:${analyte.flightTime.toFixed(3)},${analyte.mass.toFixed(6)}, P:${cycleUs}`,
    'arbraxbxsr: ' + [reference.relativeTof,reference.b,analyte.relativeTof,analyte.b,0].map(value=>value.toFixed(5)).join(', '),
    'Molecule: ',
    'noMF',
    ...lines,
  ];
  if (comments.some(line => /[^ -~]/.test(line))) throw Error('Use printable ASCII in the run comments.');
  const longLine=comments.findIndex(line=>line.length>memoHeaderLimits.charactersPerLine);
  if(longLine>=0)throw Error(`cmline${longLine+1} exceeds the ${memoHeaderLimits.charactersPerLine}-character MCS header limit.`);
  // MPANT supplies cmline0. Fill unused Memo slots to clear the previous run's comments.
  return Array.from({length: 6 + memoHeaderLimits.lines}, (_, index) =>
    `cmline${index + 1}=${comments[index] ?? ''}`);
}

// NUBASE2020 fixed-width columns and mass conversion from calcme2/render.js.
const kevPerU = 931494.10372;
const electronMassU = 510.99895069 / kevPerU;

export const defaultTofOffsetUs = 0.62;
export const defaultAnalyteLaps = 100;
export const defaultAcquisitionNuclide = 'Rb85';
export const defaultRelativePosition = 0.5;

export function tagIonRoles(tag0Role) {
  return tag0Role === 'reference' ? ['reference', 'analyte'] : ['analyte', 'reference'];
}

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

export function parseIonLabel(value) {
  const name = value.trim();
  const suffix = name.match(/\++$/)?.[0] ?? '';
  if (suffix.length > 3) throw Error('Use +, ++ or +++ for the charge state.');
  return {formula: name.slice(0, name.length - suffix.length).trim(), charge: suffix.length || 1};
}

// Compare molecule labels independently of separators, term order and explicit unit counts.
export function ionLabelKey(formula,charge) {
  const terms = formula.toLowerCase().split(/[:;]/).map(term =>
    term.trim().replace(/^\d+/, count => Number(count) === 1 ? '' : String(Number(count))));
  return JSON.stringify([terms.sort(),charge]);
}

export function formatComposition(formula) {
 // Show the isotope and atom count for each term of the validated formula.
 return formula.split(/[:;]/).map(part=>{
  const [,count,symbol,mass]=part.trim().match(/^(\d*)([A-Za-z]{1,3})(\d+[A-Za-z]?)$/);
  const element=symbol[0].toUpperCase()+symbol.slice(1).toLowerCase();
  const atoms=Number(count||1);
  return '<sup>'+mass+'</sup>'+element+(atoms>1?'<sub>'+atoms+'</sub>':'');
 }).join('');
}

export function lookupIon(entries, formula, charge, chargeSource) {
  if (!Number.isSafeInteger(charge) || charge < 1) {
    if (chargeSource) {
      const received = charge === undefined ? 'Charge is missing.'
        : typeof charge === 'string' ? `Received ${JSON.stringify(charge)} as text.`
        : `Received ${String(charge)}.`;
      throw new Error(`${chargeSource} (${formula}) requires a positive integer charge. ${received}`);
    }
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

export function calibratedNoLapTime({referenceTime, referenceLaps, bValue, noLapTime}) {
  if (Number.isFinite(referenceTime) && Number.isSafeInteger(referenceLaps) && referenceLaps >= 0 &&
      Number.isFinite(bValue) && bValue > 0) {
    return referenceTime - referenceLaps * bValue;
  }
  return noLapTime;
}

// Use the same full-precision flight and opening times as Data Acquisition.
function acquisitionIonTiming(ion,globalIon,noLapTime,laps,bValue,position) {
  const scale = Math.sqrt(ion.massToCharge / globalIon.massToCharge);
  const b = bValue * scale;
  const flightTime = (noLapTime + laps * bValue) * scale;
  const relativeTof = b * position;
  return {b,flightTime,relativeTof,offset:flightTime - relativeTof};
}

// Show, Make ROI and server-side repositioning use the same calibration.
export function predictSpectrumIon(masses,ion,channel,timingReference,acquisitionDefaults={},mcsEjectionTimes) {
  if(!timingReference)throw new Error('Set Global Reference Timings before predicting ToF.');
  const globalIon=lookupIon(masses,timingReference.ion??defaultAcquisitionNuclide,
   timingReference.charge??1,'Global Reference Timings');
  const role=tagIonRoles(acquisitionDefaults.tag0Role)[channel];
  const tagFields=role==='reference'?'reference':'unknown';
  const tagIon=lookupIon(masses,acquisitionDefaults[tagFields+'Nuclide']??defaultAcquisitionNuclide,
   acquisitionDefaults[tagFields+'Charge']??1,`Acquisition ${tagFields} ion for tag ${channel}`);
  const setupLaps=acquisitionDefaults.laps??defaultAnalyteLaps;
  const noLapTime=calibratedNoLapTime(timingReference);
  const {bValue}=timingReference;
  let ejectionTime=mcsEjectionTimes?.[channel];
  const fallback=!Number.isFinite(ejectionTime)||ejectionTime<=0;
  if(fallback){
   const position=acquisitionDefaults[tagFields+'Position']??defaultRelativePosition;
   if(!Number.isFinite(position)||position<relativePositionLimits.min||position>relativePositionLimits.max)
    throw Error('Check the '+role+' Relative Position in Data Acquisition.');
   ejectionTime=acquisitionIonTiming(tagIon,globalIon,noLapTime,setupLaps,bValue,position).offset;
  }
  const prediction=predictIonTof({
   setupLaps,bValue,noLapTime,ejectionTime,
   massToCharge:ion.massToCharge,globalMassToCharge:globalIon.massToCharge,
   tagMassToCharge:tagIon.massToCharge,t0:acquisitionDefaults.t0??defaultTofOffsetUs,
  });
  return {...prediction,acquisitionRole:fallback?role:null};
}

// Use the ion assigned to the plotted TAG as Analyzer calcme2's reference.
// Times are in µs.
export function predictIonTof({massToCharge, tagMassToCharge, globalMassToCharge,
  noLapTime, setupLaps, ejectionTime, bValue, t0}) {
  if (!Number.isSafeInteger(setupLaps) || setupLaps < 0) {
    throw new Error('Enter a nonnegative whole number of Analyte laps.');
  }
  if (![massToCharge, tagMassToCharge, globalMassToCharge, noLapTime, bValue, t0].every(Number.isFinite) ||
      Math.min(massToCharge, tagMassToCharge, globalMassToCharge, bValue) <= 0) {
    throw new Error('Complete Global Reference Timings before predicting ToF.');
  }
  if (!Number.isFinite(ejectionTime) || ejectionTime <= 0) {
    throw new Error('No valid ejection time. Check Timing Controls and Data Acquisition.');
  }
  const tagScale = Math.sqrt(tagMassToCharge / globalMassToCharge);
  const tagB = bValue * tagScale;
  const tagTof = noLapTime * tagScale + setupLaps * tagB;
  const scale = Math.sqrt(massToCharge / tagMassToCharge);
  const lapTime = tagB * scale;
  const zeroLapAtEjection = (tagTof - setupLaps * tagB) * scale - t0;
  let laps = Math.max(0, Math.ceil((ejectionTime - zeroLapAtEjection) / lapTime));
  let tof = (tagTof - t0) * scale + t0 + (laps - setupLaps) * lapTime;
  // Allow at least 10% of the predicted ion's lap time after the FPGA opens.
  if (tof < ejectionTime + 0.1 * lapTime) {
    laps++;
    tof += lapTime;
  }
  if (!Number.isSafeInteger(laps) || !Number.isFinite(tof) || tof <= 0) {
    throw new Error('The calibration did not yield a valid predicted ToF.');
  }
  return {laps, tof};
}

// Timing Controls express pulse starts relative to flat-trap ejection.
export function acquisitionTimingOverrides(input, settings, tags) {
  const [tag0,tag1]=tags;
  const overrides={FT1eje2MTeje:tag0.delay,FT2eje2MTeje:tag1.delay};
  const fallback=[];
  if(!Number.isFinite(settings.pdtTime))fallback.push('PDT');
  if(!Number.isFinite(settings.injectionCloseTime))fallback.push('Inj. Open');
  for(const [index,{role}] of tags.entries()){
   const ion=role==='reference'?settings.referenceIon:settings.unknownIon;
   const scale=Math.sqrt(ion.massToCharge/settings.globalIon.massToCharge);
   const [pdt,injection,width]=index===0
    ? ['FT1eje2DT','FT1eje2MTinj','MTinjW']
    : ['FT2eje2DT2','FT2eje2MTinj','MTinjW2'];
   if(Number.isFinite(settings.pdtTime))overrides[pdt]=settings.pdtTime*scale;
   if(Number.isFinite(settings.injectionCloseTime)){
    if(!Number.isFinite(input[width]))throw Error('Enter an injection pulse width for TAG'+index+'.');
    overrides[injection]=settings.injectionCloseTime*scale-input[width];
   }
  }
  return {overrides, fallback};
}

// Times are in µs.
export function calculateAcquisition({
  laps, noLapTime, referenceTime, referenceLaps, unknownPosition, referencePosition, bValue, t0, blind,
  globalIon, unknownIon, referenceIon, unknownCharge, referenceCharge, binWidth, histogramWidth,
}) {
  const zeroLapTime = calibratedNoLapTime({referenceTime, referenceLaps, bValue, noLapTime});
  if (![laps, zeroLapTime, bValue, t0, blind, binWidth, histogramWidth].every(Number.isFinite)) {
    throw new Error('Complete all numeric setup fields.');
  }
  const { min, max } = relativePositionLimits;
  if (![unknownPosition, referencePosition].every(value => Number.isFinite(value) && value >= min && value <= max)) {
    throw new Error(`Relative Position must be between ${min} and ${max} for Analyte and Reference.`);
  }
  if (!Number.isSafeInteger(laps) || laps < 0 ||
    bValue <= 0 || blind < 0 || binWidth <= 0 ||
    !Number.isSafeInteger(histogramWidth) || histogramWidth < 1) {
    throw new Error('Use nonnegative whole lap counts, positive b and histogram settings, and a nonnegative window edge margin.');
  }

  const ratio = Math.sqrt(unknownIon.massToCharge / referenceIon.massToCharge);
  const {b:referenceB,flightTime:referenceFlightTime,relativeTof:referenceRelativeTof,offset:referenceOffset} =
    acquisitionIonTiming(referenceIon,globalIon,zeroLapTime,laps,bValue,referencePosition);
  const {b:unknownB,flightTime:unknownTime,relativeTof:unknownRelativeTof,offset:unknownOffset} =
    acquisitionIonTiming(unknownIon,globalIon,zeroLapTime,laps,bValue,unknownPosition);
  const referenceAtLaps = referenceFlightTime - t0;
  const factor = referenceAtLaps / Math.sqrt(referenceIon.massToCharge);
  if (factor <= 0) {
    throw new Error('Use a positive reference flight time after subtracting t₀.');
  }
  const edgeMarginLimit = Math.min(unknownB, referenceB) / 2;
  const edgeMarginAdjusted = blind >= edgeMarginLimit;
  const effectiveEdgeMargin = edgeMarginAdjusted ? Math.max(0, edgeMarginLimit - 0.5) : blind;

  const refLow = referenceOffset + effectiveEdgeMargin;
  const refHigh = referenceOffset + referenceB - effectiveEdgeMargin;
  const unknownLow = unknownOffset + effectiveEdgeMargin;
  const unknownHigh = unknownOffset + unknownB - effectiveEdgeMargin;
  const window = Math.max(refHigh, unknownHigh) - Math.min(referenceOffset, unknownOffset);
  const binUs = binWidth / 1000;
  const lowerOffset = Math.min(referenceOffset, unknownOffset);
  const firstBinUs = mcsFirstChannel(lowerOffset) * mcsDelayStepNs / 1000;
  const lastBinUs = firstBinUs + (histogramWidth - 1) * binUs;
  const massToChargeAt = tof => firstBinUs >= 0 && tof >= t0 ? ((tof - t0) / factor) ** 2 : null;

  return {
    ratio, unknownB, referenceB, unknownRelativeTof, referenceRelativeTof, referenceAtLaps, referenceFlightTime, unknownTime, factor,
    referenceOffset, unknownOffset, refLow, refHigh, unknownLow, unknownHigh,
    refMassLow: referenceCharge * (refLow / factor) ** 2,
    refMassHigh: referenceCharge * (refHigh / factor) ** 2,
    unknownMassLow: unknownCharge * (unknownLow / factor) ** 2,
    unknownMassHigh: unknownCharge * (unknownHigh / factor) ** 2,
    centerMass: unknownCharge * (((unknownHigh + unknownLow) / 2) / factor) ** 2,
    lowerOffset, window, windowBins: Math.ceil(window / binUs), histogramSpan: histogramWidth * binUs,
    lowestMassToCharge: massToChargeAt(firstBinUs), highestMassToCharge: massToChargeAt(lastBinUs),
    edgeMarginLimit, edgeMarginAdjusted, effectiveEdgeMargin,
  };
}
