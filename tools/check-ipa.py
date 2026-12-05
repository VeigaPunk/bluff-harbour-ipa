#!/usr/bin/env python3
"""Checks a sideloadable Bluff Harbour .ipa before it is published.

Usage:
  python3 tools/check-ipa.py [--web-source web-source.txt] [--allow-unsigned] IPA
  python3 tools/check-ipa.py --self-test

What it checks (each line of the table is PASS, FAIL or INFO; the exit code is 1 when any line FAILs):
  * the zip holds exactly one Payload/<Name>.app/ and nothing outside Payload/ (no __MACOSX);
  * Info.plist (binary or XML): bundle id, executable, versions, MinimumOSVersion 16.0, device family, launch screen,
    icons and the compiled Assets.car, the bluffharbour URL scheme, landscape-only orientations, App Transport Security
    no broader than NSAllowsLocalNetworking, no UIBackgroundModes;
  * the main executable's Mach-O (thin or fat): every slice arm64, LC_BUILD_VERSION platform iOS (not the simulator)
    with minos 16.0, and its code signature: signed or not, and no entitlements at all (a free Apple ID cannot
    provision capabilities; sideloading tools add the few they need when they re-sign);
  * no embedded.mobileprovision, no app extensions (PlugIns/, Extensions/, Watch/, AppClips/);
  * the web game is in the bundle (Web/index.html, Web/vendor/peerjs/peerjs.min.js) and, with --web-source, every
    file under Web/ has the git blob id that web-source.txt records (the folder reference kept the tree intact).

Python 3 standard library only, so it runs on Linux and macOS alike. --self-test builds synthetic good and bad IPAs
(with tiny fake Mach-O executables) in a temporary directory and checks that each verdict comes out as expected.
"""
import argparse
import hashlib
import os
import plistlib
import re
import struct
import sys
import tempfile
import zipfile

BUNDLE_ID = "io.github.veigapunk.bluffharbour"
MIN_OS = "16.0"
URL_SCHEME = "bluffharbour"
WEB_FILES = ("Web/index.html", "Web/vendor/peerjs/peerjs.min.js")
EXTENSION_DIRS = ("PlugIns/", "Extensions/", "Watch/", "AppClips/")
LANDSCAPE = {"UIInterfaceOrientationLandscapeLeft", "UIInterfaceOrientationLandscapeRight"}

CPU_TYPE_ARM64 = 0x0100000C
MH_MAGIC_64 = 0xFEEDFACF
MH_MAGIC = 0xFEEDFACE
FAT_MAGIC = 0xCAFEBABE
FAT_MAGIC_64 = 0xCAFEBABF
LC_CODE_SIGNATURE = 0x1D
LC_VERSION_MIN_IPHONEOS = 0x25
LC_BUILD_VERSION = 0x32
PLATFORMS = {1: "macOS", 2: "iOS", 3: "tvOS", 4: "watchOS", 6: "Mac Catalyst", 7: "iOS simulator",
             8: "tvOS simulator", 9: "watchOS simulator", 11: "visionOS", 12: "visionOS simulator"}
CSMAGIC_EMBEDDED_SIGNATURE = 0xFADE0CC0
CSMAGIC_CODEDIRECTORY = 0xFADE0C02
CSMAGIC_EMBEDDED_ENTITLEMENTS = 0xFADE7171
CSMAGIC_EMBEDDED_DER_ENTITLEMENTS = 0xFADE7172
CSSLOT_CODEDIRECTORY = 0
CSSLOT_ENTITLEMENTS = 5
CSSLOT_DER_ENTITLEMENTS = 7
CSSLOT_SIGNATURESLOT = 0x10000
CS_ADHOC = 0x2

# Entitlements that mean a capability a free Apple ID cannot provision (named explicitly in the report).
FORBIDDEN_EXACT = {
    "aps-environment", "com.apple.security.application-groups", "keychain-access-groups",
    "com.apple.developer.associated-domains", "com.apple.developer.icloud-container-identifiers",
    "com.apple.developer.ubiquity-container-identifiers", "com.apple.developer.ubiquity-kvstore-identifier",
    "com.apple.developer.icloud-services", "com.apple.developer.networking.networkextension",
    "com.apple.developer.healthkit", "com.apple.developer.in-app-payments", "com.apple.developer.siri",
    "com.apple.developer.game-center", "inter-app-audio", "com.apple.external-accessory.wireless-configuration",
}
FORBIDDEN_PREFIXES = ("com.apple.developer.",)


class Report:
    def __init__(self):
        self.rows = []

    def add(self, ok, check, detail=""):
        self.rows.append(("PASS" if ok else "FAIL", check, detail))
        return ok

    def info(self, check, detail):
        self.rows.append(("INFO", check, detail))

    @property
    def failed(self):
        return [r for r in self.rows if r[0] == "FAIL"]

    def print(self, out=sys.stdout):
        width = max((len(r[1]) for r in self.rows), default=10)
        for verdict, check, detail in self.rows:
            out.write(f"{verdict:4}  {check:<{width}}  {detail}\n".rstrip() + "\n")
        out.write(f"\n{len(self.rows) - len(self.failed)} of {len(self.rows)} lines without FAIL; "
                  f"{'FAIL' if self.failed else 'PASS'}\n")


# ---------- Mach-O ----------

class MachOError(Exception):
    pass


def macho_slices(data):
    """[(offset, size)] of the Mach-O images in a thin or fat file."""
    if len(data) < 8:
        raise MachOError("file too short for a Mach-O header")
    magic_be = struct.unpack_from(">I", data, 0)[0]
    if magic_be in (FAT_MAGIC, FAT_MAGIC_64):
        n = struct.unpack_from(">I", data, 4)[0]
        if n == 0 or n > 32:
            raise MachOError(f"implausible fat arch count {n}")
        slices, pos = [], 8
        for _ in range(n):
            if magic_be == FAT_MAGIC:
                _cpu, _sub, off, size, _align = struct.unpack_from(">iiIII", data, pos)
                pos += 20
            else:
                _cpu, _sub, off, size, _align, _res = struct.unpack_from(">iiQQII", data, pos)
                pos += 32
            if off + size > len(data):
                raise MachOError("fat slice runs past the end of the file")
            slices.append((off, size))
        return slices
    return [(0, len(data))]


def parse_slice(data, off, size):
    """Facts about one thin Mach-O image: cputype, platform/minos, code signature blobs."""
    magic = struct.unpack_from("<I", data, off)[0]
    if magic == MH_MAGIC_64:
        hdr = 32
    elif magic == MH_MAGIC:
        hdr = 28
    else:
        raise MachOError(f"not a little-endian Mach-O image (magic {magic:#010x})")
    cputype, _sub, _ftype, ncmds, sizeofcmds = struct.unpack_from("<iiIII", data, off + 4)
    facts = {"cputype": cputype & 0xFFFFFFFF, "platform": None, "minos": None, "sig": None}
    pos, end = off + hdr, off + hdr + sizeofcmds
    if end > off + size:
        raise MachOError("load commands run past the image")
    for _ in range(ncmds):
        cmd, cmdsize = struct.unpack_from("<II", data, pos)
        if cmdsize < 8 or pos + cmdsize > end:
            raise MachOError(f"bad load command size {cmdsize}")
        if cmd == LC_BUILD_VERSION:
            platform, minos = struct.unpack_from("<II", data, pos + 8)
            facts["platform"], facts["minos"] = platform, minos
        elif cmd == LC_VERSION_MIN_IPHONEOS and facts["platform"] is None:
            facts["platform"], facts["minos"] = 2, struct.unpack_from("<I", data, pos + 8)[0]
        elif cmd == LC_CODE_SIGNATURE:
            dataoff, datasize = struct.unpack_from("<II", data, pos + 8)
            if dataoff + datasize > size:
                raise MachOError("code signature runs past the image")
            facts["sig"] = parse_superblob(data[off + dataoff: off + dataoff + datasize])
        pos += cmdsize
    return facts


def parse_superblob(blob):
    """{'slots': {type: bytes}, 'adhoc': bool|None, 'identifier': str|None} from an embedded signature."""
    magic, length, count = struct.unpack_from(">III", blob, 0)
    if magic != CSMAGIC_EMBEDDED_SIGNATURE:
        raise MachOError(f"code signature magic {magic:#010x} is not an embedded signature")
    slots = {}
    for i in range(count):
        stype, soff = struct.unpack_from(">II", blob, 12 + 8 * i)
        bmagic, blen = struct.unpack_from(">II", blob, soff)
        slots[stype] = (bmagic, blob[soff: soff + blen])
    out = {"slots": slots, "adhoc": None, "identifier": None}
    cd = slots.get(CSSLOT_CODEDIRECTORY)
    if cd and cd[0] == CSMAGIC_CODEDIRECTORY and len(cd[1]) >= 24:
        flags, _hash_off, ident_off = struct.unpack_from(">III", cd[1], 12)
        out["adhoc"] = bool(flags & CS_ADHOC)
        if 0 < ident_off < len(cd[1]):
            out["identifier"] = cd[1][ident_off:].split(b"\0", 1)[0].decode("utf-8", "replace")
    return out


def der_entitlement_keys(der):
    """Keys of a DER-encoded entitlements dictionary (the UTF8String first in each two-element SEQUENCE)."""
    keys = []

    def read(buf, pos):
        tag = buf[pos]
        pos += 1
        if tag & 0x1F == 0x1F:  # high tag number form
            while buf[pos] & 0x80:
                pos += 1
            pos += 1
        ln = buf[pos]
        pos += 1
        if ln & 0x80:
            n = ln & 0x7F
            ln = int.from_bytes(buf[pos: pos + n], "big")
            pos += n
        return tag, buf[pos: pos + ln], pos + ln

    def walk(buf):
        pos = 0
        while pos < len(buf):
            tag, val, pos = read(buf, pos)
            if tag & 0x20:  # constructed
                if tag == 0x30:
                    items, p = [], 0
                    while p < len(val):
                        t, v, p = read(val, p)
                        items.append((t, v))
                    if len(items) == 2 and items[0][0] == 0x0C:
                        keys.append(items[0][1].decode("utf-8", "replace"))
                walk(val)

    try:
        walk(der)
    except (IndexError, ValueError):
        keys.append("<undecodable DER entitlements>")
    return keys


def entitlement_keys(sig):
    """Entitlement keys from the XML (slot 5) and DER (slot 7) blobs; None when neither blob is present."""
    keys, present = [], False
    xml = sig["slots"].get(CSSLOT_ENTITLEMENTS)
    if xml:
        present = True
        try:
            body = plistlib.loads(xml[1][8:])
            keys += list(body.keys()) if isinstance(body, dict) else ["<entitlements blob is not a dictionary>"]
        except Exception as e:  # noqa: BLE001 - any parse failure is reported, not raised
            keys.append(f"<unparseable entitlements plist: {e}>")
    der = sig["slots"].get(CSSLOT_DER_ENTITLEMENTS)
    if der:
        present = True
        keys += [k for k in der_entitlement_keys(der[1][8:]) if k not in keys]
    return keys if present else None


def version_text(v):
    return f"{v >> 16}.{(v >> 8) & 0xFF}" + (f".{v & 0xFF}" if v & 0xFF else "")


# ---------- the IPA ----------

def git_blob_id(data):
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def read_web_source(path):
    """{relative path: blob id} of the [Web] section of web-source.txt."""
    out, section = {}, None
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            m = re.fullmatch(r"\[(.+)\]", line)
            if m:
                section = m.group(1)
                continue
            m = re.fullmatch(r"([0-9a-f]{40}) (.+)", line)
            if m and section == "Web":
                out[m.group(2)] = m.group(1)
    return out


def check_ipa(path, web_source=None, allow_unsigned=False):
    r = Report()
    try:
        z = zipfile.ZipFile(path)
    except (OSError, zipfile.BadZipFile) as e:
        r.add(False, "zip archive", str(e))
        return r
    with z:
        names = z.namelist()
        r.info("archive", f"{os.path.basename(path)}: {os.path.getsize(path)} bytes, {len(names)} entries")
        outside = [n for n in names if not n.startswith("Payload/")]
        r.add(not outside, "everything under Payload/", ", ".join(outside[:5]) or "yes")
        apps = sorted({m.group(1) for n in names if (m := re.match(r"Payload/([^/]+\.app)/", n))})
        stray = sorted({n.split("/")[1] for n in names if n.startswith("Payload/") and n.count("/") >= 1
                        and n.split("/")[1] and not n.split("/")[1].endswith(".app")})
        if not r.add(len(apps) == 1 and not stray, "exactly one Payload/<Name>.app/",
                     ", ".join(apps + stray) or "none"):
            return r
        root = f"Payload/{apps[0]}/"
        files = {n[len(root):]: n for n in names if n.startswith(root) and not n.endswith("/")}
        dirs = {n[len(root):] for n in names if n.startswith(root)}

        # ---- Info.plist
        if not r.add("Info.plist" in files, "Info.plist present", root + "Info.plist"):
            return r
        try:
            info = plistlib.loads(z.read(files["Info.plist"]))
        except Exception as e:  # noqa: BLE001
            r.add(False, "Info.plist parses", str(e))
            return r
        r.add(info.get("CFBundleIdentifier") == BUNDLE_ID, "CFBundleIdentifier", repr(info.get("CFBundleIdentifier")))
        exe = info.get("CFBundleExecutable")
        r.add(bool(exe) and exe in files, "CFBundleExecutable exists in the bundle", repr(exe))
        for key in ("CFBundleShortVersionString", "CFBundleVersion"):
            v = info.get(key)
            r.add(isinstance(v, str) and re.fullmatch(r"\d+(\.\d+){0,2}", v or "") is not None, key, repr(v))
        r.info("CFBundleDisplayName", repr(info.get("CFBundleDisplayName")))
        r.add(info.get("MinimumOSVersion") == MIN_OS, "MinimumOSVersion", repr(info.get("MinimumOSVersion")))
        fam = info.get("UIDeviceFamily")
        r.add(isinstance(fam, list) and 1 in fam and 2 in fam, "UIDeviceFamily iPhone and iPad", repr(fam))
        r.add(isinstance(info.get("UILaunchScreen"), dict) or bool(info.get("UILaunchStoryboardName")),
              "UILaunchScreen", "UILaunchScreen" if "UILaunchScreen" in info else repr(info.get("UILaunchStoryboardName")))
        icons = info.get("CFBundleIcons")
        r.add(isinstance(icons, dict) and "CFBundlePrimaryIcon" in icons, "CFBundleIcons",
              repr((icons or {}).get("CFBundlePrimaryIcon")) if isinstance(icons, dict) else "missing")
        r.add(isinstance(info.get("CFBundleIcons~ipad"), dict), "CFBundleIcons~ipad",
              "present" if "CFBundleIcons~ipad" in info else "missing")
        r.add("Assets.car" in files, "compiled Assets.car", "present" if "Assets.car" in files else "missing")
        schemes = [s for t in info.get("CFBundleURLTypes") or [] for s in (t.get("CFBundleURLSchemes") or [])]
        r.add(URL_SCHEME in schemes, f"CFBundleURLTypes has {URL_SCHEME}", repr(schemes))
        for key in ("UISupportedInterfaceOrientations", "UISupportedInterfaceOrientations~ipad"):
            if key in info:
                o = info[key] or []
                r.add(bool(o) and set(o) <= LANDSCAPE, f"{key} landscape only", ", ".join(o) or "empty")
        ats = info.get("NSAppTransportSecurity")
        if ats is None:
            r.add(True, "NSAppTransportSecurity no broader than local networking", "absent")
        else:
            broad = sorted(k for k, v in ats.items() if k != "NSAllowsLocalNetworking" and v not in (False, None, {}, []))
            r.add(isinstance(ats, dict) and not broad, "NSAppTransportSecurity no broader than local networking",
                  f"broader keys: {', '.join(broad)}" if broad else repr(ats))
        r.add("UIBackgroundModes" not in info, "no UIBackgroundModes", repr(info.get("UIBackgroundModes", "none")))

        # ---- bundle layout
        r.add("embedded.mobileprovision" not in files, "no embedded.mobileprovision")
        ext = sorted({d.split("/")[0] + "/" for d in dirs if any(d.startswith(e) for e in EXTENSION_DIRS)})
        r.add(not ext, "no app extensions", ", ".join(ext) or "none")
        for wf in WEB_FILES:
            r.add(wf in files, f"{wf} present")
        if web_source:
            expected = read_web_source(web_source)
            in_app = {n[len("Web/"):]: n for n in files if n.startswith("Web/")}
            missing = sorted(set(expected) - set(in_app))
            extra = sorted(set(in_app) - set(expected))
            wrong = sorted(p for p in set(expected) & set(in_app) if git_blob_id(z.read(files["Web/" + p])) != expected[p])
            detail = f"{len(expected)} files"
            for label, lst in (("missing", missing), ("extra", extra), ("changed", wrong)):
                if lst:
                    detail += f"; {label}: {', '.join(lst[:5])}{' …' if len(lst) > 5 else ''}"
            r.add(bool(expected) and not (missing or extra or wrong), "Web/ matches web-source.txt", detail)

        # ---- executable
        if not exe or exe not in files:
            return r
        data = z.read(files[exe])
        try:
            slices = macho_slices(data)
            facts = [parse_slice(data, off, size) for off, size in slices]
        except (MachOError, struct.error) as e:
            r.add(False, "executable is a Mach-O", str(e))
            return r
        cpus = [f["cputype"] for f in facts]
        r.add(all(c == CPU_TYPE_ARM64 for c in cpus), "every slice arm64",
              f"{len(facts)} slice(s): " + ", ".join(f"{c:#010x}" for c in cpus))
        plats = [f["platform"] for f in facts]
        r.add(all(p == 2 for p in plats), "LC_BUILD_VERSION platform iOS",
              ", ".join(PLATFORMS.get(p, f"none" if p is None else str(p)) for p in plats))
        mins = [f["minos"] for f in facts]
        want = (int(MIN_OS.split(".")[0]) << 16) | (int(MIN_OS.split(".")[1]) << 8)
        r.add(all(m == want for m in mins), f"minos {MIN_OS}",
              ", ".join("none" if m is None else version_text(m) for m in mins))
        sigs = [f["sig"] for f in facts]
        signed = all(s is not None for s in sigs)
        if signed:
            kinds = {("ad-hoc" if s["adhoc"] else "certificate" if s["adhoc"] is False else "unknown") for s in sigs}
            idents = {s["identifier"] for s in sigs}
            r.add(True, "code signature", f"{'/'.join(sorted(kinds))}, identifier {', '.join(map(str, idents))}")
            cms = [CSSLOT_SIGNATURESLOT in s["slots"] and len(s["slots"][CSSLOT_SIGNATURESLOT][1]) > 8 for s in sigs]
            r.info("CMS signature blob", "present" if any(cms) else "none (ad-hoc)")
        else:
            r.add(allow_unsigned, "code signature", "unsigned" + (" (allowed)" if allow_unsigned else ""))
        for i, s in enumerate(sigs):
            if s is None:
                continue
            keys = entitlement_keys(s)
            label = "no entitlements" + (f" (slice {i})" if len(sigs) > 1 else "")
            if keys is None or not keys:
                r.add(True, label, "no entitlements blob" if keys is None else "empty entitlements")
            else:
                forbidden = [k for k in keys if k in FORBIDDEN_EXACT or k.startswith(FORBIDDEN_PREFIXES)]
                other = [k for k in keys if k not in forbidden]
                detail = []
                if forbidden:
                    detail.append("forbidden capabilities: " + ", ".join(forbidden))
                if other:
                    detail.append("unexpected: " + ", ".join(other))
                r.add(False, label, "; ".join(detail))
        r.add("_CodeSignature/CodeResources" in files or not signed, "_CodeSignature/CodeResources with a signature",
              "present" if "_CodeSignature/CodeResources" in files else "missing")
    return r


# ---------- self-test ----------

def fake_macho(cputype=CPU_TYPE_ARM64, platform=2, minos=(16, 0), entitlements=None, der_entitlements=None,
               signed=True, identifier=BUNDLE_ID):
    """A small thin 64-bit Mach-O: header, LC_BUILD_VERSION, LC_CODE_SIGNATURE and an embedded signature."""
    cmds = struct.pack("<IIIIII", LC_BUILD_VERSION, 24, platform, (minos[0] << 16) | (minos[1] << 8), 0x1A0000, 0)
    ncmds = 1
    sig_off = 4096
    blob = b""
    if signed:
        ident = identifier.encode() + b"\0"
        cd = struct.pack(">IIIIIIIIIBBBBI", CSMAGIC_CODEDIRECTORY, 0, 0x20400, CS_ADHOC, 0, 44, 0, 0, 0, 32, 2, 0, 12, 0)
        cd = cd + ident
        cd = cd[:4] + struct.pack(">I", len(cd)) + cd[8:]
        blobs = [(CSSLOT_CODEDIRECTORY, cd)]
        if entitlements is not None:
            body = plistlib.dumps(entitlements)
            blobs.append((CSSLOT_ENTITLEMENTS, struct.pack(">II", CSMAGIC_EMBEDDED_ENTITLEMENTS, 8 + len(body)) + body))
        if der_entitlements is not None:
            blobs.append((CSSLOT_DER_ENTITLEMENTS,
                          struct.pack(">II", CSMAGIC_EMBEDDED_DER_ENTITLEMENTS, 8 + len(der_entitlements)) + der_entitlements))
        blobs.append((CSSLOT_SIGNATURESLOT, struct.pack(">II", 0xFADE0B01, 8)))
        head = 12 + 8 * len(blobs)
        index, payload = b"", b""
        for stype, b in blobs:
            index += struct.pack(">II", stype, head + len(payload))
            payload += b
        blob = struct.pack(">III", CSMAGIC_EMBEDDED_SIGNATURE, head + len(payload), len(blobs)) + index + payload
        cmds += struct.pack("<IIII", LC_CODE_SIGNATURE, 16, sig_off, len(blob))
        ncmds += 1
    header = struct.pack("<IiiIIIII", MH_MAGIC_64, cputype, 0, 2, ncmds, len(cmds), 0, 0)
    image = header + cmds
    image += b"\0" * (sig_off - len(image))
    return image + blob


def fat(*images):
    head = struct.pack(">II", FAT_MAGIC, len(images))
    off = 0x4000
    entries, body = b"", b""
    for img in images:
        cpu = struct.unpack_from("<i", img, 4)[0]
        entries += struct.pack(">iiIII", cpu, 0, off + len(body), len(img), 14)
        body += img + b"\0" * (-len(img) % 0x4000)
    return head + entries + b"\0" * (off - len(head) - len(entries)) + body


def der_dict(keys):
    def tlv(tag, val):
        n = len(val)
        ln = bytes([n]) if n < 0x80 else bytes([0x81, n]) if n < 0x100 else bytes([0x82]) + n.to_bytes(2, "big")
        return bytes([tag]) + ln + val
    pairs = b"".join(tlv(0x30, tlv(0x0C, k.encode()) + tlv(0x01, b"\xff")) for k in keys)
    return tlv(0x70, tlv(0x02, b"\x01") + tlv(0xB0, pairs))


def good_info(**over):
    info = {
        "CFBundleIdentifier": BUNDLE_ID, "CFBundleExecutable": "BluffHarbour", "CFBundleDisplayName": "Bluff Harbour",
        "CFBundleShortVersionString": "1.0.0", "CFBundleVersion": "2", "MinimumOSVersion": "16.0",
        "UIDeviceFamily": [1, 2], "UILaunchScreen": {"UIColorName": "LaunchBackground"},
        "CFBundleIcons": {"CFBundlePrimaryIcon": {"CFBundleIconName": "AppIcon", "CFBundleIconFiles": ["AppIcon60x60"]}},
        "CFBundleIcons~ipad": {"CFBundlePrimaryIcon": {"CFBundleIconName": "AppIcon"}},
        "CFBundleURLTypes": [{"CFBundleURLName": BUNDLE_ID, "CFBundleURLSchemes": [URL_SCHEME]}],
        "UISupportedInterfaceOrientations": ["UIInterfaceOrientationLandscapeLeft", "UIInterfaceOrientationLandscapeRight"],
        "NSAppTransportSecurity": {"NSAllowsLocalNetworking": True},
        "UIRequiresFullScreen": True,
    }
    for k, v in over.items():
        if v is None:
            info.pop(k, None)
        else:
            info[k] = v
    return info


def build_ipa(path, info=None, exe=None, extra=(), drop=(), binary_plist=True, app="BluffHarbour.app",
              web=None):
    info = good_info() if info is None else info
    exe = fake_macho() if exe is None else exe
    web = {"index.html": b"<!doctype html>", "vendor/peerjs/peerjs.min.js": b"/* peerjs */"} if web is None else web
    entries = {
        f"Payload/{app}/Info.plist": plistlib.dumps(info, fmt=plistlib.FMT_BINARY if binary_plist else plistlib.FMT_XML),
        f"Payload/{app}/BluffHarbour": exe,
        f"Payload/{app}/Assets.car": b"car",
        f"Payload/{app}/_CodeSignature/CodeResources": b"<plist/>",
        **{f"Payload/{app}/Web/{k}": v for k, v in web.items()},
    }
    for name in drop:
        entries.pop(f"Payload/{app}/{name}", None)
    for name, data in extra:
        entries[name] = data
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr(f"Payload/{app}/", b"")
        for name, data in entries.items():
            z.writestr(name, data)


def self_test():
    web = {"index.html": b"<!doctype html>", "vendor/peerjs/peerjs.min.js": b"/* peerjs */"}
    cases = [
        # (name, build kwargs, expected failing checks (substring), use web-source)
        ("good, binary plist", {}, []),
        ("good, XML plist, fat arm64", {"binary_plist": False, "exe": fat(fake_macho(), fake_macho())}, []),
        ("good, web-source matches", {"_web_source": web}, []),
        ("web-source mismatch", {"_web_source": {**web, "index.html": b"other"}}, ["Web/ matches web-source.txt"]),
        ("wrong bundle id", {"info": good_info(CFBundleIdentifier="com.example.x")}, ["CFBundleIdentifier"]),
        ("missing executable", {"drop": ["BluffHarbour"]}, ["CFBundleExecutable exists"]),
        ("MinimumOSVersion 15.0", {"info": good_info(MinimumOSVersion="15.0")}, ["MinimumOSVersion"]),
        ("no URL scheme", {"info": good_info(CFBundleURLTypes=None)}, ["CFBundleURLTypes"]),
        ("arbitrary loads", {"info": good_info(NSAppTransportSecurity={"NSAllowsArbitraryLoads": True})},
         ["NSAppTransportSecurity"]),
        ("background modes", {"info": good_info(UIBackgroundModes=["audio"])}, ["no UIBackgroundModes"]),
        ("portrait allowed", {"info": good_info(UISupportedInterfaceOrientations=["UIInterfaceOrientationPortrait"])},
         ["UISupportedInterfaceOrientations"]),
        ("no icons", {"info": good_info(**{"CFBundleIcons": None, "CFBundleIcons~ipad": None}), "drop": ["Assets.car"]},
         ["CFBundleIcons", "CFBundleIcons~ipad", "Assets.car"]),
        ("x86_64 slice", {"exe": fat(fake_macho(), fake_macho(cputype=0x01000007))}, ["every slice arm64"]),
        ("simulator build", {"exe": fake_macho(platform=7)}, ["platform iOS"]),
        ("minos 17.0", {"exe": fake_macho(minos=(17, 0))}, ["minos 16.0"]),
        ("unsigned", {"exe": fake_macho(signed=False), "drop": ["_CodeSignature/CodeResources"]}, ["code signature"]),
        ("push entitlement", {"exe": fake_macho(entitlements={"aps-environment": "development"})}, ["no entitlements"]),
        ("empty entitlements dict", {"exe": fake_macho(entitlements={})}, []),
        ("DER app groups", {"exe": fake_macho(der_entitlements=der_dict(["com.apple.security.application-groups"]))},
         ["no entitlements"]),
        ("provisioning profile", {"extra": [("Payload/BluffHarbour.app/embedded.mobileprovision", b"x")]},
         ["embedded.mobileprovision"]),
        ("app extension", {"extra": [("Payload/BluffHarbour.app/PlugIns/X.appex/Info.plist", b"x")]},
         ["no app extensions"]),
        ("__MACOSX junk", {"extra": [("__MACOSX/._Payload", b"x")]}, ["everything under Payload/"]),
        ("two apps", {"extra": [("Payload/Other.app/Info.plist", b"x")]}, ["exactly one Payload"]),
        ("no web game", {"web": {}}, ["Web/index.html", "Web/vendor/peerjs"]),
        ("not a Mach-O", {"exe": b"#!/bin/sh\necho hi\n"}, ["executable is a Mach-O"]),
    ]
    bad = 0
    with tempfile.TemporaryDirectory(prefix="check-ipa-") as tmp:
        for i, (name, kw, expect) in enumerate(cases):
            kw = dict(kw)
            ws_files = kw.pop("_web_source", None)
            ipa = os.path.join(tmp, f"case{i}.ipa")
            build_ipa(ipa, **kw)
            ws = None
            if ws_files is not None:
                ws = os.path.join(tmp, f"case{i}.txt")
                with open(ws, "w") as f:
                    f.write("[Web]\n" + "".join(f"{git_blob_id(v)} {k}\n" for k, v in web.items()))
                    f.write("[upstream-checks]\n" + f"{git_blob_id(b'x')} app/links.js\n")
                if ws_files is not web:
                    build_ipa(ipa, **kw, web=ws_files)
            rep = check_ipa(ipa, web_source=ws)
            failed = [r[1] for r in rep.failed]
            ok = all(any(e in f for f in failed) for e in expect) and (bool(expect) == bool(failed))
            unexpected = [f for f in failed if not any(e in f for e in expect)]
            ok = ok and not unexpected
            bad += not ok
            print(f"{'PASS' if ok else 'FAIL'}  self-test: {name}" + ("" if ok else f"  (expected {expect}, got {failed})"))
            if not ok:
                rep.print()
    print(f"\n{len(cases) - bad} of {len(cases)} self-test cases behaved as expected")
    return 1 if bad else 0


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("ipa", nargs="?")
    ap.add_argument("--web-source", help="web-source.txt whose [Web] blob ids the bundle's Web/ must match")
    ap.add_argument("--allow-unsigned", action="store_true", help="do not FAIL an executable without a signature")
    ap.add_argument("--self-test", action="store_true", help="check this checker on synthetic good and bad IPAs")
    a = ap.parse_args()
    if a.self_test:
        return self_test()
    if not a.ipa:
        ap.error("IPA path required (or --self-test)")
    rep = check_ipa(a.ipa, web_source=a.web_source, allow_unsigned=a.allow_unsigned)
    rep.print()
    return 1 if rep.failed else 0


if __name__ == "__main__":
    sys.exit(main())
