// Wi-Fi: client of the home router in normal operation, temporary access point
// for first-time setup.
//
// Normal operation
//   - joins the saved home network (WPA2-Personal or WPA3-Personal only),
//     reconnecting by itself with bounded back-off (1 s … WIFI_BACKOFF_MAX_S);
//   - announces irrig-xxxxxx.local over mDNS and the same name over DHCP;
//   - uses network time (SNTP) when the router has internet, never requires it.
//
// Setup mode (only after a physical action: button held 5 s, or power-up with
// no saved network)
//   - ESP-IDF Wi-Fi provisioning manager over SoftAP, Security 1: the access
//     point "Irrig-Setup-XXXXXX" is WPA2-protected with the setup code, and the
//     same code is the proof of possession for the encrypted session that
//     carries the home Wi-Fi password;
//   - the controller scans for networks itself (the browser cannot);
//   - closes on success (after the phone has had time to fetch the
//     certificate), on a short button press, or after SETUP_MODE_S.
#pragma once
#include <Arduino.h>

namespace irrig {

class Api;
class Controller;

namespace net {

void begin(const String& host, const String& setupCode, Api* api, Controller* controller);
/** Call from loop(): reconnects, setup-mode timeouts, time sync, certificate upkeep. */
void loop();

/** Opens the setup access point. Only call on a physical action. */
void startSetup(uint32_t seconds);
/** Closes it (short button press, timeout, success). */
void stopSetup();
bool setupActive();

bool connected();
/** Current IPv4 address in network byte order (0 = none). */
uint32_t ip();
String ipString();
String ssid();
int rssi();
/** A home network has been saved. */
bool provisioned();
/** Erases the saved home network (full reset only). */
void eraseCredentials();

}  // namespace net
}  // namespace irrig
