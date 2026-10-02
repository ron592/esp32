# Smart irrigation — phone ↔ Bluetooth LE ↔ ESP32

A mobile-first web app (React + TypeScript, PWA-ready) that controls an ESP32
irrigation controller directly over Bluetooth Low Energy: manual watering,
schedules stored and executed on the controller, sensor readings and
sensor-based automation. Everything is local; there is no server and no
internet dependency.

```
app/        React + TypeScript app (Vite), tests, demo controller
firmware/   ESP32 firmware (PlatformIO, Arduino framework, NimBLE)
docs/       PROTOCOL.md (BLE contract v1), HARDWARE.md (wiring, drivers, power)
*.dc.html   The original design reference (untouched)
```

## Verification status — read this first

| What | How it was verified |
| --- | --- |
| Protocol framing, crypto, schedule conflicts, time-zone handling | **Simulated**: unit tests (`npm test`) |
| Controller rules (run limits, OFF at start-up, schedules, clock loss, automation, duplicates, authorization) | **Simulated**: tests against the virtual controller in `app/src/sim/` |
| App behaviour (pairing, pending commands, timeouts, lost answers, disconnect / reconnect, no replay) | **Simulated**: tests of the real app stack on the virtual controller |
| UI | **Simulated**: the built app was driven through demo mode in headless Chrome (pairing, watering, conflict, link loss, lost confirmation, power cut, Hebrew and English) |
| Firmware | **Compiled only**: builds for ESP32-C3, ESP32 and ESP32-S3, and with every optional feature enabled |
| Anything on a physical ESP32 | **Not done.** No board was available. |

Specifically **not** verified on hardware: the Web Bluetooth transport against a
real radio, firmware behaviour at run time, valve outputs, storage across power
cycles, sensors, the DS3231 clock option and the BLE encryption option. The
virtual controller and the firmware are two implementations of the same written
contract (`docs/PROTOCOL.md`); the tests prove the app and the contract, not
the C++ code. Use the checklist at the end of `docs/HARDWARE.md` for the first
run on a real board.

## Running the app

```
cd app
npm install
npm run dev          # http://localhost:5173
npm test             # simulated verification
npm run build        # production build in app/dist
```

### Demo mode (no hardware)

On the first screen choose **כניסה למצב הדגמה** (Enter demo mode), or later
Settings → Demo mode. A dark bar at the top marks demo mode at all times. The
demo controller is a simulated device that speaks the real protocol, frame by
frame, inside the browser; only the transport is replaced. The **תרחישים**
(Scenarios) button injects faults: link loss, controller out of range, a lost
confirmation, a command that never arrives, an unplugged or dry sensor, a
controller power cut, and a pairing-button press.

### With a real controller

Web Bluetooth needs a **secure context** and a **user gesture**:

- Supported: **Chrome on Android** (the target), and Chromium browsers on
  desktop for development.
- Not supported: iOS/iPadOS browsers, Firefox, Safari. Installing the app to
  the home screen does not change that. The app detects this and says so; demo
  mode still works.

Ways to open the app on a phone over HTTPS:

1. **Deploy `app/dist/`** to any static HTTPS host. The build uses relative
   paths, so a sub-folder is fine.
2. **USB port forwarding** during development: run `npm run dev`, connect the
   phone by USB, and in desktop Chrome open `chrome://inspect` → Port
   forwarding → `5173 → localhost:5173`. `http://localhost:5173` on the phone
   counts as secure.
3. **Self-signed HTTPS on the LAN**: `npm run dev:https`, then open
   `https://<computer-ip>:5173` on the phone and accept the certificate warning.

Then: Systems → Add → **חיפוש בקרים** opens the browser's device chooser (only
controllers advertising the irrigation service are listed) → confirm ownership
by pressing the pairing button on the controller → name the system.

Reconnecting: while the page stays open, the app reconnects by itself after a
drop and "Connect" works without the chooser. After the page was reloaded,
Chrome requires picking the controller in the chooser again (the app pre-filters
by the saved Bluetooth name and checks that the controller id matches).

## Firmware

See [`docs/HARDWARE.md`](docs/HARDWARE.md) for boards, valve drivers, power,
sensors, the pairing button and flashing. In short:

```
cd firmware
pio run -e esp32c3 -t upload     # or esp32dev / esp32s3
```

Board pins, zone count, valve polarity, driver type, concurrency, run limit,
sensors, RTC and encryption are all in `firmware/include/config.h`.

## How it is put together

```
UI (React screens, app/src/ui)
   │  reads state, calls actions
AppStore (app/src/store)          saved devices, connection lifecycle, pending commands
   │
ControllerApi / ControllerClient  typed commands, ids, acks, timeouts, retries, chunking
   │
Transport interface (app/src/transport/Transport.ts)
   ├── WebBluetoothTransport      real BLE (GATT write + notify)
   └── SimTransport → SimController (demo mode and tests)
```

UI components never touch Bluetooth. A native BLE adapter (Capacitor, React
Native…) only has to implement `DeviceConnector` / `Transport` and be passed to
`AppStore` in `app/src/main.tsx`.

Key behaviours (details in [`docs/PROTOCOL.md`](docs/PROTOCOL.md)):

- **Success is shown only after the controller confirms.** A command is
  "pending" until its answer arrives. No answer → "unknown", and the app reads
  the controller's state instead of guessing.
- **Disconnected means disconnected.** Commands are refused locally with an
  explanation; the last received data is shown greyed with its timestamp and
  never presented as current. A failed "stop all" says watering may still be
  running.
- **Nothing is replayed.** After a reconnect the app authenticates, syncs the
  clock and reads the real state. Old commands are dropped.
- **The controller is in charge of safety.** Run limits, OFF at start-up,
  concurrency, schedule conflicts and automation limits are enforced in the
  firmware; the app's own checks only exist to explain problems earlier.
- **Schedules live on the controller** and run with the browser closed. If the
  controller loses its clock (restart without an RTC module), schedules are
  suspended and the app shows it until the clock is synced.
- **Ownership:** a phone becomes an owner only while the controller's pairing
  window is open (button press, or first power-up). Later connections prove
  possession of the owner key with an HMAC challenge–response.

## Design reference and deviations

The supplied design (`Sprinkler App v2.dc.html`) was followed for layout,
colours, typography (Assistant), cards, buttons, bottom navigation, toasts,
sheets and dialogs, in Hebrew with right-to-left layout. It was drawn for a
Wi-Fi controller with a password login, so some flows had to change to meet the
Bluetooth brief:

| Design | Implemented | Why |
| --- | --- | --- |
| Owner-password login screen | Welcome screen + ownership by pairing button | BLE ownership needs proof of physical access, not a shared password |
| 7-step Wi-Fi setup wizard | 5-step Bluetooth pairing wizard | No Wi-Fi in scope |
| Several systems connected at once | Several saved, one connected at a time | Brief: one active connection |
| Open / Close buttons without a duration | "Water" (asks for a duration) / "Stop" | Brief: duration before start, limits enforced on the controller |
| Schedule actions open / close / timed; monthly and custom recurrence; date range; several valves | One zone, weekdays, start time, duration | Brief's schedule model; an untimed "open" would defeat the run limit |
| "Save anyway" on a schedule clash | Clash is blocked | Brief: prevent conflicts for the supported concurrency |
| Offline schedule edits synced later | Editing requires a connection | Avoids showing schedules the controller does not have |
| — | Sensors card, automation settings, "Stop all", demo bar | Required by the brief |
| "Valves" | "Zones" (אזורים) | Brief's terminology |

An English translation is included (Settings → Language) and flips the layout
to left-to-right.

## Assumptions

- One valve output per zone; zone count 3 by default (as in the design).
- Default hardware: ESP32-C3 dev kit, "held" normally-closed valves, one zone
  at a time, 60-minute hard limit, 8 schedules, no sensors fitted.
- The phone's clock and time zone are the reference for the controller.
- Soil moisture is the only sensor type in this version; no flow meter, so no
  water-consumption figures are shown.
- Zone names and schedule names are stored on the controller (shared by all
  owners); the system name and location are stored on the phone.
- Removing a system from the phone does not remove the phone's key from the
  controller; a factory reset does.

## Hardware information still needed

To move from "compiles" to "runs in the garden", these are open:

1. **Exact board** (module and dev kit) — to confirm pins, strapping behaviour
   and the BOOT button.
2. **Valve type and voltage** — 24 VAC, DC normally-closed, or latching; this
   selects the driver and `VALVE_DRIVER_LATCHING`. The design's separate
   open/close outputs hint at latching valves, which have a power-loss caveat
   (see HARDWARE.md §2).
3. **Driver board and polarity** (relay active-low? MOSFET?) → `VALVE_ACTIVE_LEVEL`.
4. **Number of zones and how many may run together** (supply current, water
   pressure) → `ZONE_PINS`, `MAX_CONCURRENT_ZONES`.
5. **Power supply** for valves and controller.
6. **Sensors**: model, how many, which zone each belongs to, calibration values.
7. Whether schedules must survive power cuts without a phone → DS3231 module.
8. Whether link encryption (`BLE_REQUIRE_ENCRYPTION`) is wanted.

## Known limitations

- Not tested on a physical ESP32 (see top).
- Chrome asks for the device chooser again after a page reload.
- One phone connected at a time; a second phone cannot connect meanwhile.
- Without an RTC module, schedules pause after any controller restart until a
  phone connects.
- A scheduled run that cannot start (zone busy, concurrency reached, clock
  invalid at that moment) is skipped, not queued, and there is no history log yet.
- The owner key is stored in browser storage; clearing site data requires
  pairing again.
