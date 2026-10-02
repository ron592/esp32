# Irrigation controller BLE protocol — version 1

This is the contract between the app (`app/`) and the controller firmware
(`firmware/`). No earlier protocol or firmware existed in this project, so this
is the first version. Both sides carry the version number and refuse to talk
when it differs.

Reference implementations:

| Side | Files |
| --- | --- |
| App | `app/src/protocol/*`, `app/src/device/ControllerClient.ts`, `app/src/device/ControllerApi.ts` |
| Firmware | `firmware/include/protocol_ids.h`, `firmware/src/ble_link.cpp`, `firmware/src/api.cpp` |
| Simulated controller (demo mode, tests) | `app/src/sim/SimController.ts` |

## 1. GATT layout

| Item | UUID | Properties |
| --- | --- | --- |
| Service | `8f1d0001-7a4c-4e2b-9b6d-2c5a1e3f4a50` | advertised; the app's device chooser filters on it |
| RX (app → controller) | `8f1d0002-7a4c-4e2b-9b6d-2c5a1e3f4a50` | Write (with response) |
| TX (controller → app) | `8f1d0003-7a4c-4e2b-9b6d-2c5a1e3f4a50` | Notify |

The controller advertises as `Irrig-XXXX` (last two bytes of its MAC address)
and accepts **one connection at a time**. It resumes advertising when the phone
disconnects.

## 2. Framing and chunking

One BLE write or notification carries one **frame**. A message (UTF-8 JSON) is
split into as many frames as needed.

```
byte 0   message sequence number (per direction, wraps at 255)
byte 1   chunk index, starting at 0
byte 2   flags: bit 0 = last chunk of the message
byte 3…  payload
```

Rules:

- A frame with index 0 always starts a new message and discards any unfinished one.
- An out-of-order index or a different sequence number discards the unfinished message.
- A message is at most **4096 bytes**; anything longer is discarded.
- A discarded request gets no answer; the app's timeout handles it.

Frame sizes:

- The app starts with 20-byte frames (safe for the minimum ATT MTU of 23).
- The `hello` answer carries the MTU negotiated on the controller side; from
  then on the app writes frames of `min(mtu − 3, 180)` bytes.
- The controller sends notifications of `min(mtu − 3, 244)` bytes.

## 3. Messages

Request (app → controller):

```json
{ "id": 123456, "op": "zone.start", "a": { "z": 0, "dur": 600 } }
```

Response (controller → app), exactly one per request:

```json
{ "id": 123456, "ok": true, "r": { … } }
{ "id": 123456, "ok": false, "e": "BUSY", "m": "optional detail" }
```

Event (controller → app, unsolicited, only after authorization):

```json
{ "ev": "state", "d": { …state… } }
```

### Command ids, acknowledgements, duplicates

- `id` is a non-zero unsigned 32-bit number chosen by the app, unique within a connection.
- The app treats a command as done **only** when the matching `ok: true` response arrives.
- The controller remembers its most recent responses per connection (6 in the
  firmware). A request whose `id` it has already answered is **not executed
  again**; the stored response is sent again. (Responses larger than 640 bytes
  are plain reads and are simply executed again.)
- The duplicate cache is cleared on every new connection.

### Timeouts and retries (app side)

| Kind | Timeout | Retries (same `id`) |
| --- | --- | --- |
| Reads, `time.set`, `sched.*`, `auto.put`, `zone.name`, `claim` | 6 s | 1 |
| `zone.stop`, `stop.all` | 4 s | 2 |
| `zone.start`, `auth`, `factory.reset` | 6 s | 0 |

- A retry re-sends the same `id`, so it can never start watering twice.
- When no answer arrives the outcome is **unknown**: the app shows that, and
  reads `state.get` instead of guessing.
- When the link drops, every pending command fails with "outcome unknown". After
  reconnecting the app authenticates, syncs the clock and reads the controller's
  actual state. **Commands are never replayed across connections.**

### Error codes

| Code | Meaning |
| --- | --- |
| `BAD_REQUEST` | Not valid JSON, or `id` / `op` missing (answered with `id: 0`) |
| `UNSUPPORTED_VERSION` | `hello` with a protocol version the controller does not speak (`m` = its version) |
| `UNKNOWN_OP` | Unknown command |
| `UNAUTHORIZED` | Command needs an authorized session |
| `AUTH_FAILED` | Proof does not match any owner key |
| `LOCKED_OUT` | 5 failed `auth` attempts; refused for 60 s |
| `PAIRING_CLOSED` | `claim` outside the pairing window |
| `OWNERS_FULL` | All 4 owner slots are used |
| `INVALID_ARG` | Missing, mistyped or out-of-range argument |
| `BUSY` | Starting this zone would exceed the hardware's valve concurrency |
| `ALREADY_ON` | The zone is already watering |
| `CONFLICT` | The schedule overlaps another one (`m` = id of the other schedule) |
| `FULL` | No free schedule slot |
| `NOT_FOUND` | Schedule id does not exist |
| `UNSUPPORTED` | Feature not present on this hardware (e.g. automation without sensors) |

## 4. Ownership and authorization

Without an authorized session only `hello`, `claim` and `auth` are accepted.

**Claiming (once per phone).** A controller accepts a new owner only while its
*pairing window* is open:

- for 120 s after a short press on the pairing button, or
- for 300 s after power-up while it has no owner at all.

The app generates a random 32-byte owner key and sends it with `claim`. The
controller stores it (up to 4 owners) and closes the window. Holding the
button for 10 s — or the owner command `factory.reset` — erases all owners,
schedules and settings.

**Authenticating (every connection).** `hello` returns a fresh random 16-byte
`nonce`. The app answers with `auth`:

```
mac = HMAC-SHA256(ownerKey, nonce ‖ clientNonce)
```

The key itself is never sent again, and a recorded `auth` is useless on the next
connection because the nonce changes.

Limits to be aware of:

- The owner key crosses the air once, during `claim`. Someone sniffing BLE at
  that moment, within range, could capture it. For link-level confidentiality
  set `BLE_REQUIRE_ENCRYPTION 1` in `firmware/include/config.h` (bonded,
  encrypted link with a passkey). That option compiles but has **not** been
  exercised on hardware yet.
- The app keeps the owner key in the browser's `localStorage`. Clearing site
  data means pairing again with the button.

## 5. Commands

Durations are seconds. Zone and sensor numbers are zero-based indexes.

### `hello` (no authorization)

`a`: `{ "proto": 1 }`

`r`: `{ "proto": 1, "fw": "1.0.0", "model": "esp32-c3", "dev": "A1B2C3", "claimed": true, "pairing": false, "nonce": "<32 hex>", "mtu": 247 }`

`dev` is the stable controller id (from the MAC). The app refuses to continue
when it expected a different saved controller.

### `claim` (no authorization, pairing window)

`a`: `{ "key": "<64 hex>", "label": "Pixel 8" }` → authorizes the session.
Sending a key that is already stored succeeds without a pairing window.

### `auth` (no authorization)

`a`: `{ "cn": "<32 hex client nonce>", "mac": "<64 hex>" }` → authorizes the session.

### `cfg.get`

`r`:

```json
{
  "zones": [{ "n": "ערוגות ורדים" }, { "n": "" }],
  "sensors": [{ "k": "soil", "u": "%", "n": "", "z": 0 }],
  "caps": { "mc": 1, "ms": 8, "mr": 3600, "auto": true }
}
```

`caps`: `mc` max zones open at once, `ms` schedule slots, `mr` hard limit of one
run in seconds, `auto` sensor automation available. The app only shows what the
hardware reports (no sensors → no sensor card, no automation settings).

### `state.get`

`r` (also the payload of the `state` event and of every valve / clock command):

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
| `up` | Uptime, seconds |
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

The controller pushes a `state` event whenever something meaningful changes and
at least every 10 s as a heartbeat. The valve state is the controller's *output*
state; there is no position feedback from the valve itself.

### `zone.start`

`a`: `{ "z": 0, "dur": 600 }` → `r`: state.
Errors: `INVALID_ARG` (zone, or `dur` outside 1…`mr`), `ALREADY_ON`, `BUSY`.

### `zone.stop`

`a`: `{ "z": 0 }` → `r`: state. Idempotent. Also holds automation for that zone
off for its minimum interval.

### `stop.all`

No arguments → `r`: state. Idempotent. Stops every zone and holds automation off
for the minimum interval.

### `time.set`

`a`: `{ "t": 1791108000, "off": 180, "tr": [[1792890000, 120], [1806195600, 180]] }` → `r`: state.

`t` UTC epoch seconds, `off` current UTC offset in minutes, `tr` up to 8
upcoming offset changes `[UTC epoch, new offset]`. See §6.

### `sched.list` / `sched.put` / `sched.del`

Schedule object:

```json
{ "id": 3, "en": 1, "z": 0, "d": 127, "h": 6, "m": 30, "dur": 1200, "n": "השקיית בוקר" }
```

`d` is a weekday mask (bit 0 = Sunday … bit 6 = Saturday); `h`/`m` are local
wall-clock time; `n` is at most 40 bytes of UTF-8.

- `sched.list` → `{ "items": [ … ] }`
- `sched.put` `a`: `{ "s": { … } }` with `id` 0 to create → `{ "id": 3 }`.
  Errors: `INVALID_ARG`, `NOT_FOUND`, `FULL`, `CONFLICT`.
- `sched.del` `a`: `{ "id": 3 }`. Deleting a missing schedule succeeds.

Enabling and disabling is a `sched.put` with `en` changed.

### `auto.list` / `auto.put`

Rule object (one per zone):

```json
{ "z": 0, "en": 1, "s": 0, "lo": 30, "hi": 45, "max": 900, "gap": 3600 }
```

`s` sensor index, `lo` start at or below this moisture %, `hi` stop at or above,
`max` longest watering per cycle (s), `gap` minimum time between cycles (s).
Validation: `hi − lo ≥ 5`, `60 ≤ max ≤ mr`, `300 ≤ gap ≤ 604800`.

- `auto.list` → `{ "items": [ … ] }` (empty when the hardware has no sensors)
- `auto.put` `a`: `{ "r": { … } }`. Errors: `INVALID_ARG`, `UNSUPPORTED`.

### `zone.name`

`a`: `{ "z": 0, "n": "עצי פרי" }` (≤ 40 bytes UTF-8, stored on the controller).

### `factory.reset`

Closes all valves, answers, then erases owners, schedules, automation and names
and restarts. The phone has to be paired again.

## 6. Controller behaviour the app relies on

### Valves and limits

- Every valve output is switched OFF at start-up, before anything else runs.
- Every run has an end time held by the controller. It closes the valve itself
  when the time is up — connected or not, browser open or not.
- No run can exceed `mr` (default 3600 s), whatever started it.
- At most `mc` zones are open at once.
- A watchdog restarts the controller if its main loop stops; restart = valves OFF.

### Clock, time zone, restart

- The phone is the time reference. The app sends `time.set` after every
  successful authorization and on request ("Sync clock now").
- The controller has no time-zone database. Schedules are local wall-clock
  times; the controller applies `off` and switches to each `tr` entry when its
  moment arrives, so daylight-saving changes happen without the phone. The app
  sends about two years of changes; each connection refreshes them.
- A schedule time skipped by a spring-forward jump does not run that day; a
  time repeated by a fall-back jump runs once.
- Without the optional DS3231 module the clock is lost on every restart. Then
  `tv` = 0, fault `TIME` is reported, and **scheduled watering is suspended**
  until a phone connects and syncs the clock. Missed runs are not made up.
- With `RTC_DS3231 1` the clock (and the stored offsets) survive a restart and
  schedules resume by themselves.
- The last phone that connected defines the time zone.

### Schedules

- A schedule fires when the controller sees local time inside the first 120 s
  after its start time on a selected weekday, once per day.
- Saving a schedule whose start time is "right now" does not start it.
- If the zone is already watering, or `mc` zones are open, that run is skipped
  (not queued).
- `sched.put` rejects an **enabled** schedule with `CONFLICT` when, at any
  moment of the week, it would overlap the same zone or need more than `mc`
  zones open. Disabled schedules are not checked until they are enabled. The app
  performs the same check first to explain the problem; the controller's answer
  is final.

### Sensor automation

Per zone, when enabled and the sensor is healthy:

- start watering when moisture ≤ `lo`, the zone is idle, concurrency allows it
  and at least `gap` has passed since the previous cycle ended;
- stop when moisture ≥ `hi`, or after `max` seconds;
- after an automatic cycle ends (threshold or max duration), after a manual
  stop or stop-all, and after a controller restart, wait `gap` before the next
  automatic cycle.

When the required sensor is **invalid** (reading outside the plausible raw
window: unplugged or shorted) or **stale** (no valid sample for 60 s),
automation stops its watering, reports status 4 for the zone, and does not
water until the sensor is healthy again. Automation never stops a manual or
scheduled run.

## 7. Versioning

- `PROTOCOL_VERSION` is a single integer, sent in `hello` in both directions.
- Additive changes (new optional fields, new commands answered with
  `UNKNOWN_OP` by older firmware) keep the version.
- Anything that changes the meaning of an existing field or command increments it.
