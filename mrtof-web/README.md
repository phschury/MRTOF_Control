# MRTOF Timing System — Node.js port

A simple port of the Python package in `../controller/` and `../references/MRTOF-Timing-System-main (1).zip`. The frontend reuses the original duration form, blue panel layout and three timing panels. Node.js replaces FastAPI, NumPy calculations and Python TCP transport. No Python or npm dependencies are required.

## Run

Requires Node.js 20 or newer:

```sh
cd /Users/phschury/Documents/Codex/MRTOF-Timing-Controller/mrtof-web
npm start
```

Open the URL printed at startup. On Linux the server uses the first assigned wired IPv4 address, with `127.0.0.1` as a fallback. On other platforms it defaults to `127.0.0.1`. It tries port 80, then port 8081 if port 80 is busy or requires additional permissions. Use `HOST` to override the address or `PORT` to require a specific port. The server starts in **LIVE HARDWARE** mode unless you select simulation below. It contacts the FPGA only when you explicitly request a device action. Stop with Ctrl-C.

To use in-memory registers in **SIMULATION** mode, stop and restart with:

```sh
MRTOF_LIVE=0 npm start
```

Enter a literal device IP and direct FPGA TCP bridge port. The legacy source uses port 4001. Do not point this client at the separate high-level LabVIEW TCP server.

## Basic workflow

- **Load File:** load the parameters held by Node.js. Startup does this automatically, without accessing the device.
- **Test Timing:** calculate and validate timings on the Node.js server, update its in-memory parameters, and preview the result in the Timing Signals panel. A successful test enables **Write to FPGA**. Editing durations disables writing until the next successful test.
- **Save File:** calculate and save current parameters to `mrtof-web/settings.json`. The most recent successful **Save File** or live **Write to FPGA** sets the startup configuration in `settings.json`. Without a saved file, the server uses the bundled defaults in `public/seed.json`.
- **Write to FPGA:** confirm and stage the calculated array without activation or state reads. When the writes are acknowledged, the server saves the exact duration parameters used for the write, including FT frequency, in `settings.json`. It also keeps the last written parameter set as `lastSentParameters` if you later save an edited preset. Startup loads the file without contacting the FPGA. Simulated writes save a separate startup snapshot for simulation mode.
- **Read FPGA:** explicitly fetch device registers and display decoded timings. After a write, matching readback enables activation. No other action reads device state; there is no polling or automatic read after writing.
- **Activate (Z00):** confirm by typing ACTIVATE. Sends Z00 once, separately from the write. Editing parameters or changing targets invalidates the browser activation gate.

The FPGA panel shows staged-memory values, not proof of currently active outputs. BN2 edges are read from slots 50 and 51. A legacy read with both slots zero leaves the BN2 inputs at their previous values. Raw readback remains available under “Notes and device readback.” Repeated named registers follow the Python decoder's last-occurrence behavior; verification compares every uploaded word independently.

The user-defined chart uses the bundled output masks with bit 24 added to BN to show both pulses. The FPGA must have bit 24 enabled in its BN output mask to emit the second pulse. Readback uses the actual FPGA masks and polarity. It draws exact half-open intervals with wrap support rather than the Python chart's one-microsecond sampling. Masks and polarity are not written to hardware and may differ from the actual device.

## Port and protocol details

- `public/index.html` and `public/style.css`: adapted from `controller/webserver/`.
- `public/calculator.js`: JavaScript port of `controller/APIServer/pythonlib/timinglib.py`. Calculations are invoked by the Node.js server. The bundled reference ticks match except for slots 50 and 51, which carry the second BN pulse. Its signed delay is relative to the second FT ejection and its width is in microseconds.
- `server.js`: parameter loading, calculation, atomic settings saving, read/write/activation endpoints and simulation mode.
- `protocol.js`: validated register encoding and buffered TCP transport.

The original `timingController.py` establishes writes as `WaaDDDD\r\n`, reads as `Raa\r\n`, and activation as `Z00\r\n`. Each 32-bit value is split into a low word at the even address and high word at the next address. Staging writes only addresses 00–7F. Explicit Read fetches 00–7F, 84–A3 and C6–C7 (162 words), including masks and polarity for raw inspection.

The FPGA archive `references/project_seqv2mf.zip` confirms the legacy uppercase two-digit command parser in `RAM_CTL12.v` and four-hex-digit, CR-terminated replies in `seq_ms_top.v` (`print_ascii12`). Write replies contain the old memory word; receiving one is not successful readback verification. `moneshotyy_m.v` shows that activation copies memory beyond the base array. Z can take effect before the complete command is parsed. No automatic retry or rollback is attempted. After any transport error, device state may be partial or unknown.

Unlike the original Python API's combined write-and-execute endpoint, this port preserves separate activation and explicit-only reading. Transactions are serialized; activation consumes a matching target/upload verification record before sending Z. An independent controller can still change device memory between actions.

## Veto timing controls

Enter **Veto Lead** and **Veto Tail** in microseconds to start the veto before each FT ejection starts and end it after the ejection ends. Enter both margins, including zero where appropriate. Leave both blank to send zeros in slots 52–55. **Test Timing** previews both windows, and **Write to FPGA** stages their edges in slots 52–55. The server accepts the same optional pair as numeric `vetoR` and `vetoT` parameters.

The base profile rounds the margins to the nearest 5 ns tick, applies them to the programmed FT ejection edges, and wraps veto edges at the period boundary. Readback shows the stored edges and uses the device's actual routing and polarity for the signal chart. **Write to FPGA** preserves the existing output masks and polarity.

## Offline BN2-veto preview

Send `POST /api/calculate` with the session token and JSON body fields `profile: "bn2-veto"`, `parameters`, and optionally `clockMHz` (default 200, the recovered KISS writer panel's saved default). Use the base parameter names from `GET /api/parameters`, omitting optional `alignRF`, `vetoR`, and `vetoT`. Supply `extra` as an array of at least six numbers. The writer obtains the veto rise and tail in microseconds from zero-based indices 4 and 5.

The response contains three parts.

- `timings` gives Formula Node times in microseconds, including both BN pulses and both veto windows.
- `diagnostics.rfEjection` gives the two RF-start-to-FT-ejection measurements from `round-clk.vi`. The writer sends these to indicators and globals.
- `fpgaPreview` gives the source-derived timing-array slot names, 60 unsigned 32-bit values, and their low-word-first 16-bit representation starting at address zero. The timing array adds `toffset` to edges and wraps them by up to one period. The four extra values bypass this step. Conversion uses LabVIEW's nearest-even rounding and the period slot holds the terminal counter value, one less than the rounded period in ticks.

The preview returns `stageable: false`. It leaves the stored configuration alone. The browser, save, and device actions use the basic profile. [Recovered writer and rounding evidence](../outputs/legacy-timing-inspection/round-clk/README.md).

## Known limitations

The preview reconstructs the timing-array write from source. Verification against the installed system requires a known LabVIEW preset, its clock in MHz, and the corresponding `oneshots-u32` output or FPGA readback. The archived HDL has a dedicated Bank B veto path. Verify the installed bitstream and the known-good masks and XOR polarity to establish how the LabVIEW timing slots reach the physical BN2 and veto outputs.

For mass filtering, provide the MF or NMF VI normally run on the instrument and one example preset with its pulse list or FPGA bank dump. For phase switching, provide an example only if it is used.

Output-mask and XOR writes remain unsupported, as in the original package. Identify the installed firmware and routing before connected use. Z00 may also apply unknown extended banks already staged in memory. Numeric validation does not establish physical timing safety. The high-level `:P/:G/:E` protocol is not implemented.

The server binds only to localhost, checks Host and uses a process-specific action token and same-origin content policy. It is a local operator tool; do not expose it through a proxy or tunnel. The original Python files remain unchanged.

## Verification

```sh
npm test
```

The tests cover reference ticks, unsigned encoding and validation, no startup hardware traffic, separate W/R/Z operations, activation gates, fragmented TCP replies, malformed replies, EOF, timeout, partial-write failure, server calculation, settings saving and the offline BN2-veto preview. Tests contact only local fake endpoints. Browser verification exercised parameter editing, server calculation, simulation write and an explicit matching FPGA Read. No physical hardware was contacted. `preview.jpg` shows the replacement interface.

### Reply framing compatibility

The parser accepts leading/trailing CR/LF padding (for example `\r08FF\r`) and fragmented TCP delivery. Empty separators do not count as replies. A nonempty reply must contain exactly four hex digits; a trailing CR is optional, matching the observed installed bridge response `\r08FF`. Once four digits arrive the reply is complete; malformed, oversized and unsolicited data remain errors. This follows the original transport's `response.decode().strip('\r')` behavior while buffering incomplete TCP data. The device timeout log established that the installed bridge does not always send a trailing CR. Watanabe's note section 3 confirms port 4001 and the W/R/Z command syntax but does not define reply framing; the FPGA source supplies the trailing-CR format. Tested against fake devices only; explicit Read behavior is unchanged.

### Chart after Read FPGA

A successful explicit Read redraws the chart using the returned 64 timing values, 16 output masks and XOR polarity, and changes the heading to “Timing Signals (Read back)”. This represents staged memory, not confirmed active outputs. Test Timing or Load File returns the chart to User Defined. Readback reconstructs the editable duration parameters it can recover. For each Flat Trap cycle, Cool runs to the Through edge. Readback measures Cool directly from those edges and displays FT Ejection Lead when both cycles agree. Use Test Timing before writing. Failed reads retain the previous chart and timing table. Reloading restores the last successful read in the chart and Duration Parameter Panel from browser storage. A newer write takes precedence. The server supplies the most recent sent values for fields without readback values and the local configuration for FT RF Settle Time. Reload makes no FPGA requests. The FPGA Timing Panel shows the original device IP and read time in the browser’s local timezone.

Drag across either timing plot to zoom in time. The channel lanes stay fixed. Double-click to restore the full cycle. Repeat reads of the same device and cycle length preserve the zoom. The Plotly Basic 4.3.0 bundle and its MIT license ship in `public/vendor/plotly`. The Node.js server serves the bundle locally, so deployment requires no CDN access or npm dependency installation.

Open **Preferences** to edit the IP and port for each device (FPGA, MRTOF HV, 16-ch DAC, Steerer, and MCS). Click **Save Device Preferences** or press Enter in a field to save the settings in the Node.js server’s `settings.json`. Preferences load from that file after a browser reload or server restart. If the server has no saved device preferences, the first browser with previously saved values imports them when it loads the page. Save an empty IP or optional port field to clear its saved value. Saving and restoring preferences never contacts any device. Timing Controls uses the FPGA settings, and MRTOF Voltages uses the MRTOF HV settings.

### Roll back the readback chart

Stop the server. From this project's parent folder (the folder containing both `mrtof-web` and `pre-plotly-backup`), rename `mrtof-web` to an unused name such as `mrtof-web-plotly`, then extract `pre-plotly-backup/mrtof-web.tar.gz` there. If you saved settings after the backup, copy `settings.json` from the renamed folder into the restored `mrtof-web` folder. Start the server from the restored folder.
