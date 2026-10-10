# Hardware guide

The ESP32 is only the controller. Valves and sensors are external parts that
connect to it through driver circuits. **Never connect an irrigation valve
directly to a GPIO pin**: a GPIO delivers 3.3 V at a few milliamps, a solenoid
valve needs 9–24 V at 200–500 mA (more at pull-in) and kicks back a voltage
spike when switched off.

Nothing in this document has been verified on a physical board by this project
yet — see "Verification status" in the README. Treat pin choices as defaults to
check against your own board.

## 1. Supported boards

The controller uses 2.4 GHz Wi-Fi (WPA2/WPA3-Personal) and needs **4 MB of
flash** (firmware ≈ 1.1 MB, web app ≈ 0.3 MB, see `firmware/partitions.csv`).
Three PlatformIO environments are provided, all compiled:

| Environment | Board | Default zone pins | Button |
| --- | --- | --- | --- |
| `esp32c3` (default) | ESP32-C3-DevKitM-1 | GPIO 5, 6, 7 | GPIO 9 (BOOT) |
| `esp32dev` | ESP32 DevKit (WROOM-32) | GPIO 25, 26, 27 | GPIO 0 (BOOT) |
| `esp32s3` | ESP32-S3-DevKitC-1 | GPIO 4, 5, 6 | GPIO 0 (BOOT) |

The ESP32 radio is 2.4 GHz only: a router that only offers 5 GHz cannot be
used. Place the controller where the 2.4 GHz signal is reasonable (Settings →
Network in the app shows the signal strength).

All pin assignments, the zone count, valve polarity, sensor list and limits are
in [`firmware/include/config.h`](../firmware/include/config.h). The zone count
is simply the length of `ZONE_PINS`.

Pins to avoid for valve outputs:

- **Strapping pins** (ESP32: 0, 2, 5, 12, 15 · C3: 2, 8, 9 · S3: 0, 3, 45, 46).
  Their level at reset selects the boot mode, and some pulse during boot.
- Flash pins (ESP32: 6–11) and USB pins (C3: 18, 19 · S3: 19, 20).
- Input-only pins on the classic ESP32 (34–39) cannot drive anything.

## 2. Valve drivers

### Option A — "held" driver (default, recommended)

The output stays active for as long as the zone waters. Use it with:

- **24 VAC irrigation solenoids** (the common garden type) switched by a relay
  module or a triac/SSR board, powered from a 24 VAC transformer; or
- **normally-closed 9–12 V DC solenoids** switched by a logic-level N-MOSFET
  (e.g. IRLZ44N, AO3400 for small loads) with a **flyback diode** (1N5819 /
  1N4007) across the coil.

Why it is recommended: a normally-closed valve closes by itself when power is
lost or the controller resets. That is what makes "valves default to OFF"
physically true.

Wiring notes:

- Add a **10 kΩ resistor from each driver input to its OFF level** (pull-down
  for active-high drivers, pull-up for active-low relay boards) so the valve
  stays off while the ESP32 is in reset and its pins float.
- Many relay boards are active LOW: set `VALVE_ACTIVE_LEVEL LOW`.
- Use an opto-isolated relay board, or keep valve wiring away from the ESP32,
  to limit interference.

### Option B — latching (pulse) driver

Set `VALVE_DRIVER_LATCHING 1`. Each zone uses two outputs: a pulse on
`ZONE_PINS[i]` opens, a pulse on `ZONE_CLOSE_PINS[i]` closes
(`LATCH_PULSE_MS`, default 60 ms). Typical for 9 V battery latching solenoids
driven through an H-bridge (DRV8833, L9110S, TB6612).

`LATCH_PULSE_MS` is only the value a new or reset controller starts with. The
pulse length is a setting stored on the controller and changed from the app
(Settings → Valve drive): 20 to 100 ms in steps of 10, or **continuous**.
Continuous mode is for testing only: the open output stays active, supplying
constant current, for as long as the zone waters; when the zone stops, the
output is switched off and the close output still gets a 100 ms pulse. A
latching solenoid's coil is not made to stay energised, so do not leave it in
continuous mode.

- The firmware never activates both outputs of a valve together.
- At start-up it sends a close pulse to every zone.
- **Limitation:** a latching valve stays where it is when power disappears. If
  power fails while a zone is open, the valve stays open until power returns
  and the controller boots (which closes it). If that is not acceptable, use
  normally-closed valves (Option A) or add hold-up capacitance plus brown-out
  detection.

## 3. Power supply

- The ESP32 needs a stable 5 V (USB or regulator) capable of 500 mA peaks.
- Valves need their own supply: a 24 VAC transformer (≥ 1 A for one valve at a
  time) or a DC supply sized for `MAX_CONCURRENT_ZONES` valves plus pull-in
  current.
- A single DC supply with a buck converter (e.g. 12 V → 5 V) for the ESP32 is
  fine; connect grounds between the ESP32 and DC valve drivers.
- `MAX_CONCURRENT_ZONES` (default 1) must match what the supply and the water
  pressure can handle. The firmware refuses manual starts and schedules beyond it.
- Outdoor installations need a weatherproof enclosure and fusing on the valve
  supply.

## 4. Soil-moisture sensors (optional)

Supported: **capacitive analog soil-moisture sensors** (the common "v1.2 / v2.0"
boards with a 0–3 V analog output), one ADC pin each.

- Use **ADC1 pins only** (ESP32: GPIO 32–39 · C3: GPIO 0–4 · S3: GPIO 1–10).
  ADC2 is unreliable while the radio is active.
- Power the sensor from 3.3 V.
- Fit a **100 kΩ pull-down** from the sensor signal to ground so an unplugged
  sensor reads near 0 and is detected as invalid.
- Calibrate: note `analogRead()` in dry air (`rawDry`) and in a glass of water
  (`rawWet`) and enter them in `SENSOR_LIST`.
- A reading outside `SENSOR_RAW_MIN…SENSOR_RAW_MAX` is reported as invalid; no
  valid reading for `SENSOR_STALE_S` (60 s) is reported as stale. Both stop
  automatic watering.

`SENSOR_LIST` is empty by default. With no sensors the controller reports no
sensor capability and the app hides sensor readings and automation.

Not supported in this version: resistive probes, digital (I²C/RS-485) soil
sensors, rain sensors, flow meters. Water consumption is therefore not shown
anywhere in the app.

## 5. Button and status LED

The button is the controller's proof of physical access
([`SECURITY.md`](SECURITY.md)):

| Action | Effect |
| --- | --- |
| Short press (< 2 s) | Pairing window for 10 minutes (register a phone) · in setup mode: close the setup network |
| Hold 5 s | Wi-Fi setup mode: temporary access point for 15 minutes |
| Hold 15 s | Full reset: Wi-Fi, certificates, owners, schedules, settings (the setup code stays) |

- The BOOT button on the dev kits is used by default. Do not hold it during
  power-up — that puts the chip into download mode. For an installed
  controller, wire a separate push button to `BUTTON_PIN` and fit it inside
  the enclosure.
- With no button (`BUTTON_PIN -1`), setup mode only opens on power-up without
  saved Wi-Fi, and registering a phone only in the 5 minutes after power-up
  while the controller has no owner.
- `STATUS_LED_PIN` (optional, plain LED): fast blink = setup mode, slow blink
  = pairing window, steady = on the home network, off = not connected.
- Put the **setup code** (§7) on a label next to the button.

## 6. Real-time clock (optional)

The ESP32 has no battery-backed clock. Without one, the time is lost at every
restart, and scheduled watering is suspended until network time (when the
router has internet) or a phone provides it.

To keep schedules running through power cuts, add a **DS3231** module on I²C and
set `RTC_DS3231 1` (and the SDA/SCL pins if not the board defaults). The
firmware then reads the time at boot and writes it on every sync.

## 7. Building and flashing

Install [PlatformIO](https://platformio.org/install) (VS Code extension or CLI)
and Node.js, then:

```
cd app && npm install && npm run build:device     # web app → firmware/data/www
cd ../firmware
pio run -e esp32c3 -t upload       # firmware (or esp32dev / esp32s3)
pio run -e esp32c3 -t uploadfs     # web app
pio device monitor
```

On Windows, if package installation fails with a path-length error, enable long
paths or set `PLATFORMIO_CORE_DIR` to a short path (e.g. `C:\pio`).

At boot the serial monitor prints the host name (`irrig-xxxxxx`), firmware and
API versions, zone and sensor counts and the CA fingerprint; in setup mode
also the setup network name and the **setup code** (write it on the label).
The home Wi-Fi password is never printed.

## 8. First power-up checklist

See [`SETUP.md` §8](SETUP.md#8-first-run-checklist-real-hardware): flash with
**no valves connected**, check the outputs are OFF after reset, run Wi-Fi
setup, run `firmware/tools/api_smoke.py` and the phone milestone, then the
browser-closed, router-off and reset tests, and only then connect valves.
