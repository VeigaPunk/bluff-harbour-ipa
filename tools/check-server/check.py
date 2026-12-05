#!/usr/bin/env python3
"""Checks a build of App/Sources/LocalServer.swift (built by tools/check-server.sh) over real
sockets: every bundled file byte for byte, ranges, ETag revalidation, keep-alive and pipelining, the refusals
(traversal, backslash, NUL, symlinks out of Web/, methods, the 16 KiB header cap), stalled and vanishing clients, the
idle timeout and descriptor leaks.

Usage: check.py SERVER_BINARY WEB_DIR   (WEB_DIR: a copy of Web/ that may hold the test symlinks below)
"""
import os
import re
import socket
import subprocess
import sys
import threading
import time

SERVER, WEB = sys.argv[1], sys.argv[2]
ASSETS = sorted(os.path.relpath(os.path.join(d, f), WEB) for d, _, fs in os.walk(WEB) for f in fs
                if not os.path.islink(os.path.join(d, f)))
OGG = "assets-src/music/chill-ol-fan.ogg"
MP3 = "assets-src/audio/shanty-loop.mp3"
failures = 0


def check(name, ok, detail=""):
    global failures
    print(f"{'PASS' if ok else 'FAIL'}  {name}{': ' + str(detail) if detail != '' else ''}", flush=True)
    failures += 0 if ok else 1


def data(path):
    with open(os.path.join(WEB, path), "rb") as f:
        return f.read()


def get(path, extra=""):
    return f"GET /{path} HTTP/1.1\r\nHost: 127.0.0.1\r\n{extra}\r\n".encode()


def connect(**opts):
    s = socket.socket()
    if "rcvbuf" in opts:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, opts["rcvbuf"])
    s.settimeout(15)
    s.connect(("127.0.0.1", port))
    return s


def response(s, buf=b"", head_only=False):
    """One response: (status, headers, body, bytes after it)."""
    while b"\r\n\r\n" not in buf:
        chunk = s.recv(65536)
        if not chunk:
            raise EOFError("closed before the head")
        buf += chunk
    head, buf = buf.split(b"\r\n\r\n", 1)
    lines = head.decode().split("\r\n")
    status = int(lines[0].split()[1])
    headers = {k.strip().lower(): v.strip() for k, v in (line.split(":", 1) for line in lines[1:])}
    length = 0 if head_only or status == 304 else int(headers.get("content-length", 0))
    while len(buf) < length:
        chunk = s.recv(65536)
        if not chunk:
            raise EOFError("closed mid-body")
        buf += chunk
    return status, headers, buf[:length], buf[length:]


def once(raw, head_only=False):
    s = connect()
    try:
        s.sendall(raw)
        return response(s, head_only=head_only)[:3]
    finally:
        s.close()


def fds():
    return len(os.listdir(f"/proc/{server.pid}/fd"))


def threads():
    with open(f"/proc/{server.pid}/status") as f:
        return int(re.search(r"^Threads:\s+(\d+)", f.read(), re.M).group(1))


server = subprocess.Popen([SERVER, WEB], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
ready = server.stdout.readline()
if not ready.startswith("READY "):
    sys.exit(f"the server did not start: {ready!r} {server.stderr.read()}")
port = int(ready.split()[1])
log = []
threading.Thread(target=lambda: log.extend(server.stderr), daemon=True).start()
base_fds = fds()

# Every file, intact, over one keep-alive connection; then again with its ETag: 304 and no body.
s = connect()
bad, etags = [], {}
for path in ASSETS:
    s.sendall(get(path))
    status, headers, body, rest = response(s)
    etags[path] = headers.get("etag")
    if status != 200 or body != data(path) or rest or headers.get("connection") != "keep-alive":
        bad.append(path)
check(f"{len(ASSETS)} files byte-identical over one keep-alive connection", not bad, bad)
bad = []
for path in ASSETS:
    s.sendall(get(path, f"If-None-Match: {etags[path]}\r\n"))
    status, headers, body, rest = response(s)
    if status != 304 or body or headers.get("etag") != etags[path] or headers.get("cache-control") != "no-cache":
        bad.append(path)
check("If-None-Match with the ETag: 304 for every file", not bad, bad)
s.close()
check("ETags differ between files", len(set(etags.values())) == len(ASSETS))

status, headers, body = once(get("client.js", 'If-None-Match: "other", W/' + etags["client.js"] + "\r\n"))
check("If-None-Match list with a weak match: 304", status == 304 and not body)
status, _, body = once(get("client.js", 'If-None-Match: "other"\r\n'))
check("If-None-Match without a match: 200 and the file", status == 200 and body == data("client.js"))

full = data(OGG)
s = connect()
for spec, part in [("0-", slice(0, None)), ("100000-199999", slice(100000, 200000)), ("-1000", slice(-1000, None)),
                   ("343000-999999", slice(343000, None)), ("5-5", slice(5, 6))]:
    s.sendall(get(OGG, f"Range: bytes={spec}\r\n"))
    status, headers, body, _ = response(s)
    check(f"Range bytes={spec}", status == 206 and body == full[part], f"{status} {headers.get('content-range')}")
s.sendall(get(OGG, f"Range: bytes=0-99\r\nIf-Range: {etags[OGG]}\r\n"))
status, _, body, _ = response(s)
check("If-Range with the ETag: the range", status == 206 and body == full[:100])
s.sendall(get(OGG, 'Range: bytes=0-99\r\nIf-Range: "stale"\r\n'))
status, _, body, _ = response(s)
check("If-Range with another ETag: the whole file", status == 200 and body == full)
s.close()

# Refusals.
for name, raw, want in [
    ("..", get("../Web/index.html"), 404),
    ("%2e%2e", get("%2e%2e/%2e%2e/etc/passwd"), 404),
    ("..%2F", get("src/..%2Fclient.js"), 404),
    ("backslash", get("src%5Cnet.js"), 404),
    ("NUL", get("index.html%00.js"), 404),
    ("symlinked directory out of Web/", get("escape/hostname"), 404),
    ("symlinked file out of Web/", get("host.txt"), 404),
    ("a directory", get("src"), 404),
    ("absolute-form target", b"GET http://example.com/index.html HTTP/1.1\r\n\r\n", 404),
    ("POST", b"POST /index.html HTTP/1.1\r\nContent-Length: 5\r\n\r\nhello", 405),
    ("PUT", b"PUT /index.html HTTP/1.1\r\n\r\n", 405),
    ("OPTIONS", b"OPTIONS * HTTP/1.1\r\n\r\n", 405),
    ("17 KiB header", b"GET /index.html HTTP/1.1\r\nX-Pad: " + b"a" * (17 * 1024) + b"\r\n\r\n", 431),
    ("17 KiB without an end", b"GET /index.html HTTP/1.1\r\nX-Pad: " + b"a" * (17 * 1024), 431),
    ("not HTTP", b"garbage\r\n\r\n", 400),
    ("range past the end", get(MP3, "Range: bytes=600000-\r\n"), 416),
]:
    status, _, _ = once(raw)
    check(f"refused: {name}", status == want, status)
status, _, body = once(get("inside.html"))
check("symlink that stays inside Web/: served", status == 200 and body == data("index.html"))
status, _, body = once(get("index.html", "X-Pad: " + "a" * (15 * 1024) + "\r\n"))
check("15 KiB header: served", status == 200 and body == data("index.html"))
status, headers, body = once(b"HEAD /client.js HTTP/1.1\r\n\r\n", head_only=True)
check("HEAD: head only", status == 200 and int(headers["content-length"]) == len(data("client.js")))
s = connect()
s.sendall(b"POST /index.html HTTP/1.1\r\nContent-Length: 5\r\n\r\nhello")
status, headers, _, _ = response(s)
check("405 closes the connection", headers.get("connection") == "close" and s.recv(1) == b"")
s.close()
s = connect()
s.sendall(get("missing.js"))
status, _, _, _ = response(s)
s.sendall(get("index.html"))
status2, _, body, _ = response(s)
check("404 keeps the connection", status == 404 and status2 == 200 and body == data("index.html"))
s.close()
for name, raw in [("Connection: close", get("index.html", "Connection: close\r\n")),
                  ("HTTP/1.0", b"GET /index.html HTTP/1.0\r\n\r\n")]:
    s = connect()
    s.sendall(raw)
    _, headers, body, _ = response(s)
    check(f"{name}: closed after the response", headers.get("connection") == "close" and s.recv(1) == b"")
    s.close()

# Pipelined requests, and a head that arrives one byte at a time.
s = connect()
s.sendall(get("index.html") + b"HEAD /style.css HTTP/1.1\r\n\r\n" + get("client.js"))
st1, _, b1, rest = response(s)
st2, _, _, rest = response(s, rest, head_only=True)
st3, _, b3, rest = response(s, rest)
check("pipelined GET, HEAD, GET", (st1, st2, st3) == (200, 200, 200) and b1 == data("index.html")
      and b3 == data("client.js") and not rest)
s.close()
s = connect()
for byte in get("logic.js"):
    s.send(bytes([byte]))
    time.sleep(0.0005)
status, _, body, _ = response(s)
check("head sent one byte at a time", status == 200 and body == data("logic.js"))
s.close()

# A slow reader with a small receive buffer gets every byte.
s = connect(rcvbuf=4096)
s.sendall(get(MP3))
got = b""
while b"\r\n\r\n" not in got or len(got.split(b"\r\n\r\n", 1)[1]) < len(data(MP3)):
    chunk = s.recv(2048)
    if not chunk:
        break
    got += chunk
    time.sleep(0.0002)
check("slow reader gets the whole file", got.split(b"\r\n\r\n", 1)[1] == data(MP3))
s.close()

# Clients that reset the connection mid-body.
for _ in range(20):
    s = connect()
    s.sendall(get(OGG))
    s.recv(1000)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, b"\x01\x00\x00\x00\x00\x00\x00\x00")
    s.close()
time.sleep(0.3)
status, _, body = once(get("index.html"))
check("serving after 20 resets mid-body", status == 200 and body == data("index.html"))

# 200 clients that send half a head and stall: a real page load still goes through at once, on a handful of threads.
stalled = []
for _ in range(200):
    s = connect()
    s.sendall(b"GET /index.html HTTP/1.1\r\nHost: 127.0.0.1\r\n")
    stalled.append(s)
time.sleep(0.5)
t0 = time.perf_counter()
s = connect()
bad = []
for path in ASSETS:
    s.sendall(get(path))
    status, _, body, _ = response(s)
    if status != 200 or body != data(path):
        bad.append(path)
s.close()
elapsed = time.perf_counter() - t0
check("every file while 200 clients stall", not bad and elapsed < 2, f"{elapsed * 1000:.0f} ms")
check("connections capped while they stall", fds() <= base_fds + 66, f"{fds()} descriptors")
check("no thread per connection", threads() <= 8, f"{threads()} threads")
for s in stalled:
    s.close()

# Idle connections close after 10 s; nothing leaks after many connections.
idle = connect()
time.sleep(11)
idle.settimeout(2)
try:
    closed = idle.recv(1) == b""
except OSError:
    closed = False
check("idle connection closed after 10 s", closed)
idle.close()
for _ in range(500):
    s = connect()
    s.sendall(get("index.html", "Connection: close\r\n"))
    while s.recv(65536):
        pass
    s.close()
time.sleep(0.3)
check("no descriptor leak", fds() <= base_fds + 1, f"{fds()} now, {base_fds} at start")

server.terminate()
server.wait()
time.sleep(0.1)
check("no crash or sanitizer report", server.returncode == -15 and not any("Sanitizer" in line for line in log),
      server.returncode)
notices = [line for line in log if not line.startswith("[shell] http: listening")]
check("quiet: refusals only in the log", all(re.search(r"-> (4\d\d)\b", line) for line in notices),
      "".join(line for line in notices if not re.search(r"-> (4\d\d)\b", line))[:500])
sys.exit(1 if failures else 0)
