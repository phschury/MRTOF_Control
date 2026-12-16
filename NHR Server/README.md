# iseg NHR USB to TCP bridge

Run this on the Raspberry Pi attached to the NHR. It requires a C++17 compiler and Make to build, with no extra runtime packages. Python 3 is only needed for the simulated tests.

## Raspberry Pi setup

From the repository root on the Pi run

```sh
cd "NHR Server"
sudo apt install build-essential
make
make test
ls -l /dev/serial/by-id/
```

Choose the exact USB serial link for the supply. The account needs access to the serial port, usually via the dialout group. If needed, run `sudo usermod -aG dialout "$USER"` and log out and back in. Close other serial programs first.

```sh
./nhr-server --device /dev/serial/by-id/REPLACE_WITH_DEVICE
```

The server sends only `*IDN?` at startup. Verify the printed model and serial number. The check accepts iseg model fields starting with NHR or NR followed by a digit. If the firmware reports a different identifier, check the returned string before adapting the check.

## Remote access

The default listener is 127.0.0.1 port 5002. On the control server keep this SSH tunnel running, substituting the actual login and hostname.

```sh
ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:5002:127.0.0.1:5002 pi@nhr-pi.local
```

In another terminal on the control server run

```sh
printf '*IDN?\n:MEAS:VOLT? (@0-3)\n' | nc -N 127.0.0.1 5002
```

For direct LAN access use `--bind PI_IPV4_ADDRESS` and optionally `--port 5002`. TCP itself has no authentication or encryption. Restrict access to the control host with a firewall on an isolated network. Any client with access can send all enabled commands.

## Protocol

One active connection at a time. Close it promptly when finished. Idle connections expire after 30 seconds. Competing connections may receive `ERR busy` and close. Send one printable ASCII command per line (up to 512 bytes including optional CR), terminated with LF or CRLF. Wait for one LF-terminated response before sending the next command. Compound commands containing semicolons are rejected.

Read-only mode accepts the following short forms, case insensitive. Channel selectors can address channels 0 through 3 individually, by list or range.

```text
*IDN?
:MEAS:VOLT? (@0-3)
:MEAS:CURR? (@0,2)
:READ:VOLT? (@0)
:READ:CURR? (@0)
:READ:CHAN:STAT? (@0)
:CONF:OUTP:MODE? (@0)
:CONF:OUTP:POL? (@0)
```

The MODE and POL queries also support :LIST before the question mark. READ:VOLT and READ:CURR also support :MODE and :MODE:LIST.

To enable control, stop the process and restart with the same device and `--allow-writes`. This permits unrestricted single SCPI commands, including changes to outputs, limits and configuration. The client must enforce equipment limits, interlocks and operator authorization. The bridge treats a line containing a question mark as a query. For other lines it appends `;*OPC?` and returns the instrument reply. A reply of 1 indicates processing completed. Check status and measured values separately to confirm the result and ramp completion.

The serial link uses 9600 8N1, CRLF and echo enabled. The bridge consumes the echo and forwards the response including units. Bridge errors start with ERR. Malformed framing closes the connection. A serial error, echo mismatch or five-second transaction timeout stops the process. After a lost response assume the command may have executed. Check the instrument before restarting or retrying. Disconnecting or stopping the bridge leaves output state under instrument control.

See the [iseg SCPI guide](https://iseg-hv.com/download/SOFTWARE/isegSCPI/SCPI_Programmers_Guide_en.pdf) sections 3.1 and 8.1.
