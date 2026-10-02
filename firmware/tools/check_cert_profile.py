"""Checks the certificate profile the firmware issues (src/certs.cpp).

This is an OFF-DEVICE check of the design, not of the ESP32 itself:
  * the DER extension builders below are a line-by-line port of
    subjectAltName() / nameConstraints() / EKU_SERVER_AUTH in certs.cpp;
  * a CA and a server certificate with the same profile (P-256, SHA-256,
    397-day server validity, non-critical name constraints) are built and
    verified with cryptography's RFC 5280 / web-PKI path validation;
  * names outside the constraints must be rejected.

Run:  python tools/check_cert_profile.py      (needs: pip install cryptography)
"""

import datetime
import ipaddress
import sys

from cryptography import x509
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID, ObjectIdentifier
from cryptography.x509.verification import PolicyBuilder, Store, VerificationError

HOST = "irrig-a1b2c3"
IP = "192.168.1.57"


# ── port of certs.cpp ──────────────────────────────────────────────────────
def der_length(n):
    if n < 0x80:
        return bytes([n])
    if n < 0x100:
        return bytes([0x81, n])
    return bytes([0x82, n >> 8, n & 0xFF])


def der_tlv(tag, value):
    return bytes([tag]) + der_length(len(value)) + value


def dns_names():
    return [f"{HOST}.local", HOST, f"{HOST}.lan", f"{HOST}.home", f"{HOST}.home.arpa", f"{HOST}.localdomain"]


TAG_SEQUENCE, TAG_DNS, TAG_IP, TAG_PERMITTED = 0x30, 0x82, 0x87, 0xA0


def subject_alt_name(ip):
    names = b"".join(der_tlv(TAG_DNS, n.encode()) for n in dns_names())
    if ip:
        names += der_tlv(TAG_IP, ipaddress.IPv4Address(ip).packed)
    return der_tlv(TAG_SEQUENCE, names)


def name_constraints():
    subtrees = b""
    for n in dns_names():
        subtrees += der_tlv(TAG_SEQUENCE, der_tlv(TAG_DNS, n.encode()))
    for r in ([10, 0, 0, 0, 255, 0, 0, 0], [172, 16, 0, 0, 255, 240, 0, 0], [192, 168, 0, 0, 255, 255, 0, 0]):
        subtrees += der_tlv(TAG_SEQUENCE, der_tlv(TAG_IP, bytes(r)))
    return der_tlv(TAG_SEQUENCE, der_tlv(TAG_PERMITTED, subtrees))


EKU_SERVER_AUTH = bytes([0x30, 0x0A, 0x06, 0x08, 0x2B, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01])
OID_SAN = ObjectIdentifier("2.5.29.17")
OID_EKU = ObjectIdentifier("2.5.29.37")
OID_NC = ObjectIdentifier("2.5.29.30")


def raw(oid, value):
    return x509.UnrecognizedExtension(oid, value)


# ── build a chain with that profile ────────────────────────────────────────
def build(now):
    ca_key = ec.generate_private_key(ec.SECP256R1())
    ca_key_holder["key"] = ca_key
    ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, f"{HOST} local CA"), x509.NameAttribute(NameOID.ORGANIZATION_NAME, "Irrigation controller")])
    ca = (
        x509.CertificateBuilder()
        .subject_name(ca_name)
        .issuer_name(ca_name)
        .public_key(ca_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(datetime.datetime(2024, 1, 1, tzinfo=datetime.timezone.utc))
        .not_valid_after(datetime.datetime(2049, 12, 31, 23, 59, 59, tzinfo=datetime.timezone.utc))
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .add_extension(x509.KeyUsage(False, False, False, False, False, True, True, False, False), critical=True)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(ca_key.public_key()), critical=False)
        .add_extension(raw(OID_NC, name_constraints()), critical=False)
        .sign(ca_key, hashes.SHA256())
    )
    leaf_key = ec.generate_private_key(ec.SECP256R1())
    start = now - datetime.timedelta(days=1)
    leaf = (
        x509.CertificateBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, f"{HOST}.local")]))
        .issuer_name(ca_name)
        .public_key(leaf_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(start)
        .not_valid_after(start + datetime.timedelta(days=397))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=False)
        .add_extension(x509.KeyUsage(True, False, False, False, False, False, False, False, False), critical=True)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(leaf_key.public_key()), critical=False)
        .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), critical=False)
        .add_extension(raw(OID_EKU, EKU_SERVER_AUTH), critical=False)
        .add_extension(raw(OID_SAN, subject_alt_name(IP)), critical=False)
        .sign(ca_key, hashes.SHA256())
    )
    return ca, leaf


def main():
    now = datetime.datetime.now(datetime.timezone.utc)
    ca, leaf = build(now)
    # The raw DER parses back into the intended structures.
    leaf = x509.load_der_x509_certificate(leaf.public_bytes(serialization_der()))
    ca = x509.load_der_x509_certificate(ca.public_bytes(serialization_der()))
    san = leaf.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
    assert san.get_values_for_type(x509.DNSName) == dns_names(), san
    assert san.get_values_for_type(x509.IPAddress) == [ipaddress.IPv4Address(IP)], san
    assert list(leaf.extensions.get_extension_for_class(x509.ExtendedKeyUsage).value) == [ExtendedKeyUsageOID.SERVER_AUTH]
    nc = ca.extensions.get_extension_for_class(x509.NameConstraints).value
    assert [g.value for g in nc.permitted_subtrees if isinstance(g, x509.DNSName)] == dns_names(), nc
    assert len([g for g in nc.permitted_subtrees if isinstance(g, x509.IPAddress)]) == 3, nc
    print("ok   extensions decode as intended (SAN, EKU, name constraints)")

    store = Store([ca])
    verifier = lambda name: PolicyBuilder().store(store).time(now).build_server_verifier(name)  # noqa: E731
    for name in [x509.DNSName(f"{HOST}.local"), x509.DNSName(HOST), x509.DNSName(f"{HOST}.lan"), x509.IPAddress(ipaddress.IPv4Address(IP))]:
        verifier(name).verify(leaf, [])
        print(f"ok   chain verifies for {name.value}")

    failures = 0
    for name in [x509.DNSName("bank.example"), x509.DNSName("other.local"), x509.IPAddress(ipaddress.IPv4Address("192.168.1.99"))]:
        try:
            verifier(name).verify(leaf, [])
            print(f"FAIL server certificate accepted for {name.value}")
            failures += 1
        except VerificationError:
            print(f"ok   refused for {name.value}")

    # Even a certificate this CA signs for another site is refused, because of
    # the CA's own name constraints. That is what limits the trust a phone grants
    # by installing it.
    for rogue_name, rogue_ip in [("bank.example", None), (f"{HOST}.local", "8.8.8.8")]:
        rogue = forge(ca_key_holder["key"], ca, rogue_name, rogue_ip, now)
        target = x509.DNSName(rogue_name) if not rogue_ip else x509.IPAddress(ipaddress.IPv4Address(rogue_ip))
        try:
            verifier(target).verify(rogue, [])
            print(f"FAIL a certificate for {target.value} signed by the controller CA was accepted")
            failures += 1
        except VerificationError:
            print(f"ok   CA-signed certificate for {target.value} refused (name constraints)")
    return failures


ca_key_holder = {}


def forge(ca_key, ca, name, ip, now):
    key = ec.generate_private_key(ec.SECP256R1())
    sans = [x509.DNSName(name)] + ([x509.IPAddress(ipaddress.IPv4Address(ip))] if ip else [])
    return (
        x509.CertificateBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)]))
        .issuer_name(ca.subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=30))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=False)
        .add_extension(x509.KeyUsage(True, False, False, False, False, False, False, False, False), critical=True)
        .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), critical=False)
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .add_extension(x509.SubjectAlternativeName(sans), critical=False)
        .sign(ca_key, hashes.SHA256())
    )


def serialization_der():
    from cryptography.hazmat.primitives.serialization import Encoding

    return Encoding.DER


if __name__ == "__main__":
    sys.exit(1 if main() else 0)
