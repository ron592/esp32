// HTTPS trust for the local network, without a cloud service or public domain.
//
// Each controller creates its own certificate authority (ECDSA P-256) on first
// boot. The private key never leaves the chip. The CA is name-constrained to
// this controller's own host names and to private IPv4 ranges, so even if the
// phone trusts it, it cannot vouch for any other site.
//
// The phone installs the CA once, during Wi-Fi setup, over the WPA2-protected
// setup network. The controller then issues its own server certificate:
//   SAN  irrig-xxxxxx.local, irrig-xxxxxx, irrig-xxxxxx.lan/.home/.home.arpa/
//        .localdomain, and its current IPv4 address
//   EKU  serverAuth; validity 397 days (inside Apple's 825-day and the
//        398-day limits); reissued when the address changes or 60 days before expiry.
#pragma once
#include <Arduino.h>
#include <string>
#include <vector>

namespace irrig {
namespace certs {

/** Loads the CA from storage or creates it. Call once at start-up. */
bool begin(const String& host);

/**
 * Makes sure the server certificate matches `ip` and is not about to expire.
 * `epoch` is the current UTC time, or 0 when unknown (then a certificate is
 * only issued if none exists, dated from the last known time). Returns true
 * when a new certificate was issued (the HTTPS server must reload it).
 */
bool ensureServerCert(uint32_t ip, uint32_t epoch);

/** True once a server certificate exists. */
bool ready();

/** Server certificate chain (leaf + CA) and its private key, PEM, NUL-terminated. */
const std::string& serverChainPem();
const std::string& serverKeyPem();

/** The CA certificate (DER) the phone installs. */
const std::vector<uint8_t>& caDer();
/** SHA-256 of the CA certificate, lowercase hex. */
const String& caFingerprint();
/** Server certificate expiry, UTC epoch seconds (0 = none). */
uint32_t serverNotAfter();

/** Remembers a trusted time, so a certificate issued without a clock is dated sensibly. */
void noteTime(uint32_t epoch);

/** Erases the CA and the server certificate (full reset). Phones must install the new CA. */
void erase();

}  // namespace certs
}  // namespace irrig
