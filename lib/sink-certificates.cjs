// Certificates for the sites that a VM asks for with --network sink. Node.js can
// sign but not write certificates, so this puts the few parts together (X.509, DER).
"use strict";
const { createHash, generateKeyPairSync, randomBytes, sign } = require("node:crypto");
const { isIPv4 } = require("node:net");

function der(tag, ...parts) {
  const body = Buffer.concat(parts.map(part => Buffer.from(part))), size = body.length;
  const length = size < 128 ? [size] : size < 256 ? [0x81, size] : [0x82, size >> 8, size & 255];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}
const seq = (...parts) => der(0x30, ...parts);
const oid = (...bytes) => der(6, bytes);
const ECDSA_SHA256 = seq(oid(0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 2));
const name = text => seq(der(0x31, seq(oid(0x55, 4, 3), der(12, Buffer.from(text.slice(0, 64))))));
// Valid for all dates that `tinydock clock` can set. X.509 has another type for those from 2050 on.
const VALID = seq(der(0x17, Buffer.from("010901000000Z")), der(0x18, Buffer.from("21000101000000Z")));
const extension = (id, value, critical) => seq(oid(0x55, 0x1d, id), ...(critical ? [der(1, [255])] : []), der(4, value));
const keyId = key => createHash("sha1").update(key.export({ type: "spki", format: "der" }).subarray(-65)).digest();
const pem = data => `-----BEGIN CERTIFICATE-----\n${data.toString("base64").replace(/.{1,64}/g, "$&\n")}-----END CERTIFICATE-----\n`;

function certificate({ subject, issuer, key, by, extensions }) {
  const serial = randomBytes(12);
  serial[0] = 1 + serial[0] % 127; // positive
  const content = seq(der(0xa0, der(2, [2])), der(2, serial), ECDSA_SHA256, name(issuer), VALID,
    name(subject), key.export({ type: "spki", format: "der" }), der(0xa3, seq(...extensions)));
  return pem(seq(content, ECDSA_SHA256, der(3, [0], sign("sha256", content, by))));
}

class Certificates {
  constructor() {
    this.issuer = "tinydock sink";
    this.own = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.site = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.siteKey = this.site.privateKey.export({ type: "pkcs8", format: "pem" });
    this.known = new Map();
    this.ca = certificate({ subject: this.issuer, issuer: this.issuer, key: this.own.publicKey, by: this.own.privateKey, extensions: [
      extension(19, seq(der(1, [255])), true), extension(15, der(3, [1, 6]), true), extension(14, der(4, keyId(this.own.publicKey)))] });
  }

  // host: a name or an IPv4 address
  for(host) {
    let cert = this.known.get(host);
    if (!cert) {
      const alternative = isIPv4(host) ? der(0x87, host.split(".").map(Number)) : der(0x82, Buffer.from(host, "latin1"));
      cert = certificate({ subject: host, issuer: this.issuer, key: this.site.publicKey, by: this.own.privateKey, extensions: [
        extension(19, seq(), true), extension(15, der(3, [7, 0x80]), true), extension(37, seq(oid(0x2b, 6, 1, 5, 5, 7, 3, 1))), extension(17, seq(alternative)),
        extension(14, der(4, keyId(this.site.publicKey))), extension(35, seq(der(0x80, keyId(this.own.publicKey))))] });
      if (this.known.size > 1000) this.known.clear();
      this.known.set(host, cert);
    }
    return { key: this.siteKey, cert };
  }
}
module.exports = { Certificates };
