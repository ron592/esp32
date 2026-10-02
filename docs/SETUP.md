# Setup and recovery

How to put a controller on the home network, open the app from a phone, and
get out of trouble. The design behind it is in [`SECURITY.md`](SECURITY.md)
and [`PROTOCOL.md`](PROTOCOL.md).

> **Verification status:** these steps follow the implemented code and the
> simulated tests. They have **not** been carried out on a physical ESP32 or a
> real phone. Use the first-run checklist (§8) the first time.

## 1. Build and flash

```
cd app
npm install
npm run build:device          # builds the app and gzips it into ../firmware/data/www

cd ../firmware
pio run -e esp32c3 -t upload  # or esp32dev / esp32s3 — firmware
pio run -e esp32c3 -t uploadfs   # the web app (LittleFS partition)
pio device monitor
```

The firmware and the web app are separate uploads; after changing the app run
`npm run build:device` and `uploadfs` again. There is no over-the-air update
in this version.

## 2. The setup code

At first boot the controller creates its **setup code** (12 letters and
digits, no 0/o/1/l/i). It is:

- the password of the temporary setup network,
- the proof of possession for the encrypted provisioning session, and
- the proof of physical access when a phone registers.

It is printed on the serial console whenever setup mode opens:

```
Setup network "Irrig-Setup-A1B2C3" open for 15 min. Password / setup code: k7qm4rtx2pab. Then open http://192.168.4.1/
CA fingerprint (SHA-256): 3f9c…
```

**Write it on a label on the controller.** It survives every reset. If it is
lost, read it again from the serial console (physical access).

## 3. First-time Wi-Fi setup (phone)

The browser cannot scan Wi-Fi or switch the phone's network; you do that in
the phone's settings.

1. Power the controller. Without saved Wi-Fi it opens its setup network for
   15 minutes (later: hold the button 5 s). An optional status LED blinks fast.
2. Phone → Settings → Wi-Fi → join **Irrig-Setup-XXXXXX** with the setup code.
   - Android: if it warns that the network has no internet, choose to **stay
     connected**. If the page does not load, turn mobile data off for a moment.
   - iPhone: use **Safari** (not the captive "Log in" sheet).
3. Open **http://192.168.4.1** — the setup wizard appears.
4. Enter the setup code → **Secure connection to the controller**.
5. Pick your home network from the list the **controller** scanned (2.4 GHz,
   WPA2/WPA3 only; hidden networks can be typed in) and enter its password.
6. The controller joins the router (up to 30 s). Wrong password or network not
   found is reported; correct it and try again in the same session.
7. On success the wizard shows three steps:
   1. **Install the certificate** (§4) — the download link is on the page.
   2. **Rejoin your home Wi-Fi** in the phone settings.
   3. **Open the app** with the button `https://irrig-xxxxxx.local/#claim=…`,
      or `https://192.168.x.y/#claim=…` if the name does not open. The link
      carries a one-time token (30 min) that registers this phone as owner
      without typing the code.
8. Name the system. Bookmark the address or add it to the home screen.

The setup network closes 10 minutes after success, on "Done", on a short
button press, or 15 minutes after it opened. An abandoned setup restores the
previous home network.

## 4. Installing the controller certificate

Needed once per phone (and again after a full reset). Compare the
fingerprint shown on the setup page while installing.

**Android (Chrome)**

1. On the setup page tap **Download the certificate** (`irrig-xxxxxx-ca.crt`).
2. Settings → Security (or "Security & privacy") → More security settings →
   **Encryption & credentials** → **Install a certificate** → **CA certificate**
   → confirm the warning → pick the downloaded file. Names vary by maker.
3. Android then shows "Network may be monitored"; this is expected for any
   user-installed CA.

**iPhone / iPad (Safari)**

1. In Safari tap **Download the certificate** → "Allow" the configuration
   profile download.
2. Settings → **Profile Downloaded** → Install (enter the passcode).
3. Settings → General → About → **Certificate Trust Settings** → turn on full
   trust for "irrig-xxxxxx local CA". Without this step Safari still warns.

Do **not** continue through a certificate warning instead — if Safari or
Chrome warns, the certificate is not installed (or the address is not one of
the controller's), and the app will not work correctly.

## 5. Adding another phone

1. Hold the controller button 5 s (setup mode). The controller leaves the
   home network while the setup network is open.
2. On the new phone join **Irrig-Setup-XXXXXX**, open http://192.168.4.1,
   use "Only adding a phone?" → **Download the certificate**, install it (§4).
3. Short-press the button (setup network closes; the controller rejoins the
   home network). Rejoin your home Wi-Fi on the phone.
4. Open `https://irrig-xxxxxx.local/` (or the IP), choose **Register this
   phone**, short-press the button again (pairing window, 10 min) and enter
   the setup code.

Up to 4 phones can be registered.

## 6. Addresses: names, IPs and what to do when they change

The browser cannot discover or scan devices on the LAN; the controller has to
be reached by an address you type or bookmark.

| Address | Works when |
| --- | --- |
| `https://irrig-xxxxxx.local/` | The phone resolves mDNS names: iPhone yes; **Android: varies by version and maker — not verified** |
| `https://irrig-xxxxxx/`, `.lan`, `.home`, `.home.arpa`, `.localdomain` | The router registers DHCP host names in its DNS (many do, under one of these suffixes) |
| `https://192.168.x.y/` | Always, as long as the address does not change |

Recommended: give the controller a **fixed address (DHCP reservation)** in
the router settings. The certificate follows address changes automatically.

If the address changed and the name does not resolve:

- look the controller up in the router's list of connected devices
  (`irrig-xxxxxx`), or in the serial console (`Wi-Fi connected … as …`), or
- hold the button 5 s, join the setup network, open http://192.168.4.1: the
  wizard shows the controller's last home-network address. Short-press to close.

Each address is a separate browser "origin" with its own storage. A phone that
registered at `https://192.168.1.57` does not have its key at
`https://192.168.1.80` or at `https://irrig-xxxxxx.local`; it shows "Register
this phone" there — register again with button + code (it uses a new owner
slot; a factory reset clears the slots). Using the name, or a reserved IP,
avoids this.

## 7. Recovery

| Situation | What to do |
| --- | --- |
| Wrong Wi-Fi password during setup | The wizard says so; enter it again (same session). |
| Router replaced / Wi-Fi password changed | Hold 5 s → setup again. Schedules and owners stay. Until then the controller keeps retrying the old network (back-off up to 60 s) and keeps watering on its own schedule if its clock is valid. |
| Setup abandoned | Nothing to do: after 15 min (or a short press) the setup network closes and the previous network is used again. |
| "Not connected" / "reconnecting" | Phone on the home Wi-Fi? Controller powered? Router up? Valves keep their own time limits regardless. |
| Certificate warning | Install the CA (§4); on iPhone enable full trust; use one of the controller's addresses. After a full reset the CA is new: remove the old one, install the new one. |
| Certificate expired after a long power-off | Hold 5 s and run setup once (it gives the controller the phone's time and reissues the certificate), or let it reach network time if the router has internet. |
| Phone lost / browser data cleared / new phone | Register the phone again (§5). To lock out a lost phone, use the app's factory reset from another owner phone, then re-register. |
| "Locked out" | Wait (60 s, doubling up to 15 min for repeated failures). |
| Setup code lost | Read it from the serial console (USB) while setup mode opens. |
| Start from scratch | Hold the button **15 s**: Wi-Fi, certificates, owners, schedules and settings are erased; setup mode opens. The setup code stays. |

The app's **Reset controller** (Systems → Edit) erases owners, schedules and
settings but never Wi-Fi or certificates — those need the button.

## 8. First-run checklist (real hardware)

Do this before connecting valves.

1. Flash firmware + web app; check the serial output (zones, sensors, setup
   code, CA fingerprint, setup network).
2. Measure each zone output: it must be at its OFF level after reset.
3. Run the Wi-Fi setup from a phone (§3) and install the CA (§4).
4. **Milestone — validate the architecture before relying on the rest:**
   1. From a computer on the same Wi-Fi:
      `python firmware/tools/api_smoke.py --host irrig-xxxxxx.local --ca irrig-xxxxxx-ca.crt --code <setup code>`
      (TLS verified against the controller CA, unauthorized and forged-token
      requests refused, authenticated status request, one 60 s watering
      command, duplicate-id protection, controller-side stop after 60 s).
   2. From **each target phone** (Android Chrome, iPhone Safari): open the
      HTTPS address with no certificate warning, register, see live status
      (Settings → Network shows Wi-Fi, address and certificate), start a 1-minute
      run on one zone and see "controller confirmed", stop it.
   Record which address worked on each phone (`.local`, router name, IP).
5. Start a run, then close the browser: the output must switch off on time.
6. Start a run, then switch the router off: the output must still switch off
   on time; after the router is back the controller must rejoin by itself and
   the app must show the real state (not "stopped" while unreachable).
7. Start a run, then press reset: the output must be OFF after the restart;
   the app must sign in again by itself.
8. Wrong Wi-Fi password during setup; hold 5 s and abandon setup (previous
   network must come back); wrong setup code when registering (5 times → lockout).
9. Change the controller's IP (DHCP) and check that the certificate is reissued
   (serial log) and the new address opens without a warning.
10. Only then connect the valve drivers and valves.

## 9. Browser compatibility — what is expected, what is verified

| | Android + Chrome | iPhone + Safari |
| --- | --- | --- |
| HTTPS with the installed CA | Expected (Chrome trusts user-installed CAs for websites) | Expected after "full trust" |
| Name constraints enforced on the CA | Expected (Chrome's verifier enforces them) | Unknown |
| `irrig-xxxxxx.local` | Varies | Expected |
| Setup page on the AP (plain HTTP, no internet) | Expected; may need "stay connected" / mobile data off | Expected in Safari |
| Certificate download and install from the setup page | Expected (install via Settings) | Expected (profile) |
| Live status, commands, background pause | Expected | Expected |
| **Verified on a real device** | **No** | **No** |

What *is* verified, in simulation only: the app logic and the browser
transport in headless desktop Chrome against a simulated controller, the
provisioning client against a simulated provisioning device, and the
certificate profile with Python `cryptography`. See the README.
