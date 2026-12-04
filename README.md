# MRTOF Timing Controller

The Node.js web app is in `mrtof-web/`. To run the beta on the Raspberry Pi, use Node.js 20 or newer and start it from the checkout on the Pi:

```sh
MRTOF_LIVE=0 npm --prefix mrtof-web start
```

On the Pi, the beta uses the first assigned wired IPv4 address at startup and tries port 80. It retries on port 8081 if port 80 is busy or the process lacks permission to bind it. Open the URL printed at startup. If the wired interface has no IPv4 address, the app uses `127.0.0.1`. Set `HOST` to override the address or `PORT` to require a specific port. For a systemd beta service, set `MRTOF_LIVE=0`, order the service after `network-online.target`, and grant `CAP_NET_BIND_SERVICE` to the service user for port 80. Restart the service if the Pi's wired IP changes. Saved web app settings are local to each checkout.

## Local development materials

Working directory: /Users/phschury/Documents/Codex/MRTOF-Timing-Controller

- controller/: offline development copy based on the postdoc project. Hardware communication is unconditionally disabled.
- references/: original starter archive, sequencer documentation, FPGA archive, spreadsheet, LabVIEW library and diagrams.
- outputs/: review, next-step plan, legacy preview and packaged offline starter.

Start with outputs/MRTOF-review.md and controller/OFFLINE_REVIEW.md. Keep all work offline; do not send commands to live hardware.
