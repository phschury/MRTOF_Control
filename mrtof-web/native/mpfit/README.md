# MPFIT and MRTOF peak fitting

## Source provenance

`mpfit.c` and `mpfit.h` are unmodified copies of the files at the root of the sibling
`Analyzer` repository, commit `b1461a3d3bff251b134bd169f5cb0fa02a771ebd`
("Add MRTOF analyzer with decay correlation"). The header identifies MPFIT 1.2;
the file revision headers are dated 2010-11-13. Keep this pair together.
MPFIT is the double-precision, MINPACK-derived Levenberg–Marquardt least-squares
optimizer; it does not define a peak shape, histogram, or statistical weighting.

SHA-256:
- mpfit.c: e69646acc33172a87910e729c995cd43293af90e348968c0659a805b772fd133
- mpfit.h: 10a39561b86ddb5fb86399e0664d8740cd165456f505b6001b643bcc8d8f74b5

Original author notices are retained. The C file refers to a DISCLAIMER that was
not present in the Analyzer checkout; locate and retain the upstream notice
before redistributing the vendored source. The Analyzer project's own MIT
LICENSE does not by itself establish the terms of every third-party file.

The initial import contained only the C sources. They are now used by the
MCS Fit ROI feature through the adjacent Node-API bridge, CommonJS engine,
models and diagnostics in `native/`. Build with `npm run build:native` from
`mrtof-web`; see the main application README for the UI and snapshot policy.

## How Analyzer fits a peak

Reference paths below are relative to the Analyzer checkout, not to this folder.

1. `public/js/fitting.js` extracts the selected TAG's histogram bins in the ROI.
   Each point contains `{ x, plotX, y }`: absolute TOF in microseconds, displayed
   TOF in microseconds, and counts in that bin, respectively. Empty bins are kept.
   Initial guesses are based on the minimum bin count (baseline), maximum bin
   count minus baseline (height, floored at one), position of the maximum
   (center), and the first bins at or below half-height on each side (FWHM).
   If either crossing is missing, the fallback FWHM is the larger of one eighth
   of the ROI width and 0.001 µs. Convert this width to Gaussian sigma. For the
   asymmetric models use the maximum count as height; default EGH decay is zero
   and DEG switching distances start at sigma.
2. The UI posts `{model, points, initialFitState}` to `POST /api/fit` in
   `main.js`. The state has `params` keyed by parameter name, each with
   `{value, sigma, fixed}`. Here the field named `sigma` inside a parameter
   object denotes its uncertainty, not the peak-width parameter itself.
3. `main.js` starts `fit-worker.js` in a Node worker thread with a 15-second
   request timeout. The worker invokes `fit-engine.js`, so the synchronous
   optimization does not block the main server event loop.
4. `fit-engine.js` validates the request, scales the time coordinate, builds
   initial values and constraints, and calls the native addon with a residual
   function using `public/js/fit-models.js`.
5. `native/fitaddon.cc` bridges Node-API 8 to C MPFIT. The optimizer calls the
   JavaScript residual callback at trial parameter vectors; the addon returns
   the optimized vector, errors, covariance, status, chi-square, degrees of
   freedom, iterations, and pegged-parameter count.
6. The engine transforms parameters and covariance back to physical units,
   assesses reliability, calculates FWHM and its uncertainty, and returns a
   400-point model overlay in the displayed coordinate along with fit results.

## The three existing single-peak shapes

Let d = x - c, where c is the peak center, A is peak height, s is Gaussian-core
standard deviation, and B is a constant background. All time parameters
(c, s, decay, switching distances) use microseconds in physical coordinates.

| Model ID | Parameter order (also covariance row/column order) |
| --- | --- |
| gaussianConstant | baseline, sigma, amplitude, center |
| exponentialGaussianHybrid | decay, sigma, amplitude, center |
| dualExpGaussian | rightSwitching, leftSwitching, sigma, amplitude, center |

### Gaussian + constant

    f(x) = B + A exp(-d²/(2s²))

FWHM above background is 2 sqrt(2 ln 2) s = 2.3548200450309493 s.
This is also the default model for automatic drift fitting.

### Exponential–Gaussian hybrid (EGH)

    f(x) = A exp(-d²/(2s² - lambda*d))   if 2s² - lambda*d > 0
           0                           otherwise

The signed decay parameter lambda is a time, not an exponential rate. Negative
lambda extends the right (late-TOF) tail, positive lambda extends the left
tail. Zero gives an ordinary Gaussian with no baseline. This particular formula
is not the exponentially modified Gaussian obtained by convolution.

### Dual exponential Gaussian (DEG)

With positive left and right switching distances L and R:

    f(x) = A exp(L*(L + 2d)/(2s²))   if d < -L
           A exp(-d²/(2s²))           if -L <= d <= R
           A exp(R*(R - 2d)/(2s²))   if d > R

The Gaussian core joins each exponential continuously in both value and slope.
Smaller switching distances produce longer tails. EGH and DEG have no
background term in the current Analyzer; multiple simultaneous peaks and linear
backgrounds are not implemented. Do not silently add those terms when reproducing
the existing models.

For EGH/DEG, the UI's width field is Gaussian sigma, not full FWHM. The engine
computes actual FWHM by bracketing and bisecting the left and right half-height
crossings in units of sigma relative to the peak center, including outside the
ROI. For independent regression checks, the analytical results are:

    EGH FWHM = sqrt((lambda*ln 2)² + 8*ln 2*s²)
    DEG FWHM = h(L) + h(R)
    h(t) = s*sqrt(2 ln 2)             if t >= s*sqrt(2 ln 2)
           s²*ln 2/t + t/2           otherwise

The fitted center is the position of the peak maximum, not the first moment of
an asymmetric shape. The reported counts are the observed sum over the ROI
(including background), not a background-subtracted fitted peak area.

## Statistical and numerical conventions to preserve

The engine minimizes the sum of squared residuals:

    r_i = (y_i - f(x_i)) / sqrt(max(y_i, 1))
    chi² = sum_i r_i²

Every bin in the ROI participates, including zero-count bins with unit variance.
This is observed-count weighted least squares, not a Poisson likelihood fit.
For very sparse peaks, consider a separately identified Poisson-statistics
option in the future; do not silently change the weights of existing fits.
The current models evaluate the function at bin coordinates rather than
integrating it over bin edges. Coarse bins may bias widths or underresolve a core.

Parameter scaling is particularly important for MRTOF spectra with narrow
peaks at absolute TOFs of tens of milliseconds. Let origin = points[0].x and
scale = max(x) - min(x) in µs. The engine uses:

    x_scaled = (x - origin)/scale
    center_scaled = (center - origin)/scale
    sigma_scaled = sigma/scale
    decay_scaled = decay/scale
    switching_scaled = switching/scale

Height and baseline remain in counts per bin. The inverse transformation
restores parameters. If t_i is scale for a time parameter and 1 for a count
parameter, standard errors transform as error_i*t_i and covariance as
C_ij*t_i*t_j. The center's offset does not affect its variance.

The engine accepts 6–100,000 bins, finite coordinates and nonnegative counts,
distinct x coordinates, at least one nonzero count, and at least one free
parameter. Use an unmodified spectrum snapshot with consistent bin centers and
a constant relationship between plotX and x.

The engine uses the following finite bounds in the scaled coordinate:
- baseline and amplitude: [0, 1e20]
- sigma: [1e-8, 10]
- center: inside the data ROI
- signed EGH decay: [-1e20, 1e20]
- DEG switchover distances: [1e-8, 1e20]

The user-facing Fixed setting has two meanings:
- Fixed with zero uncertainty: an exact hold (`mp_par.fixed = 1`).
- Fixed with nonzero uncertainty: a free parameter restricted to initial value
  ± uncertainty, intersected with the physical bounds.
- Free: use only physical bounds; the input uncertainty does not weight a
  parameter or act as a prior.

## Native interface and results

`mpfit.h` exposes:

    int mpfit(mp_func funct, int m, int npar, double *xall,
              mp_par *pars, mp_config *config,
              void *private_data, mp_result *result);

The callback receives m residuals to fill, n parameters, the full parameter
vector (including fixed parameters), an optional derivative pointer, and
opaque caller data. Return 0 for success or a negative status to abort.
MPFIT updates xall in place. Initialize structures to zero and allocate any
desired result arrays (npar errors, npar*npar covariance, m residuals).

Analyzer's Node-API bridge exports `fit(options, residualFunction)`:

    options = {
      initialValues: [...], fixed: [...], minValues: [...], maxValues: [...],
      dataLength: numberOfBins
    }

The callback takes the parameter vector and returns one finite residual per bin.
The addon validates numeric arrays, sets both bound flags and
`mp_par.side = 2` (central finite differences), uses
`mp_config.maxiter = 500` and `maxfev = 10000`, and otherwise inherits MPFIT
defaults for convergence tolerances (ftol, xtol, gtol = 1e-10) and covariance
tolerance (1e-14). This bridge is general-purpose: the C code and addon do not
need to change when adding a named peak shape in JavaScript.

In the Analyzer, only statuses 1–4 with finite chi-square are accepted as
convergence (chi-square, parameters, both, or orthogonality). Status 5 means
evaluation/iteration limit; 6–8 indicate tolerance/numerical termination;
zero or negative statuses indicate errors. Negative codes are defined in
mpfit.h.

Analyzer returns chi-square and reduced chi-square = chi-square/(m - nfree)
when degrees of freedom are positive. Its 1-sigma errors and covariance come
directly from MPFIT, in physical units, without multiplying by sqrt(reduced
chi-square). Width uncertainty uses covariance propagation (gradient of FWHM
times covariance times gradient transpose), including the shape parameters of
asymmetric peaks. Exact holds report zero error, not an experimentally measured
uncertainty.

`fit-diagnostics.js` rejects nonfinite covariance or nonpositive free-parameter
variances, and tests the eigenvalues of the free-parameter correlation matrix
(a minimum eigenvalue <= 1e-10 of the maximum is rejected). If any free
parameter reaches a bound, or if errors/covariance are unreliable, all free
parameter uncertainties are withheld rather than presented as zero. The engine
warns for reduced chi-square > 5 and explicitly notes when no bin centers sample
the DEG Gaussian core. Convergence is necessary but not sufficient for a good
physical fit. Preserve these distinctions in future interfaces.

## Automatic fitting reference

`drift-fit.js` bins the selected event stream into consecutive sweep tranches
(default 5,000 sweeps) and independently fits Gaussian + constant to each
nonempty tranche. It initializes each from its own histogram, does not inherit
manual model/constraints, and returns center, center uncertainty, FWHM,
counts, reduced chi-square, and warnings. The drift correction subsequently
uses the ratio of reference and current absolute fitted TOFs to rescale events.
This provides a useful pattern for repeated fits to changing live MCS data.

## Recommended integration for MRTOF Control

- Keep the optimizer sources independent of hardware and UI.
- Reuse/adapt the Analyzer bridge (`native/fitaddon.cc`, `binding.gyp`, and
  `scripts/build-native.cjs`) and model/engine/diagnostic modules when a feature
  requires fitting. This project's package uses ES modules; Analyzer uses
  CommonJS, so port to ES modules or use explicit .cjs filenames and paths.
- Build the native addon for each deployment OS/architecture using Node headers
  and C/C++ build tools; do not ship a Mac-only binary as a portable dependency.
  Make fitting optional when the addon is not built so that timing and other
  controls remain available. Analyzer uses Node-API 8, not a direct V8 binding.
- Run fits in worker threads using a bounded request/concurrency policy rather
  than blocking the instrument-control server. Use finite evaluation limits and
  return/ignore stale results; do not rely solely on worker termination to
  interrupt arbitrary native code immediately.
- Keep the model identifiers, parameter order, uncertainties, and time unit
  conversions explicit; share equations between the solver and plotted curves.
  For live MCS use, snapshot the ROI's counts and axis and associate the result
  with that acquisition/run, not a changing array.
- Store complete results (model, ROI, parameters, covariance order, chi-square,
  degrees of freedom, counts, uncertainty validity, and warnings). Derive
  scientific quantities from full-precision fitted values, not UI rounding.
- Exercise Gaussian and asymmetric synthetic data at realistic absolute
  TOFs, empty bins, fixed/free/bounded parameters, very narrow and unresolved
  peaks, and low-count cases before wiring fits into instrument feedback.

Further Analyzer references: `FITTING.md`, `tests/fit-models.test.cjs`,
`tests/fit-diagnostics.test.cjs`, `tests/energy-gaussian-fit.test.cjs`, and
`tests/fit-inputs.test.cjs`.

## Import verification

Both imported files were verified byte-for-byte against Analyzer. On macOS
with Node 20.17.0, the imported C source was compiled and linked in a temporary
directory with the Analyzer Node-API bridge. All 16 tests in
`tests/fit-models.test.cjs` passed using that build (EGH/DEG recovery at multiple
time scales, bounds, fixed parameters, worker dispatch, and FWHM including
covariance propagation). An additional synthetic Gaussian + constant fit
recovered center 28490.084 µs, sigma 0.080 µs, height 220 and baseline 2 from
perturbed guesses; status 2 with valid uncertainty estimates. Its FWHM was
0.1883856036 µs. No compiled artifacts or temporary Analyzer files were
added to this repository.
