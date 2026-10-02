# Security model

Scope: control from a phone on the **same home network** as the controller.
Access over mobile data or from outside the home is not implemented, and the
controller must not be exposed through router port forwarding or UPnP (the
firmware contains no UPnP and opens nothing on the router).

Everything below is implemented in code; nothing has been tested against a
physical ESP32 yet (see the README's verification table).

## 1. Two separate layers

| Layer | Protects against | How |
| --- | --- | --- |
| **Wi-Fi network** | Outsiders without the home Wi-Fi password | The router's WPA2/WPA3. The controller only joins WPA2-Personal or better (refuses open, WEP and WPA1; PMF used when offered). |
| **Application** | Anyone *on* the home network: guests, other devices, a compromised IoT gadget | HTTPS with a per-device certificate, owner keys, sessions, rate limits — §3–§5 |

Being on the Wi-Fi is never enough to control the irrigation.

## 2. First-time setup

| Requirement | Implementation |
| --- | --- |
| Physical access to enable setup | Setup mode only opens on power-up without saved Wi-Fi, or after holding the button 5 s |
| Unique setup network password | 12-character setup code from the hardware RNG, created once per device, stored in its own NVS namespace, printed on the serial console in setup mode (for the label) — no default, no shared password |
| Established, authenticated provisioning | ESP-IDF Wi-Fi provisioning manager, protocomm Security 1: X25519 + AES-256-CTR, keyed with the setup code as proof of possession; both sides verify each other |
| Wi-Fi password confidentiality | Sent only inside the Security 1 session; stored only in the ESP32 Wi-Fi storage; never stored by the browser, never logged |
| Setup network closes | After success (+10 min for the certificate download), on a short button press, or after 15 min |
| Re-opening provisioning / resetting network credentials | Button only (hold 5 s / 15 s). The app cannot do either. |

The setup network is plain HTTP inside the WPA2-protected access point: the
phone cannot trust the controller's certificate yet (that is what setup
installs). An attacker would need the setup code to join that network — WPA2
authenticates both sides with it — and the Security 1 session independently
requires it too.

## 3. Ownership

A phone becomes an owner only while the **pairing window** is open (button
press, power-up with no owner, or just after Wi-Fi setup) **and** with proof
of physical access: the setup code from the label, or the single-use claim
token that Wi-Fi setup hands to the phone that ran it. The app creates a
random 32-byte key per controller; the controller keeps up to 4 keys.

## 4. Authentication and sessions

- Every session starts with a challenge–response: `HMAC-SHA256(ownerKey,
  controllerNonce ‖ clientNonce)`. Challenges are random, single-use and
  expire after 30 s, so recorded traffic cannot be replayed.
- The controller answers with a random 128-bit session token. It is sent as a
  bearer header, not a cookie, so cross-site requests cannot use it (no CSRF).
- Sessions expire after 30 min idle / 12 h total, live in RAM only, and end
  on every controller restart; the app then authenticates again by itself.
- Failed `auth`/`claim` attempts: per client 5 → 60 s lockout, doubling up to
  15 min; across all clients 30 in 10 min → 5 min pause. Stale challenges do
  not count, so flooding `hello` cannot lock an owner out.
- Restricted operations: adding owners needs the pairing window + code; the
  app's factory reset needs an owner session and a double confirmation and
  cannot touch Wi-Fi or certificates; network reset and setup mode need the
  button.

## 5. Encrypted, authenticated transport (HTTPS)

### Certificate and trust strategy

Browsers only give an HTTPS page a padlock (and the app its secure context)
when the certificate chains to a trusted root. A home device has no public
domain, and normal operation must not depend on the internet or a cloud
service, so a public CA certificate (Let's Encrypt etc.) is not an option
without a gateway or DNS service. Self-signed certificates would mean clicking
through a warning — ruled out.

Chosen: **a per-device private CA that the user installs once on each phone.**

- Created on the controller at first boot (ECDSA P-256); its private key never
  leaves the chip.
- **Name-constrained** to `irrig-xxxxxx.local`, `irrig-xxxxxx`, `.lan`,
  `.home`, `.home.arpa`, `.localdomain` and to the private IPv4 ranges. A
  verifier that enforces name constraints refuses anything else this CA
  might sign, e.g. a certificate for a bank — checked off-device with
  `firmware/tools/check_cert_profile.py` (RFC 5280 path validation in Python
  `cryptography`). The extension is marked non-critical so a verifier without
  support still accepts the controller's own certificate.
- Server certificate: SANs for those names and the current IP, EKU
  serverAuth, 397-day validity (inside Apple's 825-day rule), reissued on
  address change and 60 days before expiry.
- The CA is downloaded **during setup over the WPA2 setup network**, which
  only the holder of the setup code can join. Its SHA-256 fingerprint is shown
  on the setup page (from inside the encrypted session) and printed on the
  serial console, so it can be compared while installing.
- It is never offered over the home network, where a man-in-the-middle could
  swap it.

### Trade-offs, stated plainly

- Installing a CA is a significant trust grant on a phone. The name
  constraints limit it to this controller's names and private addresses — on
  verifiers that enforce them. **Whether Android Chrome and iOS Safari enforce
  name constraints on a user-installed CA has not been tested here.**
- Android shows a persistent "network may be monitored" notice for user CAs.
- iOS needs two steps (install the profile, then enable full trust in
  Settings → General → About → Certificate Trust Settings).
- Every additional phone needs the CA too (setup mode → download, §SETUP).
- A full reset creates a new CA: every phone must remove the old one and
  install the new one.
- If the controller stays off for over a year with no clock source, its
  certificate may be expired at power-up; entering setup mode once (hold 5 s)
  hands it the phone's time and reissues it.

The alternative that avoids installing anything — a **local gateway** (for
example a Raspberry Pi) with a real domain and a publicly trusted certificate
obtained through DNS validation — needs extra hardware, a domain and internet
access for renewals. It is not implemented.

### TLS and web hardening

- TLS 1.2 (mbedtls 2.28), ECDHE-ECDSA; port 80 only redirects to HTTPS.
- The app is served by the controller itself: same origin for app and API,
  no CORS headers, no mixed content, no request from a public site into the
  LAN (so browser "local network access" prompts do not apply).
- `Origin` and `Host` are checked on every API call; a DNS-rebinding page
  would also fail TLS name validation.
- `Content-Security-Policy` (scripts only from the controller,
  `frame-ancestors 'none'`), `X-Content-Type-Options`, `Referrer-Policy`,
  `X-Frame-Options`, `Cache-Control: no-store` on the API.

## 6. Not protected / residual risks

- **Physical access to the board**: whoever holds the controller can read the
  setup code (serial console), press the button, or read the flash. Flash and
  NVS encryption are **not** enabled in this build (the Arduino precompiled
  SDK does not set them up); the Wi-Fi password, owner keys and the CA key are
  stored unencrypted in NVS. Enable ESP-IDF flash encryption for products in
  less trusted places.
- **Phone compromise**: the owner key is in the browser storage of the
  controller's origin; anyone who controls the unlocked phone or its browser
  profile can control the irrigation. Removing it requires a controller
  factory reset (individual owners cannot yet be revoked).
- **Denial of service** from the LAN (flooding, deauthentication, global
  lockout) can delay control; it cannot open valves, and the controller's own
  time limits keep running.
- The valve state is the controller's output state; nothing verifies the
  physical valve.
