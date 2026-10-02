#include "certs.h"

#include <Preferences.h>
#include <esp_random.h>
#include <mbedtls/ctr_drbg.h>
#include <mbedtls/ecp.h>
#include <mbedtls/entropy.h>
#include <mbedtls/oid.h>
#include <mbedtls/pem.h>
#include <mbedtls/pk.h>
#include <mbedtls/sha256.h>
#include <mbedtls/x509_crt.h>
#include <time.h>

namespace irrig {
namespace certs {

namespace {

constexpr uint32_t LEAF_DAYS = 397;
constexpr uint32_t RENEW_BEFORE_S = 60UL * 86400;
constexpr uint32_t DAY_S = 86400;
constexpr size_t DER_MAX = 1600;

Preferences store;
String host_;
std::vector<uint8_t> caKeyDer_, caCrtDer_, leafKeyDer_, leafCrtDer_;
std::string chainPem_, keyPem_;
String caSha_;
uint32_t leafIp_ = 0, leafNotBefore_ = 0, leafNotAfter_ = 0, lastTime_ = 0;

struct Rng {
  mbedtls_entropy_context entropy;
  mbedtls_ctr_drbg_context drbg;
  Rng() {
    mbedtls_entropy_init(&entropy);
    mbedtls_ctr_drbg_init(&drbg);
    static const char personal[] = "irrig-certs";
    mbedtls_ctr_drbg_seed(&drbg, mbedtls_entropy_func, &entropy, (const uint8_t*)personal, sizeof(personal));
  }
  ~Rng() {
    mbedtls_ctr_drbg_free(&drbg);
    mbedtls_entropy_free(&entropy);
  }
};

/** Build time, as the earliest plausible "now" when no clock is available. */
uint32_t buildEpoch() {
  static const char months[] = "JanFebMarAprMayJunJulAugSepOctNovDec";
  const char* date = __DATE__;  // "Oct  2 2026"
  struct tm tm = {};
  tm.tm_mon = (strstr(months, String(date).substring(0, 3).c_str()) - months) / 3;
  tm.tm_mday = atoi(date + 4);
  tm.tm_year = atoi(date + 7) - 1900;
  // mktime uses local time; the controller runs with TZ unset (UTC).
  return (uint32_t)mktime(&tm);
}

void formatTime(uint32_t epoch, char out[15]) {
  time_t t = epoch;
  struct tm tm;
  gmtime_r(&t, &tm);
  snprintf(out, 15, "%04d%02d%02d%02d%02d%02d", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec);
}

// ── minimal DER for the extensions mbedtls 2.28 has no setter for ──────────

void derLength(std::vector<uint8_t>& out, size_t len) {
  if (len < 0x80) {
    out.push_back((uint8_t)len);
  } else if (len < 0x100) {
    out.push_back(0x81);
    out.push_back((uint8_t)len);
  } else {
    out.push_back(0x82);
    out.push_back((uint8_t)(len >> 8));
    out.push_back((uint8_t)len);
  }
}

void derTlv(std::vector<uint8_t>& out, uint8_t tag, const std::vector<uint8_t>& value) {
  out.push_back(tag);
  derLength(out, value.size());
  out.insert(out.end(), value.begin(), value.end());
}

void derTlv(std::vector<uint8_t>& out, uint8_t tag, const uint8_t* value, size_t len) {
  out.push_back(tag);
  derLength(out, len);
  out.insert(out.end(), value, value + len);
}

/** The DNS names this controller answers to. */
std::vector<String> dnsNames() {
  return { host_ + ".local", host_, host_ + ".lan", host_ + ".home", host_ + ".home.arpa", host_ + ".localdomain" };
}

constexpr uint8_t TAG_SEQUENCE = 0x30;
constexpr uint8_t TAG_DNS = 0x82;   // [2] IA5String
constexpr uint8_t TAG_IP = 0x87;    // [7] OCTET STRING
constexpr uint8_t TAG_PERMITTED = 0xA0;

std::vector<uint8_t> subjectAltName(uint32_t ip) {
  std::vector<uint8_t> names;
  for (const String& n : dnsNames()) derTlv(names, TAG_DNS, (const uint8_t*)n.c_str(), n.length());
  if (ip) {
    const uint8_t addr[4] = { (uint8_t)ip, (uint8_t)(ip >> 8), (uint8_t)(ip >> 16), (uint8_t)(ip >> 24) };
    derTlv(names, TAG_IP, addr, 4);
  }
  std::vector<uint8_t> out;
  derTlv(out, TAG_SEQUENCE, names);
  return out;
}

/** CA restriction: only this controller's names and private IPv4 ranges. */
std::vector<uint8_t> nameConstraints() {
  std::vector<uint8_t> subtrees;
  auto subtree = [&subtrees](uint8_t tag, const uint8_t* value, size_t len) {
    std::vector<uint8_t> name;
    derTlv(name, tag, value, len);
    derTlv(subtrees, TAG_SEQUENCE, name);
  };
  for (const String& n : dnsNames()) subtree(TAG_DNS, (const uint8_t*)n.c_str(), n.length());
  static const uint8_t ranges[][8] = {
    { 10, 0, 0, 0, 255, 0, 0, 0 },
    { 172, 16, 0, 0, 255, 240, 0, 0 },
    { 192, 168, 0, 0, 255, 255, 0, 0 },
  };
  for (const auto& r : ranges) subtree(TAG_IP, r, 8);
  std::vector<uint8_t> permitted;
  derTlv(permitted, TAG_PERMITTED, subtrees);
  std::vector<uint8_t> out;
  derTlv(out, TAG_SEQUENCE, permitted);
  return out;
}

const uint8_t EKU_SERVER_AUTH[] = { 0x30, 0x0A, 0x06, 0x08, 0x2B, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01 };
const char OID_SAN[] = MBEDTLS_OID_SUBJECT_ALT_NAME;
const char OID_EKU[] = MBEDTLS_OID_EXTENDED_KEY_USAGE;
const char OID_NAME_CONSTRAINTS[] = MBEDTLS_OID_NAME_CONSTRAINTS;

bool genKey(mbedtls_pk_context* pk, Rng& rng) {
  if (mbedtls_pk_setup(pk, mbedtls_pk_info_from_type(MBEDTLS_PK_ECKEY)) != 0) return false;
  return mbedtls_ecp_gen_key(MBEDTLS_ECP_DP_SECP256R1, mbedtls_pk_ec(*pk), mbedtls_ctr_drbg_random, &rng.drbg) == 0;
}

bool keyToDer(mbedtls_pk_context* pk, std::vector<uint8_t>& out) {
  std::vector<uint8_t> buf(400);
  const int len = mbedtls_pk_write_key_der(pk, buf.data(), buf.size());
  if (len <= 0) return false;
  out.assign(buf.end() - len, buf.end());  // written at the end of the buffer
  return true;
}

bool parseKey(const std::vector<uint8_t>& der, mbedtls_pk_context* pk) {
  return mbedtls_pk_parse_key(pk, der.data(), der.size(), nullptr, 0) == 0;
}

struct CertSpec {
  const char* subject;
  const char* notBefore;
  const char* notAfter;
  bool ca;
  uint32_t ip;
};

bool writeCert(const CertSpec& spec, mbedtls_pk_context* subjectKey, mbedtls_pk_context* issuerKey, const char* issuer, Rng& rng,
               std::vector<uint8_t>& out) {
  mbedtls_x509write_cert crt;
  mbedtls_x509write_crt_init(&crt);
  mbedtls_mpi serial;
  mbedtls_mpi_init(&serial);
  bool ok = false;
  do {
    uint8_t serialBytes[16];
    esp_fill_random(serialBytes, sizeof(serialBytes));
    serialBytes[0] &= 0x7F;  // positive
    serialBytes[0] |= 0x01;  // non-zero, fixed length
    if (mbedtls_mpi_read_binary(&serial, serialBytes, sizeof(serialBytes)) != 0) break;
    mbedtls_x509write_crt_set_version(&crt, MBEDTLS_X509_CRT_VERSION_3);
    mbedtls_x509write_crt_set_md_alg(&crt, MBEDTLS_MD_SHA256);
    mbedtls_x509write_crt_set_subject_key(&crt, subjectKey);
    mbedtls_x509write_crt_set_issuer_key(&crt, issuerKey);
    if (mbedtls_x509write_crt_set_subject_name(&crt, spec.subject) != 0) break;
    if (mbedtls_x509write_crt_set_issuer_name(&crt, issuer) != 0) break;
    if (mbedtls_x509write_crt_set_serial(&crt, &serial) != 0) break;
    if (mbedtls_x509write_crt_set_validity(&crt, spec.notBefore, spec.notAfter) != 0) break;
    if (mbedtls_x509write_crt_set_basic_constraints(&crt, spec.ca ? 1 : 0, spec.ca ? 0 : -1) != 0) break;
    if (mbedtls_x509write_crt_set_subject_key_identifier(&crt) != 0) break;
    if (mbedtls_x509write_crt_set_authority_key_identifier(&crt) != 0) break;
    if (spec.ca) {
      if (mbedtls_x509write_crt_set_key_usage(&crt, MBEDTLS_X509_KU_KEY_CERT_SIGN | MBEDTLS_X509_KU_CRL_SIGN) != 0) break;
      // Non-critical so that a verifier without name-constraint support still
      // accepts the chain; verifiers that support it (Chrome) enforce it.
      const std::vector<uint8_t> nc = nameConstraints();
      if (mbedtls_x509write_crt_set_extension(&crt, OID_NAME_CONSTRAINTS, MBEDTLS_OID_SIZE(OID_NAME_CONSTRAINTS), 0, nc.data(), nc.size()) != 0) break;
    } else {
      if (mbedtls_x509write_crt_set_key_usage(&crt, MBEDTLS_X509_KU_DIGITAL_SIGNATURE) != 0) break;
      if (mbedtls_x509write_crt_set_extension(&crt, OID_EKU, MBEDTLS_OID_SIZE(OID_EKU), 0, EKU_SERVER_AUTH, sizeof(EKU_SERVER_AUTH)) != 0) break;
      const std::vector<uint8_t> san = subjectAltName(spec.ip);
      if (mbedtls_x509write_crt_set_extension(&crt, OID_SAN, MBEDTLS_OID_SIZE(OID_SAN), 0, san.data(), san.size()) != 0) break;
    }
    std::vector<uint8_t> buf(DER_MAX);
    const int len = mbedtls_x509write_crt_der(&crt, buf.data(), buf.size(), mbedtls_ctr_drbg_random, &rng.drbg);
    if (len <= 0) break;
    out.assign(buf.end() - len, buf.end());
    ok = true;
  } while (false);
  mbedtls_mpi_free(&serial);
  mbedtls_x509write_crt_free(&crt);
  return ok;
}

String caSubject() { return "CN=" + host_ + " local CA,O=Irrigation controller"; }

bool saveBlob(const char* key, const std::vector<uint8_t>& data) { return store.putBytes(key, data.data(), data.size()) == data.size(); }

bool loadBlob(const char* key, std::vector<uint8_t>& out) {
  const size_t len = store.getBytesLength(key);
  if (len == 0 || len > DER_MAX) return false;
  out.resize(len);
  return store.getBytes(key, out.data(), len) == len;
}

bool pemFromDer(const char* header, const char* footer, const std::vector<uint8_t>& der, std::string& out) {
  std::vector<uint8_t> buf(der.size() * 2 + 128);
  size_t olen = 0;
  if (mbedtls_pem_write_buffer(header, footer, der.data(), der.size(), buf.data(), buf.size(), &olen) != 0) return false;
  out.append((const char*)buf.data(), olen ? olen - 1 : 0);  // olen includes the NUL
  return true;
}

void buildPem() {
  chainPem_.clear();
  keyPem_.clear();
  pemFromDer("-----BEGIN CERTIFICATE-----\n", "-----END CERTIFICATE-----\n", leafCrtDer_, chainPem_);
  pemFromDer("-----BEGIN CERTIFICATE-----\n", "-----END CERTIFICATE-----\n", caCrtDer_, chainPem_);
  pemFromDer("-----BEGIN EC PRIVATE KEY-----\n", "-----END EC PRIVATE KEY-----\n", leafKeyDer_, keyPem_);
  // mbedtls_x509_crt_parse / pk_parse_key want the terminating NUL counted for PEM.
  chainPem_.push_back('\0');
  keyPem_.push_back('\0');
}

void computeFingerprint() {
  uint8_t digest[32];
  mbedtls_sha256_ret(caCrtDer_.data(), caCrtDer_.size(), digest, 0);
  static const char hex[] = "0123456789abcdef";
  caSha_ = "";
  for (uint8_t b : digest) {
    caSha_ += hex[b >> 4];
    caSha_ += hex[b & 15];
  }
}

}  // namespace

bool begin(const String& host) {
  host_ = host;
  store.begin("tls", false);
  lastTime_ = max(store.getUInt("time", 0), buildEpoch());
  if (loadBlob("ca_key", caKeyDer_) && loadBlob("ca_crt", caCrtDer_)) {
    if (loadBlob("lf_key", leafKeyDer_) && loadBlob("lf_crt", leafCrtDer_)) {
      leafIp_ = store.getUInt("lf_ip", 0);
      leafNotBefore_ = store.getUInt("lf_nb", 0);
      leafNotAfter_ = store.getUInt("lf_na", 0);
      buildPem();
    }
    computeFingerprint();
    return true;
  }
  Serial.println("Creating this controller's certificate authority");
  Rng rng;
  mbedtls_pk_context key;
  mbedtls_pk_init(&key);
  bool ok = genKey(&key, rng) && keyToDer(&key, caKeyDer_);
  const String subject = caSubject();
  // The CA itself may be long-lived: only server certificates have a maximum validity.
  const CertSpec spec = { subject.c_str(), "20240101000000", "20491231235959", true, 0 };
  ok = ok && writeCert(spec, &key, &key, subject.c_str(), rng, caCrtDer_);
  mbedtls_pk_free(&key);
  if (!ok || !saveBlob("ca_key", caKeyDer_) || !saveBlob("ca_crt", caCrtDer_)) {
    Serial.println("Certificate authority creation FAILED");
    caKeyDer_.clear();
    caCrtDer_.clear();
    return false;
  }
  computeFingerprint();
  return true;
}

bool ensureServerCert(uint32_t ip, uint32_t epoch) {
  if (caKeyDer_.empty()) return false;
  if (epoch) noteTime(epoch);
  const bool have = !leafCrtDer_.empty();
  const bool sameIp = ip == leafIp_;
  const bool fresh = !epoch || (epoch >= leafNotBefore_ && epoch + RENEW_BEFORE_S < leafNotAfter_);
  if (have && sameIp && fresh) return false;

  const uint32_t start = (epoch ? epoch : lastTime_) - DAY_S;  // a day of slack for phone clocks
  const uint32_t end = start + LEAF_DAYS * DAY_S;
  char notBefore[15], notAfter[15];
  formatTime(start, notBefore);
  formatTime(end, notAfter);
  const String subject = "CN=" + host_ + ".local";
  const String issuer = caSubject();

  Rng rng;
  mbedtls_pk_context caKey, leafKey;
  mbedtls_pk_init(&caKey);
  mbedtls_pk_init(&leafKey);
  std::vector<uint8_t> keyDer, crtDer;
  const CertSpec spec = { subject.c_str(), notBefore, notAfter, false, ip };
  const bool ok = parseKey(caKeyDer_, &caKey) && genKey(&leafKey, rng) && keyToDer(&leafKey, keyDer) &&
                  writeCert(spec, &leafKey, &caKey, issuer.c_str(), rng, crtDer);
  mbedtls_pk_free(&caKey);
  mbedtls_pk_free(&leafKey);
  if (!ok) {
    Serial.println("Server certificate issue FAILED");
    return false;
  }
  leafKeyDer_ = keyDer;
  leafCrtDer_ = crtDer;
  leafIp_ = ip;
  leafNotBefore_ = start;
  leafNotAfter_ = end;
  saveBlob("lf_key", leafKeyDer_);
  saveBlob("lf_crt", leafCrtDer_);
  store.putUInt("lf_ip", ip);
  store.putUInt("lf_nb", start);
  store.putUInt("lf_na", end);
  buildPem();
  Serial.printf("Server certificate issued for %s.local / %u.%u.%u.%u, valid %s – %s\n", host_.c_str(), ip & 255, (ip >> 8) & 255,
                (ip >> 16) & 255, ip >> 24, notBefore, notAfter);
  return true;
}

bool ready() { return !leafCrtDer_.empty() && !chainPem_.empty(); }
const std::string& serverChainPem() { return chainPem_; }
const std::string& serverKeyPem() { return keyPem_; }
const std::vector<uint8_t>& caDer() { return caCrtDer_; }
const String& caFingerprint() { return caSha_; }
uint32_t serverNotAfter() { return leafNotAfter_; }

void noteTime(uint32_t epoch) {
  if (epoch <= lastTime_) return;
  // Persist at most about once a day to spare the flash.
  if (epoch > store.getUInt("time", 0) + DAY_S) store.putUInt("time", epoch);
  lastTime_ = epoch;
}

void erase() {
  store.clear();
  caKeyDer_.clear();
  caCrtDer_.clear();
  leafKeyDer_.clear();
  leafCrtDer_.clear();
  chainPem_.clear();
  keyPem_.clear();
  leafIp_ = leafNotBefore_ = leafNotAfter_ = 0;
}

}  // namespace certs
}  // namespace irrig
