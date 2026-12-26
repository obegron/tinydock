import assert from "node:assert/strict";
import test from "node:test";
import { compareStates, diffText, parseState } from "../lib/diff.mjs";

const state = ({ packages = "", files = "", firewall = "", settings = "", mounts = "", ports = "", docker = "", end = "@@end" }) =>
  parseState(["@@packages", packages, "@@firewall", firewall, "@@settings", settings, "@@mounts", mounts, "@@ports", ports, "@@docker", docker, "@@files", files, end].join("\n"));
const file = (name, { mode = "-rw-r--r--", size = 5, time = "10:00:00", uid = 0 } = {}) => `${mode}    1 ${uid}        0               ${size} 2026-12-26 ${time} +0000 ${name}`;
const old = state({
  packages: "P:musl\nV:1\nF:lib\nR:ld.so\n",
  files: ["/etc:", "total 1", file("hosts"), file("passwd"), file("with -> arrow x"), file("gone"), "", file("/bin", { mode: "lrwxrwxrwx" }) + " -> usr/bin", "/opt:", "total 0"].join("\n"),
  firewall: "*filter\n:INPUT ACCEPT [5:300]\n-A DOCKER -d 172.17.0.2/32 -j ACCEPT\nCOMMIT",
  settings: "vm/swappiness:60\nfs/file-nr:100\t0\t9",
  mounts: "root / tmpfs rw 0 0\noverlay /var/lib/docker/overlay2/a/merged overlay rw 0 0",
  ports: "tcp        0      0 0.0.0.0:22              0.0.0.0:*               LISTEN      5/sshd: listener",
  docker: '[{"Id":"1","Names":["/web"],"Image":"nginx","State":"running"}]\n[]\n{"Volumes":null}\n[]',
});

test("what has changed is listed once, with the files of a package counted", () => {
  const now = state({
    packages: "P:musl\nV:1\nF:lib\nR:ld.so\n\nP:jq\nV:1.8\nF:usr/bin\nR:jq\n",
    files: ["/etc:", file("hosts", { time: "10:00:09" }), file("passwd", { size: 9, mode: "-rw-------", uid: 7 }), file("with -> arrow x"), file("/bin", { mode: "lrwxrwxrwx" }) + " -> bin2", "/usr/bin:", file("jq"),
      "/opt:", file("a b", { mode: "drwxr-xr-x" }), "/opt/a b:", file("c", { mode: "drwxr-xr-x" }), "/opt/a b/c:", file("d e\x1b[31m")].join("\n"),
    firewall: "*filter\n:INPUT DROP [9:900]\n-A DOCKER -d 172.17.0.3/32 -j ACCEPT\n-A INPUT -p tcp --dport 9 -j DROP\nCOMMIT",
    settings: "vm/swappiness:5\nfs/file-nr:200\t0\t9",
    mounts: "root / tmpfs rw 0 0\noverlay /var/lib/docker/overlay2/b/merged overlay rw 0 0\nt /srv tmpfs rw 0 0",
    ports: "tcp        0      0 0.0.0.0:22              0.0.0.0:*               LISTEN      99/sshd: listener\nudp        0      0 0.0.0.0:53              0.0.0.0:*                           7/dns",
    docker: '[{"Id":"1","Names":["/web"],"Image":"nginx","State":"exited"},{"Id":"2","Names":["/db"],"Image":"pg","State":"running"}]\n[]\n{"Volumes":[{"Name":"v","CreatedAt":"x"}]}\n[]',
  });
  const found = compareStates(old, now);
  assert.equal(diffText(found, { all: true }), `Docker
  ~ container web  nginx, running -> nginx, exited
  + container db  pg, running
  + volume v

Packages
  + jq  1.8

Files
  ~ /bin  link to bin2
  - /etc/gone  5 bytes
  ~ /etc/hosts  same size
  ~ /etc/passwd  mode rw-r--r-- to rw-------, owner 0:0 to 7:0, 5 to 9 bytes
  + /opt/a b/  1 file
      /opt/a b/c/d e?[31m
  and 1 of the packages above

Firewall (iptables)
  + filter INPUT policy DROP
  + filter -A INPUT -p tcp --dport 9 -j DROP
  - filter INPUT policy ACCEPT

Kernel settings
  ~ vm.swappiness  60 -> 5

Mounts
  + /srv  tmpfs of t

Listening ports
  + udp *:53  dns`);
  assert.match(diffText(found, { most: 2 }), /and 3 more, see --all/);
});

test("nothing has changed, or there were too many files", () => {
  assert.deepEqual(compareStates(old, old), { changes: [], ofPackages: 0, incomplete: false });
  assert.equal(diffText(compareStates(old, state({ ...{}, end: "" }))).includes("too many to compare"), true);
});
