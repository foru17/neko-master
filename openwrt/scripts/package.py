#!/usr/bin/env python3
"""Build deterministic IPKs for OpenWrt opkg."""
import argparse
import gzip
import io
from pathlib import Path, PurePosixPath
import tarfile

NAME = "luci-app-neko-lite"
VERSION = "0.5.1-r2"
ROOT = Path(__file__).resolve().parents[1]
CONF = "etc/config/neko-lite"
BIN = "usr/sbin/neko-lite"
EXECUTABLE = {BIN, "etc/init.d/neko-lite", "usr/libexec/rpcd/luci.neko-lite"}
TARGETS = {
    "x86_64": "amd64",
    "i386_pentium4": "386",
    "i386_pentium-mmx": "386",
    "aarch64_generic": "arm64",
    "aarch64_cortex-a53": "arm64",
    "aarch64_cortex-a72": "arm64",
    "aarch64_cortex-a76": "arm64",
    "arm_cortex-a5_vfpv4": "arm",
    "arm_cortex-a7": "arm",
    "arm_cortex-a7_neon-vfpv4": "arm",
    "arm_cortex-a7_vfpv4": "arm",
    "arm_cortex-a8_vfpv3": "arm",
    "arm_cortex-a9": "arm",
    "arm_cortex-a9_neon": "arm",
    "arm_cortex-a9_vfpv3-d16": "arm",
    "arm_cortex-a15_neon-vfpv4": "arm",
    "mips_24kc": "mips",
    "mips_4kec": "mips",
    "mips_mips32": "mips",
    "mipsel_24kc": "mipsle",
    "mipsel_24kc_24kf": "mipsle",
    "mipsel_74kc": "mipsle",
    "mipsel_mips32": "mipsle",
}
DESCRIPTION = "Mihomo traffic statistics for LuCI"

POST_INSTALL = """#!/bin/sh
[ -z "${IPKG_INSTROOT:-}" ] || exit 0
[ "${IPKG_NO_SCRIPT:-0}" != 1 ] || exit 0
[ -e /etc/rc.d/S97neko-lite ] || /etc/init.d/neko-lite enable
if /etc/init.d/neko-lite running; then
    /etc/init.d/neko-lite restart
else
    /etc/init.d/neko-lite start
fi
rm -f /tmp/luci-indexcache.*
/etc/init.d/rpcd reload >/dev/null 2>&1 || true
exit 0
"""

PRE_REMOVE = """#!/bin/sh
[ -z "${IPKG_INSTROOT:-}" ] || exit 0
[ "${1:-}" != upgrade ] || exit 0
/etc/init.d/neko-lite stop
/etc/init.d/neko-lite disable
exit 0
"""

POST_REMOVE = """#!/bin/sh
[ -z "${IPKG_INSTROOT:-}" ] || exit 0
[ "${1:-}" != upgrade ] || exit 0
rm -f /tmp/luci-indexcache.*
/etc/init.d/rpcd reload >/dev/null 2>&1 || true
exit 0
"""


def archive(files):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.GNU_FORMAT) as tar:
        directories = {
            str(parent)
            for name in files
            for parent in PurePosixPath(name).parents
            if str(parent) != "."
        }
        for name in sorted(directories, key=lambda name: (name.count("/"), name)):
            entry = tarfile.TarInfo("./" + name)
            entry.type = tarfile.DIRTYPE
            entry.mode = 0o755
            tar.addfile(entry)
        for name, (data, mode) in sorted(files.items()):
            entry = tarfile.TarInfo("./" + name)
            entry.size = len(data)
            entry.mode = mode
            tar.addfile(entry, io.BytesIO(data))
    return raw.getvalue()


def package(target, binary, output):
    root_dir = ROOT / "root"
    payload = {
        node.relative_to(root_dir).as_posix(): (node.read_bytes(), 0o644)
        for node in root_dir.rglob("*")
        if node.is_file()
    }
    payload[BIN] = (binary.read_bytes(), 0o755)
    payload[CONF] = (payload[CONF][0].replace(b"\r\n", b"\n"), 0o600)
    payload["usr/share/doc/neko-lite/LICENSE"] = ((ROOT / "LICENSE").read_bytes(), 0o644)
    notices = ROOT / "THIRD_PARTY_NOTICES.txt"
    payload["usr/share/doc/neko-lite/THIRD_PARTY_NOTICES.txt"] = (notices.read_bytes(), 0o644)
    for name in EXECUTABLE:
        data = payload[name][0]
        if name != BIN:
            data = data.replace(b"\r\n", b"\n")
        payload[name] = (data, 0o755)

    data = archive(payload)
    control = (
        f"Package: {NAME}\nVersion: {VERSION}\nArchitecture: {target}\n"
        f"Depends: luci-base\nSection: luci\nPriority: optional\n"
        f"License: MIT\nInstalled-Size: {len(data)}\nDescription: {DESCRIPTION}\n"
    )
    control_files = {
        "control": (control.encode(), 0o644),
        "conffiles": (f"/{CONF}\n".encode(), 0o644),
        "postinst": (POST_INSTALL.encode(), 0o755),
        "prerm": (PRE_REMOVE.encode(), 0o755),
        "postrm": (POST_REMOVE.encode(), 0o755),
    }
    ipk = archive({
        "debian-binary": (b"2.0\n", 0o644),
        "control.tar.gz": (gzip.compress(archive(control_files), mtime=0), 0o644),
        "data.tar.gz": (gzip.compress(data, compresslevel=9, mtime=0), 0o644),
    })
    ipk_path = output / f"{NAME}_{VERSION}_{target}.ipk"
    ipk_path.write_bytes(gzip.compress(ipk, compresslevel=6, mtime=0))

    print(f"{target}\t{binary.stat().st_size}\t{sum(len(item[0]) for item in payload.values())}\t{ipk_path.stat().st_size}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binaries", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--arch", choices=TARGETS)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    print("architecture\tbinary_bytes\tinstalled_file_bytes\tipk_bytes")
    targets = [args.arch] if args.arch else list(TARGETS)
    for arch in targets:
        goarch = TARGETS[arch]
        package(arch, args.binaries / f"neko-lite-{goarch}", args.output)
