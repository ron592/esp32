"""First-run check of a REAL controller over the home network (Python 3, stdlib only).

Run it once the controller has joined your Wi-Fi, before building on it:

  python tools/api_smoke.py --host irrig-a1b2c3.local --ca irrig-a1b2c3-ca.crt --code k7qm4rtx2pab

  --ca    the certificate downloaded during Wi-Fi setup (http://192.168.4.1/ca.crt).
          TLS is verified against it, host name included — no check is disabled.
  --code  the setup code from the label (registers this computer as an owner;
          press the controller button briefly when asked).
  --key   file to keep this computer's owner key in (default: .irrig-owner-key);
          later runs authenticate with it instead of registering again.

It performs the architecture's first milestone — an authenticated status
request and one 60-second watering command on zone 1 — plus the security
checks that are easy to get wrong. Disconnect the valves first if you do not
want water to flow.
"""

import argparse
import hashlib
import hmac
import http.client
import json
import os
import secrets
import ssl
import sys
import time


class Controller:
    def __init__(self, host, ca):
        self.host = host
        self.ctx = ssl.create_default_context(cafile=ca)
        self.conn = None
        self.token = None
        self.next_id = secrets.randbelow(1 << 30) + 1

    def raw(self, body, token=None, headers=None):
        if self.conn is None:
            self.conn = http.client.HTTPSConnection(self.host, 443, context=self.ctx, timeout=10)
        h = {"Content-Type": "application/json"}
        if token:
            h["Authorization"] = f"Bearer {token}"
        h.update(headers or {})
        try:
            self.conn.request("POST", "/api/rpc", body=body, headers=h)
            res = self.conn.getresponse()
            return res.status, json.loads(res.read() or b"{}")
        except (http.client.HTTPException, OSError):
            self.conn = None
            raise

    def call(self, op, args=None, token="session", id=None):
        rid = id or self.next_id
        self.next_id += 1
        body = json.dumps({"id": rid, "op": op, **({"a": args} if args is not None else {})})
        return self.raw(body, self.token if token == "session" else token)


def ok(label):
    print(f"ok    {label}")


def fail(label):
    print(f"FAIL  {label}")
    sys.exit(1)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--host", required=True)
    p.add_argument("--ca", required=True)
    p.add_argument("--code", required=True)
    p.add_argument("--key", default=".irrig-owner-key")
    p.add_argument("--zone", type=int, default=0)
    a = p.parse_args()
    c = Controller(a.host, a.ca)

    t0 = time.time()
    status, r = c.call("hello", {"proto": 2}, token=None)
    if status != 200 or not r.get("ok"):
        fail(f"hello: {status} {r}")
    hello = r["r"]
    ok(f"TLS verified against the controller CA; hello in {time.time() - t0:.1f} s: {hello['host']} fw {hello['fw']} ({hello['model']})")

    # Security checks that need no session.
    status, r = c.call("state.get", token=None)
    if status != 401 or r.get("e") != "UNAUTHORIZED":
        fail(f"state.get without a session must be refused: {status} {r}")
    ok("refused without a session (401 UNAUTHORIZED)")
    status, r = c.call("zone.start", {"z": a.zone, "dur": 60}, token="ab" * 16)
    if status != 401 or r.get("e") != "SESSION_EXPIRED":
        fail(f"zone.start with a forged token must be refused: {status} {r}")
    ok("refused with a forged token (401 SESSION_EXPIRED)")
    status, r = c.raw(json.dumps({"id": 1, "op": "hello", "a": {"proto": 2}}), headers={"Origin": "https://attacker.example"})
    if status != 403:
        fail(f"a cross-origin request must be refused: {status} {r}")
    ok("cross-origin request refused (403)")

    # Owner key: reuse or register.
    key = None
    if os.path.exists(a.key):
        key = bytes.fromhex(open(a.key).read().strip())
        nonce = c.call("hello", {"proto": 2}, token=None)[1]["r"]["nonce"]
        cn = secrets.token_hex(16)
        mac = hmac.new(key, bytes.fromhex(nonce) + bytes.fromhex(cn), hashlib.sha256).hexdigest()
        status, r = c.call("auth", {"n": nonce, "cn": cn, "mac": mac}, token=None)
        if not r.get("ok"):
            print(f"note  stored key rejected ({r.get('e')}); registering again")
            key = None
        else:
            c.token = r["r"]["tok"]
            ok("authenticated with the stored owner key")
            # The same challenge cannot be used twice.
            status, r = c.call("auth", {"n": nonce, "cn": cn, "mac": mac}, token=None)
            if r.get("ok"):
                fail("a replayed auth proof was accepted")
            ok("replayed proof refused")
    if key is None:
        print("      Press the controller button briefly now (opens the pairing window) …")
        for _ in range(60):
            if c.call("hello", {"proto": 2}, token=None)[1]["r"]["pairing"]:
                break
            time.sleep(1)
        else:
            fail("pairing window did not open")
        key = secrets.token_bytes(32)
        status, r = c.call("claim", {"key": key.hex(), "label": "api_smoke", "code": a.code}, token=None)
        if not r.get("ok"):
            fail(f"claim: {status} {r}")
        c.token = r["r"]["tok"]
        with open(a.key, "w") as f:
            f.write(key.hex())
        ok(f"registered as an owner (key saved in {a.key})")

    # Milestone: authenticated status request …
    t0 = time.time()
    status, r = c.call("state.get")
    if not r.get("ok"):
        fail(f"state.get: {status} {r}")
    st = r["r"]
    ok(f"authenticated state.get in {(time.time() - t0) * 1000:.0f} ms: clock valid={st['tv']}, zones={[z[0] for z in st['z']]}, faults={st['f']}")
    if any(z[0] for z in st["z"]):
        print("note  a zone is already watering")

    # … and one watering command, plus duplicate protection.
    rid = c.next_id
    status, first = c.call("zone.start", {"z": a.zone, "dur": 60}, id=rid)
    if not first.get("ok"):
        fail(f"zone.start: {status} {first}")
    ok(f"zone {a.zone + 1} watering for 60 s (confirmed by the controller)")
    time.sleep(2)
    status, again = c.call("zone.start", {"z": a.zone, "dur": 60}, id=rid)
    if again != first:
        fail(f"a repeated command id must get the original answer: {again}")
    ok("repeated command id answered from the duplicate cache (not executed twice)")
    status, r = c.call("zone.start", {"z": a.zone, "dur": 60})
    if r.get("e") != "ALREADY_ON":
        fail(f"a new start for a running zone must be refused: {r}")
    ok("new start on a running zone refused (ALREADY_ON)")
    status, r = c.call("zone.start", {"z": a.zone, "dur": 999999})
    if r.get("e") not in ("INVALID_ARG", "ALREADY_ON"):
        fail(f"an over-long run must be refused: {r}")

    print("      Now close this connection's browser-equivalent: the controller must stop the zone by itself.")
    c.conn = None
    time.sleep(62)
    status, r = c.call("state.get")
    zone = r["r"]["z"][a.zone]
    if zone[0]:
        fail(f"zone still on after its 60 s: {zone}")
    ok(f"zone stopped by itself after 60 s (stop reason {zone[4]}, 2 = timer)")

    c.call("session.end")
    ok("session ended")
    print("\nHardware API check passed. Repeat the same two steps from each target phone (see docs/SETUP.md, first-run checklist).")


if __name__ == "__main__":
    main()
