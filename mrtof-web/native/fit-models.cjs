// Peak shapes ported from objFit.m: gaussfuncM, EGH, and twoTailGauss.
(function (root) {
  const models = {
    gaussianConstant: { name: 'Gaussian + constant', order: ['baseline', 'sigma', 'amplitude', 'center'] },
    exponentialGaussianHybrid: { name: 'Exponential–Gaussian hybrid (EGH)', order: ['decay', 'sigma', 'amplitude', 'center'] },
    dualExpGaussian: { name: 'Dual exponential Gaussian (DEG)', order: ['rightSwitching', 'leftSwitching', 'sigma', 'amplitude', 'center'] },
  };
  function evaluate(model, x, p) {
    const d = x - p.center;
    const sig2 = p.sigma * p.sigma;
    if (model === 'gaussianConstant') return p.baseline + p.amplitude * Math.exp(-0.5 * d * d / sig2);
    if (model === 'exponentialGaussianHybrid') {
      const denominator = 2 * sig2 - p.decay * d;
      return denominator > 0 ? p.amplitude * Math.exp(-d * d / denominator) : 0;
    }
    if (model === 'dualExpGaussian') {
      if (d > p.rightSwitching) return p.amplitude * Math.exp(0.5 * p.rightSwitching * (p.rightSwitching - 2 * d) / sig2);
      if (d < -p.leftSwitching) return p.amplitude * Math.exp(0.5 * p.leftSwitching * (p.leftSwitching + 2 * d) / sig2);
      return p.amplitude * Math.exp(-0.5 * d * d / sig2);
    }
    throw new Error('Unknown fit model.');
  }
  function fullWidthHalfMaximum(model, p) {
    return widthAtFraction(model, p, 0.5);
  }
  function widthAtFraction(model, p, fraction) {
    if (!(fraction > 0 && fraction < 1)) throw Error('Invalid peak fraction.');
    if (!Object.hasOwn(models, model)) throw new Error('Unknown fit model.');
    if (model === 'gaussianConstant') return 2 * Math.sqrt(-2 * Math.log(fraction)) * p.sigma;
    // Trace the peak alone, in units of sigma, to avoid absolute-TOF
    // cancellation and amplitude underflow. Both hybrid peaks peak at center.
    const normalized = { center: 0, amplitude: 1, sigma: 1,
      decay: p.decay / p.sigma, leftSwitching: p.leftSwitching / p.sigma,
      rightSwitching: p.rightSwitching / p.sigma };
    function crossing(direction) {
      let inside = 0, outside = 1;
      while (evaluate(model, direction * outside, normalized) > fraction) {
        outside *= 2;
        if (!Number.isFinite(outside)) throw new Error('Could not bracket the peak crossing.');
      }
      // Bracket independently on each side; crossings may be outside the ROI.
      for (let i = 0; i < 160; i++) {
        const midpoint = inside + (outside - inside) / 2;
        if (midpoint === inside || midpoint === outside) break;
        if (evaluate(model, direction * midpoint, normalized) > fraction) inside = midpoint;
        else outside = midpoint;
      }
      return inside + (outside - inside) / 2;
    }
    return (crossing(-1) + crossing(1)) * p.sigma;
  }
  // Integral of the fitted DEG over the entire peak. Coordinates are
  // normalized by sigma, so the common factor amplitude*sigma cancels.
  function degNonGaussianFraction(p) {
    const left = p.leftSwitching / p.sigma, right = p.rightSwitching / p.sigma;
    if (![left,right].every(v => Number.isFinite(v) && v > 0)) return null;
    const halfGaussian = Math.sqrt(Math.PI / 2);
    function halfArea(t) {
      if (t >= 12) return halfGaussian;
      // Composite Simpson quadrature of the Gaussian core, then exact
      // integral of the exponential tail beyond the switching point.
      const n = 1024, h = t / n;
      let sum = 1 + Math.exp(-t*t/2);
      for (let i=1;i<n;i++) sum += (i%2 ? 4 : 2)*Math.exp(-((i*h)**2)/2);
      return sum*h/3 + Math.exp(-t*t/2)/t;
    }
    const area = halfArea(left) + halfArea(right);
    // Excess counts beyond those of a complete Gaussian with the same
    // center, height and sigma (not all counts in the exponential regions).
    if (!Number.isFinite(area) || area <= 0) return null;
    return Math.max(0, Math.min(1, 1 - 2*halfGaussian/area));
  }
  const api = { models, evaluate, widthAtFraction, fullWidthHalfMaximum, degNonGaussianFraction };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FitModels = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
