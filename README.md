# MRTOF Timing Controller

The Node.js web app is in `mrtof-web/`. To run the beta on the Raspberry Pi, use Node.js 20 or newer and start it from the checkout on the Pi:

```sh
MRTOF_LIVE=0 npm --prefix mrtof-web start
```

On the Pi, the beta uses the first assigned wired IPv4 address at startup and tries port 80. It retries on port 8081 if port 80 is busy or the process lacks permission to bind it. Open the URL printed at startup. If the wired interface has no IPv4 address, the app uses `127.0.0.1`. Set `HOST` to override the address or `PORT` to require a specific port. For a systemd beta service, set `MRTOF_LIVE=0`, order the service after `network-online.target`, and grant `CAP_NET_BIND_SERVICE` to the service user for port 80. Restart the service if the Pi's wired IP changes. Saved web app settings are local to each checkout.

## Data server folder and Raspberry Pi NAS setup

Open **Preferences → Data server → Browse on Node server**. On a local deployment, choose a folder accessible to the account running Node. On a Raspberry Pi, choose the NAS share from the **Location** menu and select the folder corresponding to the Windows drive root. The browser displays the filesystem source and whether Node can write to the selected directory. Choose **Use this folder**, then **Save mount point**. The pathname is always on the Node host.

On Linux and macOS, saving the preference also records the filesystem source, type, and mount target. Before writing a PNG, Node checks that the selected directory is still on that filesystem. If the NAS disappears and leaves a writable local directory behind, Node rejects the write. Re-save mount paths configured before this feature to record their filesystem identity.

### Automatic Data Acquisition PNGs

For a live run started in the browser, the browser captures the full Data Acquisition tab before Run# advances. Node holds that image in memory until the MCS reports stopped, including a confirmed manual stop or replacement by another run. The browser can close after Start succeeds. Keep Node running until the save finishes.

For example, if `H:\` corresponds to `/mnt/mrtof-data`, save **that root** as the mount point. Node maps `h:\data\261215\runs\1Rb87@10_1.lst` to `/mnt/mrtof-data/data/261215/runs/1Rb87@10_1.png`. It creates missing subfolders and preserves existing files. A UNC path is relative to its share root. The separate MPANT screenshot requested on halt uses the suffix `-mpant.png`.

Node checks the saved SMB filesystem at Start and again at completion. A missing or unwritable NAS produces a warning in Data Acquisition and leaves the run enabled. Reconnect the same share before completion to allow the save. Manual plot exports still use the selected folder directly.

### Enable Connect NAS in Preferences

On the Pi, use the Linux account running Node in place of `mrtof`. From the project root (or the extracted helper bundle), run the following commands.

```sh
sudo apt install cifs-utils
sudo bash ConnectNAS/install.sh mrtof
```

If Node runs under systemd, append the service name to the installer command, for example `sudo bash ConnectNAS/install.sh mrtof mrtof-web.service`. The installer checks the service user, writes a port 8082 drop-in and reloads systemd. Restart the service when acquisition is idle. The installer installs the root-owned helper and grants the named account passwordless sudo for `/usr/local/sbin/mrtof-connect-nas --web` only.

For manual startup, set `MRTOF_NAS_ADMIN_PORT=8082` in the Node environment before starting the app. Node creates an additional listener on `127.0.0.1` for NAS setup. From your computer, forward that port over SSH:

```sh
ssh -N -L 8082:127.0.0.1:8082 your-pi-login@raspberrypi.local
```

Open [the forwarded control page](http://127.0.0.1:8082/#preferences), click **Connect NAS**, and enter the SMB share, username, password, and optional domain. After mounting, the folder browser opens at `/mnt/mrtof-data`. Save this root if it corresponds to the MCS drive root. Keep the setup listener private to the SSH tunnel. The normal control port continues to serve the existing interface without accepting NAS credentials.

The helper receives credentials over standard input and stores them in a root-only credentials file on the Pi. It configures a single mount and preserves existing setups. An administrator can use the terminal workflow below to inspect an existing mount or update its credentials.

### Set up an SMB share from the Pi terminal

The [ConnectNAS helper](ConnectNAS/connect_nas.py) configures one systemd automount at `/mnt/mrtof-data`. Run it in an interactive terminal on the Pi, locally or over SSH. Use the Linux account that runs the Node service and a NAS account with write access to the intended data folder.

```sh
sudo apt install cifs-utils
sudo /usr/bin/python3 ConnectNAS/connect_nas.py //nas.example.org/data --node-user mrtof
```

The helper prompts for the NAS username, password, and optional domain. It stores them in the root-only file `/etc/mrtof-nas.credentials`, creates the systemd mount and automount units, and attempts the initial mount. Subsequent boots activate the automount, and browsing the share in Preferences triggers it on demand. Node continues to run as its regular service user. If the initial mount fails, inspect the mount unit with `systemctl status "$(systemd-escape --path --suffix=mount /mnt/mrtof-data)"`. The helper preserves existing configurations, so edit the existing credentials or unit as an administrator before retrying the mount.

## Local development materials

- controller/: offline development copy based on the postdoc project. Hardware communication is unconditionally disabled.
- references/: original starter archive, sequencer documentation, FPGA archive, spreadsheet, LabVIEW library and diagrams.
- outputs/: review, next-step plan, legacy preview and packaged offline starter.

Start with outputs/MRTOF-review.md and controller/OFFLINE_REVIEW.md. Keep all work offline; do not send commands to live hardware.
