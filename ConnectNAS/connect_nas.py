#!/usr/bin/python3 -I
"""Configure the MRTOF SMB automount on a Linux host with systemd."""

import argparse
import fcntl
import getpass
import json
import os
from pathlib import Path
import pwd
import re
import subprocess
import sys

MOUNT_POINT = Path("/mnt/mrtof-data")
CREDENTIALS = Path("/etc/mrtof-nas.credentials")
UNIT_DIRECTORY = Path("/etc/systemd/system")
SHARE = re.compile(r"//[A-Za-z0-9][A-Za-z0-9.-]*/[A-Za-z0-9_.$-]+")


def install_file(path, contents, mode):
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode), "w") as handle:
        handle.write(contents)


def unit_name(suffix):
    return subprocess.check_output(
        ["/usr/bin/systemd-escape", "--path", f"--suffix={suffix}", str(MOUNT_POINT)],
        text=True,
    ).strip()


def credentials():
    if not sys.stdin.isatty():
        raise ValueError("Run setup from an interactive terminal so the password is hidden.")
    username = input("NAS username: ").strip()
    password = getpass.getpass("NAS password: ")
    domain = input("NAS domain (optional): ").strip()
    return {"username": username, "password": password, "domain": domain}


def credentials_file(values):
    username, password, domain = (values.get(key, "") for key in ("username", "password", "domain"))
    if not all(isinstance(value, str) and len(value) <= 1024
               and not any(char in value for char in "\r\n\0") for value in (username, password, domain)):
        raise ValueError("Provide valid single-line SMB credentials.")
    if not username.strip() or not password:
        raise ValueError("The NAS username and password are required.")
    return f"username={username}\npassword={password}\n" + (f"domain={domain}\n" if domain else "")


def configure(share, account, get_credentials):
    with os.fdopen(os.open("/run/lock/mrtof-connect-nas.lock",
                          os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600), "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("A NAS connection is already in progress.") from None
        return configure_mount(share, account, get_credentials)


def configure_mount(share, account, get_credentials):
    if not isinstance(share, str) or len(share) > 255 or not SHARE.fullmatch(share):
        raise ValueError("Use //server/share with a DNS name or IPv4 address.")
    if account.pw_uid == 0:
        raise ValueError("Use the unprivileged account that runs the Node service.")
    if not any(Path(path).is_file() for path in ("/sbin/mount.cifs", "/usr/sbin/mount.cifs")):
        raise ValueError("Install cifs-utils before setting up the SMB mount.")
    mount_unit = unit_name("mount")
    automount_unit = unit_name("automount")
    mount_file = UNIT_DIRECTORY / mount_unit
    automount_file = UNIT_DIRECTORY / automount_unit
    if any(os.path.lexists(path) for path in (CREDENTIALS, mount_file, automount_file)):
        raise ValueError("MRTOF NAS configuration already exists. Inspect the existing systemd units first.")
    if MOUNT_POINT.is_symlink() or os.path.ismount(MOUNT_POINT):
        raise ValueError(f"{MOUNT_POINT} is already a mount or symbolic link.")
    if MOUNT_POINT.exists() and any(MOUNT_POINT.iterdir()):
        raise ValueError(f"{MOUNT_POINT} already contains files.")
    secret = credentials_file(get_credentials())
    MOUNT_POINT.mkdir(mode=0o755, exist_ok=True)
    options = (
        f"credentials={CREDENTIALS},uid={account.pw_uid},gid={account.pw_gid},"
        "file_mode=0600,dir_mode=0700,nosuid,nodev,noexec,_netdev"
    )
    created = []
    systemctl = ["/usr/bin/systemctl"]
    try:
        install_file(CREDENTIALS, secret, 0o600)
        created.append(CREDENTIALS)
        install_file(mount_file, (
            "[Unit]\nDescription=MRTOF data NAS\nWants=network-online.target\n"
            "After=network-online.target\n\n"
            f"[Mount]\nWhat={share}\nWhere={MOUNT_POINT}\nType=cifs\n"
            f"Options={options}\nTimeoutSec=20\n"
        ), 0o644)
        created.append(mount_file)
        install_file(automount_file, (
            "[Unit]\nDescription=MRTOF data NAS automount\n\n"
            f"[Automount]\nWhere={MOUNT_POINT}\n\n[Install]\nWantedBy=multi-user.target\n"
        ), 0o644)
        created.append(automount_file)
        subprocess.run([*systemctl, "daemon-reload"], check=True, stdout=subprocess.DEVNULL)
        subprocess.run([*systemctl, "enable", "--now", automount_unit], check=True, stdout=subprocess.DEVNULL)
        subprocess.run([*systemctl, "start", mount_unit], check=True, stdout=subprocess.DEVNULL)
    except (OSError, subprocess.CalledProcessError):
        if automount_file in created:
            try:
                subprocess.run([*systemctl, "disable", "--now", automount_unit], check=True, stdout=subprocess.DEVNULL)
                subprocess.run([*systemctl, "stop", mount_unit], check=True, stdout=subprocess.DEVNULL)
            except (OSError, subprocess.CalledProcessError) as error:
                raise ValueError("Setup failed and systemd could not clean up. Inspect the units on the Pi.") from error
        for path in reversed(created):
            path.unlink()
        if mount_file in created:
            subprocess.run([*systemctl, "daemon-reload"], check=True, stdout=subprocess.DEVNULL)
        raise ValueError("Could not mount the SMB share. Check the server, share name, credentials, and Pi systemd journal.") from None
    return str(MOUNT_POINT)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("share", nargs="?", help="SMB share in //server/share form")
    parser.add_argument("--node-user", help="Linux account running the Node service")
    parser.add_argument("--web", action="store_true", help="Read connection details from standard input")
    args = parser.parse_args()
    if sys.platform != "linux" or os.geteuid() != 0:
        parser.error("run this setup as root on the Linux Node server")
    if args.web and (args.share or args.node_user):
        parser.error("--web accepts connection details only on standard input")
    if not args.web and not (args.share and args.node_user):
        parser.error("specify the SMB share and --node-user")
    try:
        if args.web:
            uid = os.environ.get("SUDO_UID", "")
            if not uid.isdecimal() or int(uid) == 0:
                raise ValueError("Run web setup through sudo from the unprivileged Node service account.")
            raw = sys.stdin.buffer.read(16385)
            if len(raw) > 16384:
                raise ValueError("NAS setup request is too large.")
            try:
                values = json.loads(raw)
            except (ValueError, UnicodeError):
                raise ValueError("Invalid NAS setup request.") from None
            if not isinstance(values, dict):
                raise ValueError("Invalid NAS setup request.")
            mount_point = configure(values.get("share"), pwd.getpwuid(int(uid)), lambda: values)
            print(json.dumps({"mountPoint": mount_point}))
        else:
            mount_point = configure(args.share, pwd.getpwnam(args.node_user), credentials)
            print(f"{args.share} is mounted at {mount_point}. Select the data folder in Preferences.")
    except KeyError:
        error = "The specified Node service account does not exist."
    except ValueError as exception:
        error = str(exception)
    except (OSError, subprocess.CalledProcessError):
        error = "NAS setup failed. Inspect the systemd journal on the Pi."
    else:
        return
    if args.web:
        print(json.dumps({"error": error}))
        sys.exit(1)
    parser.exit(1, error + "\n")


if __name__ == "__main__":
    main()
