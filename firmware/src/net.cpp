#include "net.h"

#include <ArduinoJson.h>
#include <ESPmDNS.h>
#include <Preferences.h>
#include <WiFi.h>
#include <esp_sntp.h>
#include <esp_wifi.h>
#include <wifi_provisioning/manager.h>
#include <wifi_provisioning/scheme_softap.h>

#include "api.h"
#include "certs.h"
#include "config.h"
#include "controller.h"
#include "web.h"

namespace irrig {
namespace net {

namespace {

enum SetupState : uint8_t { SETUP_OFF, SETUP_RUNNING, SETUP_STOPPING };

String host_, code_;
Api* api_ = nullptr;
Controller* c_ = nullptr;
Preferences prefs_;

// Written by Wi-Fi / provisioning / SNTP event tasks, read by loop().
volatile bool connected_ = false;
volatile uint32_t ip_ = 0;
volatile bool gotIpEvent_ = false;
volatile bool lostEvent_ = false;
volatile uint8_t lastReason_ = 0;
volatile bool ntpEvent_ = false;
volatile bool credSuccess_ = false;
volatile bool provEnded_ = false;

uint32_t backoffS_ = 1;
int64_t nextAttemptMs_ = 0;
int64_t attemptStartedMs_ = 0;
bool mdnsStarted_ = false;
bool sntpStarted_ = false;
bool certCheckDue_ = false;
int64_t lastCertCheckMs_ = 0;
uint32_t lastIp_ = 0;

SetupState setup_ = SETUP_OFF;
int64_t setupUntilMs_ = 0;
int64_t stoppingSinceMs_ = 0;
volatile int64_t closeAtMs_ = 0;
// The provisioning manager keeps a pointer to this handle.
httpd_handle_t setupServer_ = nullptr;
// The previous home network, kept in RAM only while setup runs, so an
// abandoned or failed setup does not leave the controller offline.
wifi_config_t savedSta_ = {};
bool haveSavedSta_ = false;

constexpr int64_t CONNECT_ATTEMPT_MS = 20000;
constexpr int64_t CERT_CHECK_MS = 6LL * 3600 * 1000;

void onWifiEvent(arduino_event_id_t event, arduino_event_info_t info) {
  switch (event) {
    case ARDUINO_EVENT_WIFI_STA_GOT_IP:
      ip_ = info.got_ip.ip_info.ip.addr;
      connected_ = true;
      gotIpEvent_ = true;
      break;
    case ARDUINO_EVENT_WIFI_STA_DISCONNECTED:
      connected_ = false;
      lastReason_ = info.wifi_sta_disconnected.reason;
      lostEvent_ = true;
      break;
    case ARDUINO_EVENT_WIFI_STA_LOST_IP:
      connected_ = false;
      lostEvent_ = true;
      break;
    default:
      break;
  }
}

void onProvEvent(void*, esp_event_base_t base, int32_t id, void* data) {
  if (base != WIFI_PROV_EVENT) return;
  switch (id) {
    case WIFI_PROV_CRED_RECV: {
      // The network name only — the password is never logged.
      const wifi_sta_config_t* cfg = (const wifi_sta_config_t*)data;
      Serial.printf("Setup: trying network \"%.32s\"\n", (const char*)cfg->ssid);
      break;
    }
    case WIFI_PROV_CRED_FAIL: {
      const wifi_prov_sta_fail_reason_t* reason = (const wifi_prov_sta_fail_reason_t*)data;
      Serial.printf("Setup: could not join (%s)\n", *reason == WIFI_PROV_STA_AUTH_ERROR ? "wrong password" : "network not found");
      // Lets the phone send corrected credentials in the same session.
      wifi_prov_mgr_reset_sm_state_on_failure();
      break;
    }
    case WIFI_PROV_CRED_SUCCESS:
      credSuccess_ = true;
      Serial.println("Setup: joined the home network");
      break;
    case WIFI_PROV_END:
      provEnded_ = true;
      break;
    default:
      break;
  }
}

void onNtp(struct timeval*) { ntpEvent_ = true; }

/** Only WPA2-Personal or better; protected management frames when the router offers them. */
void hardenStaConfig() {
  wifi_config_t cfg;
  if (esp_wifi_get_config(WIFI_IF_STA, &cfg) != ESP_OK || cfg.sta.ssid[0] == 0) return;
  if (cfg.sta.threshold.authmode == WIFI_AUTH_WPA2_PSK && cfg.sta.pmf_cfg.capable) return;
  cfg.sta.threshold.authmode = WIFI_AUTH_WPA2_PSK;
  cfg.sta.pmf_cfg.capable = true;
  cfg.sta.pmf_cfg.required = false;
  esp_wifi_set_config(WIFI_IF_STA, &cfg);
}

void applyTxPower() {
#if WIFI_MAX_TX_POWER > 0
  esp_wifi_set_max_tx_power(WIFI_MAX_TX_POWER);
#endif
}

void connectNow() {
  attemptStartedMs_ = nowMs();
  nextAttemptMs_ = 0;
  esp_wifi_connect();
}

void onGotIp() {
  backoffS_ = 1;
  nextAttemptMs_ = 0;
  attemptStartedMs_ = 0;
  const uint32_t ip = ip_;
  Serial.printf("Wi-Fi connected to \"%s\" as %s — https://%s.local/ or https://%s/\n", WiFi.SSID().c_str(), ipString().c_str(),
                host_.c_str(), ipString().c_str());
  if (ip != lastIp_) {
    lastIp_ = ip;
    prefs_.putUInt("ip", ip);
  }
  if (!mdnsStarted_ && MDNS.begin(host_.c_str())) {
    MDNS.addService("https", "tcp", 443);
    mdnsStarted_ = true;
  }
  if (!sntpStarted_) {
    // Network time when the router has internet. Not needed for operation.
    sntp_set_time_sync_notification_cb(onNtp);
    configTime(0, 0, NTP_SERVER_1, NTP_SERVER_2);
    sntpStarted_ = true;
  }
  certCheckDue_ = true;
}

/** Custom provisioning endpoint "irrig-setup": JSON, encrypted by the Security 1 session. */
esp_err_t setupEndpoint(uint32_t, const uint8_t* in, ssize_t inLen, uint8_t** out, ssize_t* outLen, void*) {
  JsonDocument req;
  JsonDocument res;
  if (deserializeJson(req, in, inLen) != DeserializationError::Ok) {
    res["ok"] = false;
    res["e"] = "BAD_REQUEST";
  } else {
    const char* op = req["op"] | "";
    if (!strcmp(op, "info")) {
      res["ok"] = true;
      JsonObject r = res["r"].to<JsonObject>();
      r["dev"] = Api::deviceId();
      r["host"] = host_;
      r["fw"] = FIRMWARE_VERSION;
      r["model"] = BOARD_MODEL;
      {
        StateGuard guard;
        r["claimed"] = api_->claimed();
      }
      r["lastIp"] = lastIp_ ? IPAddress(lastIp_).toString() : String();
    } else if (!strcmp(op, "finish")) {
      if (!connected_) {
        res["ok"] = false;
        res["e"] = "NOT_CONNECTED";
      } else {
        String token;
        {
          StateGuard guard;
          // The phone's clock: schedules can run, and the certificate gets a proper date.
          api_->setTimeFrom(req.as<JsonObjectConst>());
          token = api_->issueClaimToken(PAIRING_WINDOW_SETUP_S);
        }
        certCheckDue_ = true;
        // Keep the setup network a little longer for the certificate download.
        setupUntilMs_ = nowMs() + (int64_t)SETUP_LINGER_S * 1000;
        res["ok"] = true;
        JsonObject r = res["r"].to<JsonObject>();
        r["dev"] = Api::deviceId();
        r["host"] = host_;
        r["ip"] = ipString();
        r["tok"] = token;
        r["ca"] = certs::caFingerprint();
        r["ttl"] = PAIRING_WINDOW_SETUP_S;
      }
    } else if (!strcmp(op, "close")) {
      res["ok"] = true;
      closeAtMs_ = nowMs() + 3000;  // let this answer leave first
    } else {
      res["ok"] = false;
      res["e"] = "UNKNOWN_OP";
    }
  }
  const size_t len = measureJson(res);
  *out = (uint8_t*)malloc(len + 1);
  if (!*out) return ESP_ERR_NO_MEM;
  serializeJson(res, (char*)*out, len + 1);
  *outLen = len;
  return ESP_OK;
}

void finishStop() {
  wifi_prov_mgr_deinit();
  web::stopSetupServer();
  esp_wifi_set_mode(WIFI_MODE_STA);
  if (!credSuccess_ && haveSavedSta_) {
    // Abandoned or failed setup: go back to the network that worked before.
    wifi_config_t current;
    esp_wifi_get_config(WIFI_IF_STA, &current);
    if (memcmp(&current.sta.ssid, &savedSta_.sta.ssid, sizeof(current.sta.ssid)) != 0 ||
        memcmp(&current.sta.password, &savedSta_.sta.password, sizeof(current.sta.password)) != 0) {
      esp_wifi_set_storage(WIFI_STORAGE_FLASH);
      esp_wifi_set_config(WIFI_IF_STA, &savedSta_);
    }
  }
  memset(&savedSta_, 0, sizeof(savedSta_));
  haveSavedSta_ = false;
  hardenStaConfig();
  setup_ = SETUP_OFF;
  provEnded_ = false;
  closeAtMs_ = 0;
  Serial.println("Setup network closed");
  if (connected_) {
    // Restart HTTPS together with the port-80 redirect, which could not
    // start while the setup server held port 80.
    web::stopSecure();
    certCheckDue_ = true;
  } else if (provisioned()) {
    backoffS_ = 1;
    connectNow();
  }
}

}  // namespace

void begin(const String& host, const String& setupCode, Api* api, Controller* controller) {
  host_ = host;
  code_ = setupCode;
  api_ = api;
  c_ = controller;
  prefs_.begin("net", false);
  lastIp_ = prefs_.getUInt("ip", 0);

  WiFi.persistent(true);
  WiFi.setAutoReconnect(false);  // our own bounded back-off, see loop()
  WiFi.setHostname(host.c_str());
  WiFi.onEvent(onWifiEvent);
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);  // mains powered: answer the phone promptly
  applyTxPower();
  esp_event_handler_register(WIFI_PROV_EVENT, ESP_EVENT_ANY_ID, onProvEvent, nullptr);

  if (provisioned()) {
    hardenStaConfig();
    connectNow();
  } else {
    // Out of the box (or after a full reset): powering it up is the physical action.
    startSetup(SETUP_MODE_S);
  }
}

void loop() {
  const int64_t t = nowMs();
  if (gotIpEvent_) {
    gotIpEvent_ = false;
    onGotIp();
  }
  if (lostEvent_) {
    lostEvent_ = false;
    if (setup_ == SETUP_OFF) {
      nextAttemptMs_ = t + (int64_t)backoffS_ * 1000;
      Serial.printf("Wi-Fi not connected (reason %u), next attempt in %u s\n", lastReason_, backoffS_);
      backoffS_ = min<uint32_t>(backoffS_ * 2, WIFI_BACKOFF_MAX_S);
      attemptStartedMs_ = 0;
    }
  }
  if (setup_ == SETUP_OFF && !connected_ && provisioned()) {
    if (nextAttemptMs_ && t >= nextAttemptMs_) connectNow();
    // An attempt that never reports back is retried too.
    if (attemptStartedMs_ && t - attemptStartedMs_ > CONNECT_ATTEMPT_MS) {
      attemptStartedMs_ = 0;
      esp_wifi_disconnect();
      nextAttemptMs_ = t + (int64_t)backoffS_ * 1000;
      backoffS_ = min<uint32_t>(backoffS_ * 2, WIFI_BACKOFF_MAX_S);
    }
  }

  if (ntpEvent_) {
    ntpEvent_ = false;
    const time_t now = time(nullptr);
    StateGuard guard;
    c_->setEpoch((uint32_t)now, TIME_NTP);
  }

  if (setup_ == SETUP_RUNNING) {
    if ((closeAtMs_ && t >= closeAtMs_) || t >= setupUntilMs_) {
      if (t >= setupUntilMs_) Serial.println("Setup mode ended (time limit)");
      stopSetup();
    }
  } else if (setup_ == SETUP_STOPPING && (provEnded_ || t - stoppingSinceMs_ > 10000)) {
    finishStop();
  }

  // Server certificate for the current address; HTTPS once it exists.
  if (connected_ && setup_ != SETUP_STOPPING && (certCheckDue_ || t - lastCertCheckMs_ > CERT_CHECK_MS)) {
    certCheckDue_ = false;
    lastCertCheckMs_ = t;
    uint32_t epoch = 0;
    {
      StateGuard guard;
      if (c_->timeValid()) epoch = c_->epoch();
    }
    const bool renewed = certs::ensureServerCert(ip_, epoch);
    if (renewed && web::secureRunning()) web::reloadCertificate();
    if (!web::secureRunning()) web::startSecure();
  }
}

void startSetup(uint32_t seconds) {
  const int64_t t = nowMs();
  if (setup_ == SETUP_RUNNING) {
    setupUntilMs_ = t + (int64_t)seconds * 1000;
    return;
  }
  if (setup_ == SETUP_STOPPING) return;
  web::stopSecure();
  haveSavedSta_ = esp_wifi_get_config(WIFI_IF_STA, &savedSta_) == ESP_OK && savedSta_.sta.ssid[0] != 0;
  nextAttemptMs_ = attemptStartedMs_ = 0;
  esp_wifi_disconnect();
  connected_ = false;
  credSuccess_ = false;
  provEnded_ = false;
  closeAtMs_ = 0;

  wifi_prov_mgr_config_t cfg = {};
  cfg.scheme = wifi_prov_scheme_softap;
  cfg.scheme_event_handler = WIFI_PROV_EVENT_HANDLER_NONE;
  cfg.app_event_handler = WIFI_PROV_EVENT_HANDLER_NONE;
  if (wifi_prov_mgr_init(cfg) != ESP_OK) {
    Serial.println("Setup mode FAILED (provisioning manager)");
    return;
  }
  setupServer_ = web::startSetupServer();
  if (!setupServer_) {
    Serial.println("Setup mode FAILED (web server)");
    wifi_prov_mgr_deinit();
    return;
  }
  wifi_prov_scheme_softap_set_httpd_handle(&setupServer_);
  wifi_prov_mgr_disable_auto_stop(2000);
  static const char* caps[] = { "setup" };
  wifi_prov_mgr_set_app_info("irrig", "2", caps, 1);
  wifi_prov_mgr_endpoint_create("irrig-setup");
  const String ssid = String(SETUP_SSID_PREFIX) + Api::deviceId();
  // Security 1: the setup code is both the access point's WPA2 password and
  // the proof of possession for the encrypted provisioning session.
  if (wifi_prov_mgr_start_provisioning(WIFI_PROV_SECURITY_1, code_.c_str(), ssid.c_str(), code_.c_str()) != ESP_OK) {
    Serial.println("Setup mode FAILED (start)");
    wifi_prov_mgr_deinit();
    web::stopSetupServer();
    return;
  }
  wifi_prov_mgr_endpoint_register("irrig-setup", setupEndpoint, nullptr);
  applyTxPower();  // again: the access point has only just started
  setup_ = SETUP_RUNNING;
  setupUntilMs_ = t + (int64_t)seconds * 1000;
  // Printed for whoever is at the serial port (physical access). Never the home Wi-Fi password.
  Serial.printf("Setup network \"%s\" open for %u min. Password / setup code: %s. Then open http://192.168.4.1/\n", ssid.c_str(),
                (unsigned)(seconds / 60), code_.c_str());
}

void stopSetup() {
  if (setup_ != SETUP_RUNNING) return;
  setup_ = SETUP_STOPPING;
  stoppingSinceMs_ = nowMs();
  wifi_prov_mgr_stop_provisioning();
}

bool setupActive() { return setup_ != SETUP_OFF; }
bool connected() { return connected_; }
uint32_t ip() { return connected_ ? ip_ : 0; }
String ipString() { return connected_ ? IPAddress((uint32_t)ip_).toString() : String(); }
String ssid() { return connected_ ? WiFi.SSID() : String(); }
int rssi() { return connected_ ? WiFi.RSSI() : 0; }

bool provisioned() {
  wifi_config_t cfg;
  return esp_wifi_get_config(WIFI_IF_STA, &cfg) == ESP_OK && cfg.sta.ssid[0] != 0;
}

void eraseCredentials() {
  esp_wifi_disconnect();
  esp_wifi_restore();
  prefs_.clear();
}

}  // namespace net
}  // namespace irrig
