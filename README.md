# Smart irrigation — phone ↔ home Wi-Fi ↔ ESP32

A mobile-first web app (React + TypeScript, PWA-ready, Hebrew RTL and English)
that controls an ESP32 irrigation controller over the **home Wi-Fi network**:
manual watering, schedules stored and executed on the controller, sensor
readings and sensor-based automation.

The ESP32 joins the home router as a Wi-Fi client and serves the app itself
over HTTPS. A phone on the **same home network** opens the controller's
address and controls it through the router. Normal operation needs no internet
connection and no cloud service. Control over mobile data or from outside the
home is **not** part of this version.

```
app/        React + TypeScript app (Vite), tests, simulated controller
firmware/   ESP32 firmware (PlatformIO, Arduino framework / ESP-IDF 4.4), tools/
docs/       PROTOCOL.md (local API v2), SETUP.md (setup, recovery, checklist),
            SECURITY.md (security model), HARDWARE.md (wiring, drivers, power)
*.dc.html   The original design reference (untouched)
```

## Verification status — read this first

| What | How it was verified |
| --- | --- |
| App logic: registration, sessions, pending commands, timeouts, lost answers, unreachable controller, router outage, controller restart, session expiry, no replay | **Simulated**: unit tests (`npm test`, 118 tests) of the real app stack against the virtual controller in `app/src/sim/` |
| Controller rules: run limits, OFF at start-up, schedules, clock loss, automation, duplicates, authorization, challenges, lockouts, claim codes | **Simulated**: tests against the virtual controller, which mirrors the firmware |
| Wi-Fi setup client (Security 1, scan, credentials, status, custom step) | **Simulated**: tests against `SimProvisioner`, written from the ESP-IDF sources; protobuf field numbers checked against the descriptors compiled into the ESP32 SDK libraries; crypto against RFC 7748 / NIST vectors |
| Browser transport (fetch, bearer token, polling, re-authentication) | **Simulated**: headless desktop Chrome against a local HTTP server wrapping the virtual controller (`npm run e2e:wifi`) |
| UI | **Simulated**: demo-mode walkthrough in headless desktop Chrome, 31 screens, Hebrew and English (`npm run e2e`) |
| Certificate profile (CA name constraints, SANs, EKU, validity) | **Off-device**: `firmware/tools/check_cert_profile.py` — RFC 5280 path validation in Python `cryptography`, including refusal of a certificate the CA signs for another name |
| Firmware | **Compiled only**: builds for ESP32-C3, ESP32 and ESP32-S3; the LittleFS image with the web app builds |
| Anything on a physical ESP32, a real router, Android Chrome or iPhone Safari | **Not done.** No hardware was available. |

Specifically **not** verified: the firmware at run time (Wi-Fi, provisioning,
HTTPS, certificate issuance, mDNS, SNTP), the provisioning client against the
real ESP-IDF provisioning manager, certificate installation and trust on
Android and iOS, `.local` resolution on Android, name-constraint enforcement on
phones, valve outputs and storage across power cycles. The first milestone on
real hardware — one authenticated status request and one watering command from
a real phone — is the first item of the checklist in
[`docs/SETUP.md` §8](docs/SETUP.md#8-first-run-checklist-real-hardware), with
`firmware/tools/api_smoke.py` for the same check from a computer.

## Running the app

```
cd app
npm install
npm test               # simulated verification
npm run build          # production build in app/dist
npm run e2e            # demo-mode UI walkthrough (needs Google Chrome)
npm run e2e:wifi       # real browser transport against the simulated controller
npm run build:device   # build + gzip into firmware/data/www for the controller
npm run dev            # http://localhost:5173 (demo mode)
```

Against a real controller during development, Vite can proxy the API (the
proxy verifies the controller's certificate against its CA):

```
NODE_EXTRA_CA_CERTS=irrig-a1b2c3-ca.crt DEVICE=https://irrig-a1b2c3.local npm run dev
```

### Demo mode (no hardware)

On the first screen choose **כניסה למצב הדגמה** (Enter demo mode). A dark bar
marks demo mode at all times. The demo controller speaks the same API
request by request, inside the browser; its setup code is shown on screen. The
**תרחישים** (Scenarios) panel injects faults — router restart, controller not
on the network, lost confirmation, lost command, sensor unplugged or dry,
controller power cut, button press, session expiry — and walks through the
Wi-Fi setup wizard against the simulated provisioning manager.

### With a real controller

See [`docs/SETUP.md`](docs/SETUP.md). In short:

1. Flash firmware + web app; note the setup code from the serial console.
2. Join the controller's setup network **Irrig-Setup-XXXXXX** (password = setup
   code), open http://192.168.4.1, pick the home network, enter its password.
3. Install the controller's certificate on the phone (once per phone).
4. Rejoin the home Wi-Fi, open `https://irrig-xxxxxx.local/` (or the IP shown)
   — the phone is registered automatically by the setup link.

## Firmware

See [`docs/HARDWARE.md`](docs/HARDWARE.md) for boards, valve drivers, power,
sensors and the button. Board pins, zone count, valve polarity, driver type,
concurrency, run limit, sensors, RTC, button timings and Wi-Fi back-off are in
`firmware/include/config.h`.

## How it is put together

```
Phone browser ── home Wi-Fi ── router ── Wi-Fi ── ESP32
                                                   ├─ https:443  app (LittleFS) + POST /api/rpc
                                                   ├─ http:80    redirect to HTTPS
                                                   └─ mDNS       irrig-xxxxxx.local

UI (React screens, app/src/ui)
   │  reads state, calls actions
AppStore (app/src/store)          saved devices, sessions, polling, reconnects, pending commands
   │
ControllerApi / ControllerClient  typed commands, ids, acks, timeouts, same-id retries
   │
RpcTransport (app/src/transport/Transport.ts)
   ├── HttpTransport              fetch → POST /api/rpc (same origin, bearer token)
   └── DemoConnector → SimController (demo mode and tests)

Wi-Fi setup (http://192.168.4.1 on the controller's own WPA2 access point):
Setup screen → ProvClient (Security 1, protobuf) ⇄ ESP-IDF provisioning manager
                                              └─ SimProvisioner (demo, tests)

Firmware: controller.cpp (valves, clock, schedules, automation — no network code)
          api.cpp (commands, sessions, rate limits) · web.cpp (HTTP/S servers)
          net.cpp (Wi-Fi, setup mode, mDNS, SNTP) · certs.cpp (CA, server certificate)
```

UI components never touch the network. Watering logic never depends on it.

Key behaviours (details in [`docs/PROTOCOL.md`](docs/PROTOCOL.md)):

- **Success is shown only after the controller confirms.** A command is
  "pending" until its answer arrives. No answer → "unknown", and the app reads
  the controller's state instead of guessing.
- **Unreachable is not "stopped".** Two missed status polls mark the controller
  unreachable: the last data is shown greyed with its timestamp and never
  presented as current; commands are refused locally. A failed "stop all"
  says watering may still be running.
- **Nothing is replayed.** After a reconnect, a controller restart or an
  expired session the app authenticates, syncs the clock and reads the real
  state. Old commands are dropped; a retry of a lost answer reuses the same
  command id, which the controller answers from its duplicate cache.
- **The controller is in charge of safety.** Run limits, OFF at start-up,
  concurrency, schedule conflicts and automation limits are enforced in the
  firmware and keep working without phone, router or internet.
- **Schedules live on the controller.** If it has no valid clock (restart
  without RTC, no internet for network time, no phone yet), schedules are
  suspended and the app shows it.
- **Security** ([`docs/SECURITY.md`](docs/SECURITY.md)): physical action for
  setup and registration, per-device setup code, ESP-IDF provisioning Security
  1, per-device name-constrained CA for HTTPS, HMAC challenge–response owner
  authentication, expiring sessions, rate limits, no port forwarding or UPnP.

## What changed from the Bluetooth version

| Before (BLE) | Now (Wi-Fi) |
| --- | --- |
| Web Bluetooth, Chrome on Android only | HTTPS from the controller; any browser that trusts the installed CA (Android Chrome and iPhone Safari targeted, not yet verified) |
| GATT service, framing, MTU | `POST /api/rpc` JSON, one request per HTTP request |
| Push notifications (`state` events) | Polling every 2 s while visible |
| Per-connection authorization | Session tokens (30 min idle / 12 h), re-auth after restarts |
| Pairing button = proof of ownership | Pairing window **and** setup code (or the setup token) |
| Optional BLE link encryption | TLS always; Wi-Fi password protected by provisioning Security 1 |
| Hold 10 s = factory reset | Short press = pairing, hold 5 s = Wi-Fi setup, hold 15 s = full reset |
| Clock only from the phone (or RTC) | Phone, network time when available, or RTC |

All Bluetooth code, dependencies (`NimBLE-Arduino`, `@types/web-bluetooth`),
UI text and documentation were removed. Bluetooth is not used for setup or as
a fallback.

## Design reference and deviations

The supplied design (`Sprinkler App v2.dc.html`) was followed for layout,
colours, typography (Assistant), cards, buttons, bottom navigation, toasts,
sheets and dialogs, in Hebrew with right-to-left layout.

| Design | Implemented | Why |
| --- | --- | --- |
| Owner-password login screen | Registration with button + setup code; then key-based sign-in | Proof of physical access; no shared password |
| 7-step Wi-Fi setup wizard | 5-step setup wizard on the controller's setup network | Follows the provisioning manager; the browser cannot scan or switch Wi-Fi |
| Several systems connected at once | One controller per address (it serves its own app) | The app comes from the controller; each address is its own origin |
| Open / Close buttons without a duration | "Water" (asks for a duration) / "Stop" | Duration before start, limits enforced on the controller |
| Schedule actions open / close / timed; monthly and custom recurrence; date range; several valves | One zone, weekdays, start time, duration | Schedule model of the brief; an untimed "open" would defeat the run limit |
| "Save anyway" on a schedule clash | Clash is blocked | Prevent conflicts for the supported concurrency |
| Offline schedule edits synced later | Editing requires a connection | Avoids showing schedules the controller does not have |
| — | Sensors card, automation settings, "Stop all", network card, demo bar | Required by the brief |
| "Valves" | "Zones" (אזורים) | Terminology of the brief |

## Assumptions

- One valve output per zone; zone count 3 by default (as in the design).
- Default hardware: ESP32-C3 dev kit with 4 MB flash, "held" normally-closed
  valves, one zone at a time, 60-minute hard limit, 8 schedules, no sensors.
- The home router offers 2.4 GHz WPA2-Personal or WPA3-Personal.
- The phone's clock and time zone are the reference for local schedule times.
- Soil moisture is the only sensor type; no flow meter, so no consumption figures.
- Zone and schedule names are stored on the controller; the system name and
  location on the phone.

## Hardware information still needed

1. **Exact board** (module and dev kit, flash size) — pins, strapping, button.
2. **Valve type and voltage** → driver and `VALVE_DRIVER_LATCHING`.
3. **Driver board and polarity** → `VALVE_ACTIVE_LEVEL`.
4. **Number of zones and how many may run together** → `ZONE_PINS`, `MAX_CONCURRENT_ZONES`.
5. **Power supply** for valves and controller.
6. **Sensors**: model, count, zone mapping, calibration.
7. Whether schedules must survive power cuts without internet or a phone → DS3231.
8. **Router**: 2.4 GHz available? Can it reserve a DHCP address? Does it
   register host names in DNS (which suffix)?
9. **Target phones** (Android version/maker, iOS version) for the compatibility tests.

## Known limitations

- Not tested on a physical ESP32, router or phone (see top).
- Each phone must install the controller's CA once; Android then shows
  "network may be monitored". A full reset creates a new CA.
- `.local` names may not resolve on Android; use the IP (ideally reserved in
  the router). A different address is a different origin: the phone has to
  register again there.
- Every new TLS connection costs a full handshake on the ESP32 (session
  tickets are not compiled into the Arduino-ESP32 2.0.x SDK); the first page
  load is therefore slower than later polls on the open connection.
- At most 3 simultaneous HTTPS connections (RAM); further browsers queue.
- Owners cannot be revoked one by one; a factory reset removes all.
- A scheduled run that cannot start (zone busy, concurrency reached, clock
  invalid at that moment) is skipped, not queued; there is no history log.
- No over-the-air firmware update; flash via USB.
- Flash/NVS encryption is not enabled (see SECURITY.md §6).
