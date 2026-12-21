import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseNameserver, FALLBACK_DNS, hostNameserver } from "../lib/host-dns.mjs";

const noFile = () => { throw new Error("ENOENT"); };

test("uses the first IPv4 host resolver the guest can reach", () => {
  assert.deepEqual(hostNameserver({ servers: ["::1", "[fe80::1]:53", "192.168.0.27", "10.0.0.1"], readFile: noFile }),
    { ip: "192.168.0.27", source: "host resolver" });
  assert.equal(hostNameserver({ servers: ["10.1.2.3:53"], readFile: noFile }).ip, "10.1.2.3");
  assert.equal(hostNameserver({ servers: ["10.1.2.3:5353", "10.9.9.9"], readFile: noFile }).ip, "10.9.9.9");
});

test("a loopback stub resolver falls back to systemd-resolved's upstream servers", () => {
  const files = { "/run/systemd/resolve/resolv.conf": "# managed\nnameserver 127.0.0.1\nnameserver 172.16.0.53\nnameserver 1.1.1.1\n" };
  const got = hostNameserver({ servers: ["127.0.0.53"], readFile: f => { if (f in files) return files[f]; throw new Error("ENOENT"); } });
  assert.deepEqual(got, { ip: "172.16.0.53", source: "/run/systemd/resolve/resolv.conf" });
});

test("without a usable resolver the VM gets the fallback and the reason", () => {
  assert.deepEqual(hostNameserver({ servers: ["127.0.0.53", "::1"], readFile: noFile }),
    { ip: FALLBACK_DNS, source: "fallback", found: ["127.0.0.53", "::1"] });
});

test("--dns wins over DNS_SERVER_IP, which wins over the host", () => {
  const detect = () => ({ ip: "192.168.0.1", source: "host resolver" });
  assert.deepEqual(chooseNameserver({ flag: "9.9.9.9", relayEnv: { DNS_SERVER_IP: "1.1.1.1" }, env: {}, detect }), { ip: "9.9.9.9", source: "--dns" });
  assert.equal(chooseNameserver({ relayEnv: { DNS_SERVER_IP: "1.1.1.1" }, env: { DNS_SERVER_IP: "8.8.4.4" }, detect }).source, "--relay-env");
  assert.equal(chooseNameserver({ env: { DNS_SERVER_IP: "8.8.4.4" }, detect }).ip, "8.8.4.4");
  assert.equal(chooseNameserver({ env: {}, detect }).ip, "192.168.0.1");
  assert.throws(() => chooseNameserver({ flag: "dns.example", detect }), /IPv4/);
});

test("the host search list comes from the last search or domain line", async () => {
  const { parseSearch, chooseSearch } = await import("../lib/host-dns.mjs");
  assert.deepEqual(parseSearch("domain old.example\nnameserver 127.0.0.53\nsearch corp.example lab.corp.example\n"),
    ["corp.example", "lab.corp.example"]);
  assert.deepEqual(parseSearch("search .\n"), []);
  assert.deepEqual(parseSearch("search a b c d e f g h\n").length, 6);
  assert.deepEqual(parseSearch("search ok.example bad;rm\n"), ["ok.example"]);
  assert.deepEqual(chooseSearch({ detect: () => ["host.example"] }), { list: ["host.example"], source: "host" });
  assert.deepEqual(chooseSearch({ flag: "a.example, b.example", detect: () => assert.fail() }).list, ["a.example", "b.example"]);
  assert.deepEqual(chooseSearch({ flag: "", detect: () => assert.fail() }).list, []);
  assert.throws(() => chooseSearch({ flag: "a.example,$(reboot)" }), /not a domain/);
});

test("--resolv-conf supplies server and search, and the flags still win", async () => {
  const { readResolvConf, chooseNameserver, chooseSearch } = await import("../lib/host-dns.mjs");
  const files = {
    "/vpn.conf": "# vpn\nnameserver 127.0.0.1\nnameserver ::1\nnameserver 10.8.0.1\nsearch corp.example\n",
    "/stub.conf": "nameserver 127.0.0.53\nsearch x.example\n",
  };
  const read = f => { if (f in files) return files[f]; throw new Error("ENOENT"); };
  const conf = readResolvConf("/vpn.conf", read);
  assert.deepEqual(conf, { file: "/vpn.conf", ip: "10.8.0.1", search: ["corp.example"] });
  const detect = () => assert.fail("host not consulted");
  assert.deepEqual(chooseNameserver({ conf, relayEnv: { DNS_SERVER_IP: "1.1.1.1" }, env: {}, detect }), { ip: "10.8.0.1", source: "/vpn.conf" });
  assert.equal(chooseNameserver({ flag: "9.9.9.9", conf, detect }).ip, "9.9.9.9");
  assert.deepEqual(chooseSearch({ conf, detect }), { list: ["corp.example"], source: "/vpn.conf" });
  assert.deepEqual(chooseSearch({ flag: "", conf, detect }).list, []);
  assert.throws(() => readResolvConf("/stub.conf", read), /no IPv4 nameserver.*127\.0\.0\.53/);
  assert.throws(() => readResolvConf("/missing.conf", read), /cannot read/);
});
