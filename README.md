# MRTOF Timing Controller

The Node.js web app is in `mrtof-web/`. To run the beta on the Raspberry Pi, use Node.js 20 or newer and start it from the checkout on the Pi:

```sh
MRTOF_LIVE=0 npm --prefix mrtof-web start
```

The beta listens on `127.0.0.1:8080` by default. For direct LAN access, set `HOST` to the Pi's LAN IP and open that address in the browser. For example, start with `HOST=202.13.199.52 MRTOF_LIVE=0 npm --prefix mrtof-web start` and open `http://202.13.199.52:8080`. For a port 80 systemd service, set `HOST`, `PORT=80`, and `MRTOF_LIVE=0` in the service environment and grant `CAP_NET_BIND_SERVICE` to the service user. Saved web app settings are local to each checkout.

## Local development materials

Working directory: /Users/phschury/Documents/Codex/MRTOF-Timing-Controller

- controller/: offline development copy based on the postdoc project. Hardware communication is unconditionally disabled.
- references/: original starter archive, sequencer documentation, FPGA archive, spreadsheet, LabVIEW library and diagrams.
- outputs/: review, next-step plan, legacy preview and packaged offline starter.

Start with outputs/MRTOF-review.md and controller/OFFLINE_REVIEW.md. Keep all work offline; do not send commands to live hardware.
