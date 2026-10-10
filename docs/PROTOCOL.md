# Irrigation controller local network API — version 2

The contract between the app (`app/`) and the controller firmware
(`firmware/`). Version 1 was the Bluetooth LE protocol; it has been removed.
Both sides carry the version number and refuse to talk when it differs.

| Side | Files |
| --- | --- |
| App | `app/src/protocol/*`, `app/src/transport/HttpTransport.ts`, `app/src/device/ControllerClient.ts`, `app/src/device/ControllerApi.ts`, `app/src/provisioning/*` |
| Firmware | `firmware/include/protocol_ids.h`, `firmware/src/api.cpp`, `firmware/src/web.cpp`, `firmware/src/net.cpp`, `firmware/src/certs.cpp` |
| Simulated controller (demo mode, tests) | `app/src/sim/SimController.ts`, `app/src/sim/SimProvisioner.ts` |

## 1. Transport

| | |
| --- | --- |
| Where | The controller on the home network: `https://irrig-xxxxxx.local/` (mDNS), the router's DNS name if it registers DHCP host names (`irrig-xxxxxx`, `.lan`, `.home`, `.home.arpa`, `.localdomain`), or `https://<ip>/` |
| App | Served by the controller itself from the same origin (LittleFS, gzip). The API is therefore same-origin: no CORS, no mixed content, no public-to-private ("local network access") request. |
| API | `POST /api/rpc`, body = one JSON request, answer = one JSON response. `Content-Type: application/json`. Bodies are at most **4096 bytes** (`413` otherwise). |
| Session | `Authorization: Bearer <token>` (not a cookie, so no cross-site request can carry it). |
| Port 80 | Redirects to HTTPS. Nothing is served in clear on the home network. |
| TLS | TLS 1.2, ECDHE-ECDSA (P-256), certificate issued by the controller's own CA (§4.4). |
| Checks | Requests with an `Origin` other than `https://<one of the controller's names or its IP>` are refused (`403`), as is an unknown `Host`. Responses carry `Cache-Control: no-store`. |

The HTTP status mirrors the result (`200` ok, `400` bad request, `401`
unauthorized / session expired, `403` refused, `404` unknown op, `409` other
command errors, `429` locked out); the JSON body is authoritative.

## 2. Messages

Request:

```json
{ "id": 123456, "op": "zone.start", "a": { "z": 0, "dur": 600 } }
```

Response, exactly one per request:

```json
{ "id": 123456, "ok": true, "r": { … } }
{ "id": 123456, "ok": false, "e": "BUSY", "m": "optional detail" }
```

A request that cannot be read at all is answered with `id: 0`, `BAD_REQUEST`.

### Command ids, acknowledgements, duplicates

- `id` is a non-zero unsigned 32-bit number chosen by the app.
- The app treats a command as done **only** when the matching `ok: true`
  response arrives. The UI shows "pending" until then and never shows an
  optimistic result.
- Within one session the controller remembers its 6 most recent responses
  (up to 640 bytes each). A request whose `id` it already answered in this
  session is **not executed again**; the stored response is returned. Larger
  responses are plain reads and are simply executed again.
- The duplicate cache belongs to the session: it ends with the session.

### Timeouts and retries (app side)

| Kind | Timeout | Retries (same `id`, same session) |
| --- | --- | --- |
| Reads, `time.set`, `sched.*`, `auto.put`, `zone.name`, `valve.pulse` | 6 s | 1 |
| `zone.stop`, `stop.all` | 4 s | 2 |
| `zone.start`, `claim`, `auth`, `factory.reset` | 6 s | 0 |
| Status poll (`state.get`) | 4 s | 0 |

- A retry re-sends the same `id` with the same token, so it can never start
  watering twice.
- No answer → the outcome is **unknown** (`TIMEOUT` / `UNREACHABLE`): the
  app says so and reads `state.get` instead of guessing.
- **Commands are never replayed.** After a lost connection, a controller
  restart or an expired session the app authenticates again, syncs the clock
  and reads the controller's actual state; a refused or unanswered command
  stays flagged for the user and is not sent again.

### Live status

The app polls `state.get` every **2 s** while the page is visible and stops
while it is hidden (it reads at once when the page returns). TLS connections
stay open between polls, so a poll is one small request on an existing
connection.

- 2 polls in a row without an answer → the controller counts as
  **unreachable**: the app shows "reconnecting", greys the data and marks it
  "not current"; zone buttons are disabled. This is never presented as
  "watering stopped".
- It then retries with back-off (1, 2, 4, 8, 15, 30, 30, 30, 30 s, each with
  its own timeout — about 4–5 minutes in all) and finally shows "not
  connected" with the time of the last data and a Connect button.
- `SESSION_EXPIRED` on a poll (controller restarted, or session timed out) →
  silent re-authentication and a full re-read.

Polling was chosen over WebSocket/SSE: it keeps no long-lived per-client
state on the ESP32 (each TLS connection already costs ~40 KB of RAM), it
survives router restarts and phone sleep without special handling, and every
answer is a complete state, so nothing can be missed between updates.

### Error codes

| Code | Meaning |
| --- | --- |
| `BAD_REQUEST` | Not valid JSON, `id` / `op` missing, wrong `Origin` / `Host` |
| `TOO_LARGE` | Body over 4096 bytes |
| `UNSUPPORTED_VERSION` | `hello` with a version the controller does not speak (`m` = its version) |
| `UNKNOWN_OP` | Unknown command |
| `UNAUTHORIZED` | Command needs a session; no token was sent |
| `SESSION_EXPIRED` | The token is unknown or expired (also after every controller restart) |
| `AUTH_FAILED` | Wrong owner key, wrong setup code or wrong claim token |
| `BAD_CHALLENGE` | The `auth` challenge is unknown, used or older than 30 s — ask `hello` again. Not counted as a failed attempt. |
| `LOCKED_OUT` | Too many failed attempts (§4.3); `m` = seconds left |
| `PAIRING_CLOSED` | `claim` outside the pairing window |
| `OWNERS_FULL` | All 4 owner slots are used |
| `INVALID_ARG` | Missing, mistyped or out-of-range argument |
| `BUSY` | Starting this zone would exceed the hardware's valve concurrency; `valve.pulse` while a zone is watering |
| `ALREADY_ON` | The zone is already watering |
| `CONFLICT` | The schedule overlaps another one (`m` = id of the other schedule) |
| `FULL` | No free schedule slot |
| `NOT_FOUND` | Schedule id does not exist |
| `UNSUPPORTED` | Feature not present on this hardware (e.g. automation without sensors) |

Local codes raised by the app when there is no answer: `TIMEOUT`,
`UNREACHABLE` (both: outcome unknown), `NOT_CONNECTED` (not sent), `PROTOCOL`.

## 3. Commands

Durations are seconds. Zone and sensor numbers are zero-based indexes. Only
`hello`, `claim` and `auth` work without a session.

### `hello`

`a`: `{ "proto": 2 }`

`r`: `{ "proto": 2, "fw": "2.0.0", "model": "esp32-c3", "dev": "A1B2C3", "host": "irrig-a1b2c3", "claimed": true, "pairing": false, "nonce": "<32 hex>" }`

`dev` is the stable controller id (from the MAC). The app refuses to continue
when it expected a different saved controller (`WRONG_DEVICE`). `nonce` is a
one-time challenge for `auth` (valid 30 s; the controller keeps the last 8).

### `claim` — register a phone (pairing window)

`a`: `{ "key": "<64 hex>", "label": "Pixel 8", "code": "<setup code or claim token>" }` → `r`: `{ "tok": "<32 hex>", "ttl": 1800 }`

Accepted only while the pairing window is open **and** `code` is either the
controller's setup code (spaces/dashes ignored, case-insensitive) or the
one-time claim token handed out by Wi-Fi setup. Stores the owner key (up to
4), closes the window, starts a session. Wrong codes count towards the lockout.

### `auth` — every session

`a`: `{ "n": "<nonce from hello>", "cn": "<32 hex client nonce>", "mac": "<64 hex>" }` → `r`: `{ "tok", "ttl" }`

```
mac = HMAC-SHA256(ownerKey, nonce ‖ clientNonce)
```

The key itself is never sent again; a recorded proof is useless because each
challenge works once.

### `session.end`

Ends the current session (the app calls it on "Disconnect").

### `net.get`

`r`: `{ "ssid": "HomeNet", "rssi": -58, "ip": "192.168.1.57", "host": "irrig-a1b2c3", "ca": "<sha256 hex of the CA>", "exp": 1823000000, "ts": 2 }`

`exp` is the server certificate's expiry; `ts` the clock source (0 none,
1 phone, 2 network time, 3 RTC module).

### `cfg.get`

```json
{
  "zones": [{ "n": "ערוגות ורדים" }, { "n": "" }],
  "sensors": [{ "k": "soil", "u": "%", "n": "", "z": 0 }],
  "caps": { "mc": 1, "ms": 8, "mr": 3600, "auto": true },
  "pulse": 20
}
```

`caps`: `mc` max zones open at once, `ms` schedule slots, `mr` hard limit of
one run in seconds, `auto` sensor automation available.

`pulse` is only present on hardware with the latching valve driver (an open
and a close output per valve): the pulse length in milliseconds, or 0 for
continuous drive. See `valve.pulse`.

### `state.get`

`r` (also the answer of every valve and clock command):

```json
{
  "t": 1791108000, "tv": 1, "off": 180, "up": 5321,
  "z": [[1, 540, 1, 600, 0], [0, 0, 0, 0, 2]],
  "s": [[0, 423, 2]],
  "a": [1, 0],
  "nx": [3, 1791180000],
  "f": [],
  "rev": [4, 1, 2]
}
```

| Field | Meaning |
| --- | --- |
| `t`, `tv` | Controller clock (UTC epoch s) and whether it is valid (`t` = 0 when not) |
| `off` | UTC offset currently applied, minutes |
| `up` | Uptime, seconds (a smaller value than before means the controller restarted) |
| `z[i]` | `[on, remaining s, source, total s, last stop reason]` |
| `s[i]` | `[status, value × 10, seconds since last valid sample]` |
| `a[i]` | Automation status of zone *i* |
| `nx` | Next scheduled run `[schedule id, UTC epoch]`, or `null` (none, or clock invalid) |
| `f` | Active faults. `"TIME"` = clock invalid, schedules suspended |
| `rev` | Change counters `[schedules, automation, config]` — lets a phone notice changes made by another phone |

Source: 0 none, 1 manual, 2 schedule, 3 automation.
Stop reason: 0 none, 1 manual stop, 2 timer done, 3 moisture threshold reached, 4 automation max duration, 5 sensor fault, 6 stop-all.
Sensor status: 0 ok, 1 invalid reading, 2 stale.
Automation status: 0 off, 1 monitoring, 2 watering, 3 waiting for the minimum interval, 4 suspended (sensor fault).

The valve state is the controller's *output* state; there is no position
feedback from the valve itself.

### `zone.start` / `zone.stop` / `stop.all`

- `zone.start` `a`: `{ "z": 0, "dur": 600 }` → state. Errors: `INVALID_ARG` (zone, or `dur` outside 1…`mr`), `ALREADY_ON`, `BUSY`.
- `zone.stop` `a`: `{ "z": 0 }` → state. Idempotent. Also holds automation for that zone off for its minimum interval.
- `stop.all` → state. Idempotent. Stops every zone and holds automation off for the minimum interval.

### `time.set`

`a`: `{ "t": 1791108000, "off": 180, "tr": [[1792890000, 120], [1806195600, 180]] }` → state.

`t` UTC epoch seconds, `off` current UTC offset in minutes, `tr` up to 8
upcoming offset changes `[UTC epoch, new offset]`. See §6.

### `sched.list` / `sched.put` / `sched.del`

```json
{ "id": 3, "en": 1, "z": 0, "d": 127, "h": 6, "m": 30, "dur": 1200, "n": "השקיית בוקר" }
```

`d` is a weekday mask (bit 0 = Sunday … bit 6 = Saturday); `h`/`m` are local
wall-clock time; `n` is at most 40 bytes of UTF-8.

- `sched.list` → `{ "items": [ … ] }`
- `sched.put` `a`: `{ "s": { … } }` with `id` 0 to create → `{ "id": 3 }`. Errors: `INVALID_ARG`, `NOT_FOUND`, `FULL`, `CONFLICT`.
- `sched.del` `a`: `{ "id": 3 }`. Deleting a missing schedule succeeds.

### `auto.list` / `auto.put`

```json
{ "z": 0, "en": 1, "s": 0, "lo": 30, "hi": 45, "max": 900, "gap": 3600 }
```

Validation: `hi − lo ≥ 5`, `60 ≤ max ≤ mr`, `300 ≤ gap ≤ 604800`.
`auto.list` → `{ "items": [ … ] }` (empty without sensors); `auto.put` `a`: `{ "r": { … } }`.

### `zone.name`

`a`: `{ "z": 0, "n": "עצי פרי" }` (≤ 40 bytes UTF-8, stored on the controller).

### `valve.pulse`

`a`: `{ "ms": 60 }` — how the latching valve driver drives its outputs. Stored
on the controller; counts as a configuration change (`rev[2]`).

- `ms` 20 to 100 in steps of 10: opening is one pulse of that length on the
  zone's open output, closing one pulse of the same length on its close output.
- `ms` 0, continuous (meant for testing only): the open output stays active,
  supplying constant current, for as long as the zone waters. When the zone
  stops it is switched off and a 100 ms pulse is sent on the close output.

Errors: `INVALID_ARG` (any other value), `BUSY` (a zone is watering),
`UNSUPPORTED` (hardware with the "held" driver, which has no `pulse` in
`cfg.get`).

### `factory.reset`

Closes all valves, answers, then erases owners, schedules, automation and
names and restarts. **Wi-Fi settings, the certificates and the setup code
stay**: a network reset needs the button (§4.5).

## 4. Security

The complete model, including what is *not* protected, is in
[`SECURITY.md`](SECURITY.md). The rules the code enforces:

### 4.1 Ownership

A phone becomes an owner with `claim`, which needs **both**:

1. the **pairing window** — opened by a short button press (10 min), by
   power-up while the controller has no owner (5 min), or by a successful
   Wi-Fi setup (30 min); and
2. **proof of physical access** — the 12-character setup code printed on the
   controller, or the one-time claim token that Wi-Fi setup hands to the phone
   that ran it (single use, 30 min).

The app generates a random 32-byte owner key per controller and keeps it in
`localStorage` **of the controller's origin**. A different address (host name
vs. IP) is a different origin with its own storage (§ SETUP.md, "address changes").

### 4.2 Sessions

- 16-byte random token, sent as `Authorization: Bearer`.
- Expires after **30 minutes** without use and **12 hours** after creation.
- At most 6 sessions; the least recently used one is dropped for a new one.
- Kept in RAM only: every controller restart ends all sessions.

### 4.3 Rate limiting

- Per client address: 5 failed `auth`/`claim` attempts → locked out for
  60 s; each further lockout of that address doubles, up to 15 minutes.
- Across all addresses: 30 failures within 10 minutes pause `auth`/`claim`
  for everyone for 5 minutes (this lets an attacker on the LAN delay owners;
  it does not let them in).
- A stale challenge (`BAD_CHALLENGE`) is not a failure.

### 4.4 Certificates

See `firmware/src/certs.h`. Per-device CA (ECDSA P-256), created on the
controller, private key never leaves it. Name-constrained to the controller's
names and to 10/8, 172.16/12, 192.168/16. Server certificate: SANs for all the
names in §1 plus the current IPv4 address, EKU serverAuth, 397 days validity,
reissued automatically when the address changes or 60 days before expiry.

### 4.5 Physical actions (button, BOOT on the dev kits)

| Action | Effect |
| --- | --- |
| Short press (< 2 s) | Open the pairing window for 10 min · in setup mode: close the setup network |
| Hold 5 s | Wi-Fi setup mode (temporary access point, 15 min) |
| Hold 15 s | Full reset: Wi-Fi, certificates (phones must reinstall), owners, schedules, settings. The setup code stays. |
| Power-up with no saved Wi-Fi | Wi-Fi setup mode (15 min) |

## 5. Wi-Fi setup (provisioning)

The setup mode uses ESP-IDF's **Wi-Fi provisioning manager** (SoftAP
transport, protocomm **Security 1**), unmodified, from the Arduino-ESP32
2.0.17 SDK:

- Access point `Irrig-Setup-XXXXXX`, **WPA2**, password = setup code.
- Session: X25519 key exchange; the shared key is XOR-ed with SHA-256 of the
  proof of possession (= setup code); AES-256-CTR; both sides prove the key.
  A wrong code fails the handshake on both sides.
- Endpoints (HTTP POST on `http://192.168.4.1`, protobuf bodies): `proto-ver`
  (plain JSON: `{"irrig":{"ver":"2","cap":["setup"]},"prov":{…}}`),
  `prov-session`, `prov-scan` (the **controller** scans; the browser cannot),
  `prov-config` (set / apply / status, with `AuthError` / `NetworkNotFound`
  on failure; the controller then accepts corrected credentials), and the
  custom endpoint below. Field numbers were checked against the compiled
  protobuf descriptors of that SDK.
- `GET /ca.crt` serves the CA certificate (DER, `application/x-x509-ca-cert`).

Custom endpoint `irrig-setup` (JSON inside the encrypted session):

| `op` | Answer |
| --- | --- |
| `info` | `{ dev, host, fw, model, claimed, lastIp }` |
| `finish` (with `t`, `off`, `tr` as in `time.set`, after the controller joined) | `{ dev, host, ip, tok, ca, ttl }`: sets the clock, issues the server certificate for the new address, opens the pairing window (30 min) and returns the one-time claim token and the CA fingerprint |
| `close` | Closes the setup network 3 s later |

The home network's password crosses the setup network only inside the
Security 1 session, is stored only in the ESP32's Wi-Fi storage, never in the
browser, and is never logged.

Only WPA2-Personal and WPA3-Personal networks are offered; the controller also
refuses to associate with anything weaker (`threshold.authmode = WPA2_PSK`,
PMF capable). 2.4 GHz only (ESP32 radio).

## 6. Controller behaviour the app relies on

### Valves and limits

- Every valve output is switched OFF at start-up, before anything else runs.
  With the latching driver each valve also gets a close pulse (of the stored
  length) as soon as the settings are loaded.
- Every run has an end time held by the controller. It closes the valve itself
  when the time is up — phone connected or not, browser open or not, router up
  or not.
- No run can exceed `mr` (default 3600 s), whatever started it.
- At most `mc` zones are open at once.
- A watchdog restarts the controller if its main loop stops; restart = valves OFF.

### Wi-Fi

- Reconnects to the home router by itself with back-off 1, 2, 4 … 60 s,
  forever. Watering, schedules and automation do not depend on it.
- mDNS host `irrig-xxxxxx.local` with service `_https._tcp`; the same name is
  sent to the router as DHCP host name.

### Clock, time zone, restart

- Time sources: DS3231 module (if fitted) at boot; **network time (SNTP)** when
  the router has internet; the **phone** on every session (`time.set`) and at
  the end of Wi-Fi setup. None of them is required for watering.
- The controller has no time-zone database. Schedules are local wall-clock
  times; the controller applies `off` and switches to each `tr` entry when its
  moment arrives, so daylight-saving changes happen without the phone. The app
  sends about two years of changes; each session refreshes them. Network time
  sets UTC only and keeps the stored offsets.
- A schedule time skipped by a spring-forward jump does not run that day; a
  time repeated by a fall-back jump runs once.
- Without a valid clock (`tv` = 0, fault `TIME`) **scheduled watering is
  suspended**; missed runs are not made up. After a restart without an RTC
  module, the clock is valid again as soon as network time or a phone provides it.
- The last phone that connected defines the time zone.

### Schedules and automation

Unchanged from version 1: a schedule fires within 120 s after its start time,
once per day; a busy zone or exhausted concurrency skips (does not queue) the
run; `sched.put` rejects an enabled schedule that would overlap the same zone
or need more than `mc` zones (`CONFLICT`). Automation starts at or below `lo`,
stops at `hi` or after `max`, waits `gap` after a cycle, a manual stop or a
restart, and stops / suspends on an invalid (out of the plausible raw window)
or stale (no valid sample for 60 s) sensor. Automation never stops a manual or
scheduled run.

## 7. Versioning

- `PROTOCOL_VERSION` is a single integer, sent in `hello` in both directions.
- Additive changes (new optional fields, new commands answered with
  `UNKNOWN_OP` by older firmware) keep the version.
- Anything that changes the meaning of an existing field or command increments it.
