# 💧 ESP32 Smart Irrigation Controller

**A home irrigation system I designed end to end: custom hardware, ESP32 firmware, and a phone app that runs on your home Wi‑Fi, with no cloud involved.**

<p align="center"><img src="docs/media/esp32-3d-exploded.png" width="80%" alt="3D render"></p>

🎬 **Demo video:** [`media/esp32-irrigation-demo.mp4`](docs/media/esp32-irrigation-demo.mp4)

## What it does
- **Control every zone from your phone:** start, stop and set a duration with one tap.
- **Schedules run on the controller itself,** so they keep running when the phone is off.
- **Sensor‑based automation:** water automatically when soil moisture drops.
- **Honest status:** the app reports success only after the controller confirms a command. It shows the states *pending*, *confirmed* and *offline*, and never guesses.
- **Works without internet.** The phone talks to the ESP32 through the home router over HTTPS.

## Hardware
| Part | Role |
|---|---|
| ESP32‑C3 SuperMini | Wi‑Fi controller; serves the web app over HTTPS |
| 8‑channel opto‑isolated MOSFET board | Drives the solenoid valves; the MCU is isolated from the valve side |
| Perfboard + screw terminals | Clean, serviceable wiring |
| 3D‑printed plate + vented cover | Mounting and airflow |

![What's inside](docs/media/board-annotated.jpg)

## Tech stack
- **Languages:** TypeScript (app, ~70%) · C++ (firmware, ~25%) · Python (dev tools)
- **Firmware:** C++ (Arduino / ESP‑IDF via PlatformIO), HTTPS with its own CA, mDNS, SNTP, ESP‑IDF Wi‑Fi provisioning
- **App:** React + TypeScript, Vite, PWA, Hebrew (RTL) and English
- **Quality:** 118 unit tests against a simulated controller, plus headless‑Chrome UI walkthroughs

## Architecture
```
Phone (PWA) ── home Wi‑Fi ── router ── ESP32 ── valve drivers ── valves
                                         ├─ https:443  app + /api/rpc
                                         └─ mDNS       irrig-xxxxxx.local
```

## Gallery
| 3D render | Enclosure |
|---|---|
| ![](docs/media/esp32-3d-angle.png) | ![](docs/media/enclosure-showcase.jpg) |

## Run the app (demo mode, no hardware needed)
```bash
cd app && npm install && npm run dev   # → choose "Enter demo mode"
```

## Technical documentation
Setup, protocol, security, hardware notes and verification status: **[docs/TECHNICAL.md](docs/TECHNICAL.md)**
