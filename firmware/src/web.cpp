#include "web.h"

#include <LittleFS.h>
#include <esp_https_server.h>
#include <lwip/sockets.h>
#include <string>

#include "api.h"
#include "certs.h"
#include "net.h"

namespace irrig {
namespace web {

namespace {

Api* api_ = nullptr;
String host_;
httpd_handle_t secure_ = nullptr;
httpd_handle_t redirect_ = nullptr;
httpd_handle_t setup_ = nullptr;
bool fsMounted_ = false;

constexpr const char* WWW = "/littlefs/www";

// The app is self-contained: scripts, styles, fonts and API all come from this origin.
constexpr const char* CSP =
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; "
    "connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'none'";

void securityHeaders(httpd_req_t* req) {
  httpd_resp_set_hdr(req, "X-Content-Type-Options", "nosniff");
  httpd_resp_set_hdr(req, "Referrer-Policy", "no-referrer");
  httpd_resp_set_hdr(req, "X-Frame-Options", "DENY");
}

const char* contentType(const String& path) {
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  if (path.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".woff2")) return "font/woff2";
  if (path.endsWith(".woff")) return "font/woff";
  if (path.endsWith(".webmanifest")) return "application/manifest+json";
  if (path.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

bool fileExists(const String& path) {
  FILE* f = fopen(path.c_str(), "rb");
  if (!f) return false;
  fclose(f);
  return true;
}

enum SendResult { SEND_MISSING, SEND_OK, SEND_FAILED };

SendResult sendFile(httpd_req_t* req, const String& path, bool gzip, const String& logical) {
  FILE* f = fopen(path.c_str(), "rb");
  if (!f) return SEND_MISSING;
  httpd_resp_set_type(req, contentType(logical));
  if (gzip) httpd_resp_set_hdr(req, "Content-Encoding", "gzip");
  // Hashed build assets never change; everything else is revalidated.
  httpd_resp_set_hdr(req, "Cache-Control", logical.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache");
  httpd_resp_set_hdr(req, "Content-Security-Policy", CSP);
  securityHeaders(req);
  char chunk[1536];
  size_t n;
  bool ok = true;
  while ((n = fread(chunk, 1, sizeof(chunk), f)) > 0) {
    if (httpd_resp_send_chunk(req, chunk, n) != ESP_OK) {
      ok = false;
      break;
    }
  }
  fclose(f);
  if (ok) httpd_resp_send_chunk(req, nullptr, 0);
  return ok ? SEND_OK : SEND_FAILED;
}

esp_err_t staticHandler(httpd_req_t* req) {
  String uri = req->uri;
  const int q = uri.indexOf('?');
  if (q >= 0) uri = uri.substring(0, q);
  if (uri.indexOf("..") >= 0 || uri.indexOf('\\') >= 0) {
    httpd_resp_send_err(req, HTTPD_400_BAD_REQUEST, "bad path");
    return ESP_OK;
  }
  if (uri == "/") uri = "/index.html";
  if (!fsMounted_) {
    httpd_resp_set_type(req, "text/html; charset=utf-8");
    securityHeaders(req);
    httpd_resp_sendstr(req,
                       "<!doctype html><meta name=viewport content='width=device-width'><title>Irrigation controller</title>"
                       "<p>The web app is not installed on this controller. Build it with <code>npm run build:device</code> "
                       "in <code>app/</code> and upload it with <code>pio run -t uploadfs</code>.</p>");
    return ESP_OK;
  }
  String logical = uri;
  String path = String(WWW) + uri;
  // Single-page app: unknown paths without an extension get index.html.
  if (!fileExists(path + ".gz") && !fileExists(path) && uri.lastIndexOf('.') <= uri.lastIndexOf('/')) {
    logical = "/index.html";
    path = String(WWW) + logical;
  }
  SendResult sent = sendFile(req, path + ".gz", true, logical);
  if (sent == SEND_MISSING) sent = sendFile(req, path, false, logical);
  if (sent == SEND_MISSING) httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "not found");
  // A failed send means the connection is gone; tell the server to close it.
  return sent == SEND_FAILED ? ESP_FAIL : ESP_OK;
}

uint32_t clientIp(httpd_req_t* req) {
  const int fd = httpd_req_to_sockfd(req);
  struct sockaddr_storage addr = {};
  socklen_t len = sizeof(addr);
  if (getpeername(fd, (struct sockaddr*)&addr, &len) != 0) return 0;
  if (addr.ss_family == AF_INET) return ((struct sockaddr_in*)&addr)->sin_addr.s_addr;
#if LWIP_IPV6
  if (addr.ss_family == AF_INET6) {
    // IPv4-mapped IPv6 address: the last 4 bytes.
    const struct sockaddr_in6* a6 = (struct sockaddr_in6*)&addr;
    uint32_t v4;
    memcpy(&v4, &a6->sin6_addr.un.u8_addr[12], 4);
    return v4;
  }
#endif
  return 0;
}

/** Names this controller answers to; anything else in Host/Origin is refused. */
bool ownHost(const String& host) {
  String h = host;
  const int colon = h.lastIndexOf(':');
  if (colon > 0 && h.indexOf(']') < 0) h = h.substring(0, colon);
  h.toLowerCase();
  if (h == net::ipString()) return true;
  return h == host_ || h.startsWith(host_ + ".");
}

String header(httpd_req_t* req, const char* name) {
  const size_t len = httpd_req_get_hdr_value_len(req, name);
  if (len == 0 || len > 200) return String();
  char buf[201];
  if (httpd_req_get_hdr_value_str(req, name, buf, sizeof(buf)) != ESP_OK) return String();
  return String(buf);
}

esp_err_t sendJson(httpd_req_t* req, int status, const std::string& body) {
  const char* line = "200 OK";
  switch (status) {
    case 400: line = "400 Bad Request"; break;
    case 401: line = "401 Unauthorized"; break;
    case 403: line = "403 Forbidden"; break;
    case 404: line = "404 Not Found"; break;
    case 409: line = "409 Conflict"; break;
    case 413: line = "413 Payload Too Large"; break;
    case 429: line = "429 Too Many Requests"; break;
  }
  httpd_resp_set_status(req, line);
  httpd_resp_set_type(req, "application/json");
  httpd_resp_set_hdr(req, "Cache-Control", "no-store");
  securityHeaders(req);
  return httpd_resp_send(req, body.data(), body.size());
}

esp_err_t rpcHandler(httpd_req_t* req) {
  // Same-origin only. A browser always sends Origin on a cross-origin POST;
  // without CORS headers it could not read the answer anyway, but refusing
  // early also keeps cross-site requests from causing side effects.
  const String origin = header(req, "Origin");
  if (origin.length() && !(origin.startsWith("https://") && ownHost(origin.substring(8)))) {
    return sendJson(req, 403, "{\"id\":0,\"ok\":false,\"e\":\"BAD_REQUEST\",\"m\":\"origin\"}");
  }
  if (!ownHost(header(req, "Host"))) return sendJson(req, 403, "{\"id\":0,\"ok\":false,\"e\":\"BAD_REQUEST\",\"m\":\"host\"}");
  if (req->content_len == 0 || req->content_len > MAX_MESSAGE_SIZE) {
    return sendJson(req, 413, "{\"id\":0,\"ok\":false,\"e\":\"TOO_LARGE\"}");
  }
  std::string body(req->content_len, '\0');
  size_t got = 0;
  while (got < req->content_len) {
    const int n = httpd_req_recv(req, &body[got], req->content_len - got);
    if (n == HTTPD_SOCK_ERR_TIMEOUT) continue;
    if (n <= 0) return ESP_FAIL;
    got += n;
  }
  String auth = header(req, "Authorization");
  String bearer;
  if (auth.startsWith("Bearer ")) bearer = auth.substring(7);
  Api::Reply reply;
  {
    StateGuard guard;
    reply = api_->handle(body.data(), body.size(), bearer.c_str(), clientIp(req));
  }
  return sendJson(req, reply.status, reply.body);
}

esp_err_t redirectHandler(httpd_req_t* req) {
  // Never serve anything in clear on the home network: send the browser to HTTPS.
  const String host = header(req, "Host");
  String target = "https://";
  target += ownHost(host) ? host : net::ipString();
  target += req->uri;
  httpd_resp_set_status(req, "301 Moved Permanently");
  httpd_resp_set_hdr(req, "Location", target.c_str());
  httpd_resp_send(req, nullptr, 0);
  return ESP_OK;
}

esp_err_t caHandler(httpd_req_t* req) {
  const std::vector<uint8_t>& der = certs::caDer();
  if (der.empty()) {
    httpd_resp_send_err(req, HTTPD_404_NOT_FOUND, "no certificate");
    return ESP_OK;
  }
  const String disposition = "attachment; filename=\"" + host_ + "-ca.crt\"";
  httpd_resp_set_type(req, "application/x-x509-ca-cert");
  httpd_resp_set_hdr(req, "Content-Disposition", disposition.c_str());
  httpd_resp_set_hdr(req, "Cache-Control", "no-store");
  securityHeaders(req);
  return httpd_resp_send(req, (const char*)der.data(), der.size());
}

httpd_uri_t uri(const char* path, httpd_method_t method, esp_err_t (*handler)(httpd_req_t*)) {
  httpd_uri_t u = {};
  u.uri = path;
  u.method = method;
  u.handler = handler;
  return u;
}

}  // namespace

void begin(Api* api, const String& host) {
  api_ = api;
  host_ = host;
  fsMounted_ = LittleFS.begin(false, "/littlefs", 6, "spiffs");
  if (!fsMounted_) Serial.println("Web app not found in flash (run: pio run -t uploadfs)");
}

bool startSecure() {
  if (secure_ || !certs::ready()) return secure_ != nullptr;
  httpd_ssl_config_t conf = HTTPD_SSL_CONFIG_DEFAULT();
  conf.cacert_pem = (const uint8_t*)certs::serverChainPem().data();
  conf.cacert_len = certs::serverChainPem().size();
  conf.prvtkey_pem = (const uint8_t*)certs::serverKeyPem().data();
  conf.prvtkey_len = certs::serverKeyPem().size();
  // Session tickets are not compiled into the Arduino-ESP32 2.0.x SDK
  // (CONFIG_ESP_TLS_SERVER_SESSION_TICKETS unset) and would make the server
  // refuse to start. Browsers keep the connection alive instead, so polling
  // does not repeat the TLS handshake.
  conf.session_tickets = false;
  conf.httpd.max_open_sockets = 3;
  conf.httpd.lru_purge_enable = true;
  conf.httpd.max_uri_handlers = 4;
  conf.httpd.stack_size = 10240;
  conf.httpd.ctrl_port = 32768;
  conf.httpd.uri_match_fn = httpd_uri_match_wildcard;
  if (httpd_ssl_start(&secure_, &conf) != ESP_OK) {
    Serial.println("HTTPS server failed to start");
    secure_ = nullptr;
    return false;
  }
  httpd_uri_t rpc = uri("/api/rpc", HTTP_POST, rpcHandler);
  httpd_uri_t files = uri("/*", HTTP_GET, staticHandler);
  httpd_register_uri_handler(secure_, &rpc);
  httpd_register_uri_handler(secure_, &files);

  httpd_config_t plain = HTTPD_DEFAULT_CONFIG();
  plain.server_port = 80;
  plain.ctrl_port = 32769;
  plain.max_open_sockets = 2;
  plain.lru_purge_enable = true;
  plain.stack_size = 4096;
  plain.uri_match_fn = httpd_uri_match_wildcard;
  if (httpd_start(&redirect_, &plain) == ESP_OK) {
    httpd_uri_t any = uri("/*", HTTP_GET, redirectHandler);
    httpd_register_uri_handler(redirect_, &any);
  } else {
    redirect_ = nullptr;
  }
  Serial.printf("HTTPS ready: https://%s.local/  https://%s/\n", host_.c_str(), net::ipString().c_str());
  return true;
}

void stopSecure() {
  if (secure_) httpd_ssl_stop(secure_);
  if (redirect_) httpd_stop(redirect_);
  secure_ = redirect_ = nullptr;
}

bool secureRunning() { return secure_ != nullptr; }

void reloadCertificate() {
  if (!secure_) return;
  stopSecure();
  startSecure();
}

httpd_handle_t startSetupServer() {
  if (setup_) return setup_;
  httpd_config_t conf = HTTPD_DEFAULT_CONFIG();
  conf.server_port = 80;
  conf.ctrl_port = 32770;
  conf.max_open_sockets = 5;
  conf.lru_purge_enable = true;
  conf.max_uri_handlers = 12;  // ours + the provisioning manager's
  conf.stack_size = 8192;
  conf.uri_match_fn = httpd_uri_match_wildcard;
  if (httpd_start(&setup_, &conf) != ESP_OK) {
    setup_ = nullptr;
    return nullptr;
  }
  httpd_uri_t ca = uri("/ca.crt", HTTP_GET, caHandler);
  httpd_uri_t files = uri("/*", HTTP_GET, staticHandler);
  httpd_register_uri_handler(setup_, &ca);
  httpd_register_uri_handler(setup_, &files);
  return setup_;
}

void stopSetupServer() {
  if (setup_) httpd_stop(setup_);
  setup_ = nullptr;
}

}  // namespace web
}  // namespace irrig
