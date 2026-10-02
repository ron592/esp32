// HTTP(S) servers.
//
// Normal operation (home network):
//   https://<host>:443   the web app (from LittleFS, gzip) and POST /api/rpc
//   http://<host>:80     redirect to HTTPS only — nothing is served in clear
//
// Setup mode (controller's own WPA2 access point, 192.168.4.1):
//   http://192.168.4.1   the web app (setup wizard), GET /ca.crt, and the
//                        provisioning manager's endpoints on the same server
#pragma once
#include <Arduino.h>
#include <esp_http_server.h>

namespace irrig {

class Api;

namespace web {

void begin(Api* api, const String& host);

/** HTTPS + redirect server. Needs a server certificate (certs::ready()). */
bool startSecure();
void stopSecure();
bool secureRunning();
/** Restarts the HTTPS server with a newly issued certificate. */
void reloadCertificate();

/** Plain HTTP server for setup mode; the provisioning manager registers its endpoints on it. */
httpd_handle_t startSetupServer();
void stopSetupServer();

}  // namespace web
}  // namespace irrig
