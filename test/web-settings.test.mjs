import test from "node:test";
import assert from "node:assert/strict";
import { copyBody, formatCommand, formatPorts, freePorts, parseCapabilities, parseCommand, parseEnv, parsePorts, readSettings, runBody } from "../lib/web/settings.mjs";

test("commands keep quoted arguments and survive a round trip", () => {
  assert.deepEqual(parseCommand(`sh -c 'echo "a b"; sleep 60' --x="1 2" a\\ b ''`), ["sh", "-c", 'echo "a b"; sleep 60', "--x=1 2", "a b", ""]);
  assert.deepEqual(parseCommand("  "), []);
  assert.throws(() => parseCommand("sh -c 'oops"), /missing closing '/);
  for (const words of [["sh", "-c", "it's\nmultiline $HOME \"q\" \\n"], ["postgres", "-c", "fsync=off"], [""]]) {
    assert.deepEqual(parseCommand(formatCommand(words)), words);
  }
});

test("ports accept addresses, ranges and automatic host ports, and survive a round trip", () => {
  const bindings = parsePorts("8888:80, 127.0.0.1:5432:5432, 53:53/udp, 9000, [::1]:81:80, 8000-8010:90");
  assert.deepEqual(bindings, { "80/tcp": [{ HostPort: "8888" }, { HostPort: "81", HostIp: "::1" }],
    "5432/tcp": [{ HostPort: "5432", HostIp: "127.0.0.1" }], "53/udp": [{ HostPort: "53" }], "9000/tcp": [{ HostPort: "" }],
    "90/tcp": [{ HostPort: "8000-8010" }] });
  assert.deepEqual(parsePorts(formatPorts(bindings)), bindings);
  for (const bad of ["65536:80", "80:0", "a:80", "80:80/icmp", "1:2:3"]) assert.throws(() => parsePorts(bad), /use host:container ports/);
});

test("capabilities are normalized and checked", () => {
  assert.deepEqual(parseCapabilities("cap_ipc_lock, NET_ADMIN ipc_lock"), ["IPC_LOCK", "NET_ADMIN"]);
  assert.throws(() => parseCapabilities("NET_ADMIM"), /Unknown capability NET_ADMIM/);
  assert.deepEqual(runBody({ privileged: true, capAdd: "IPC_LOCK" }).HostConfig, { PortBindings: {}, Privileged: true });
  assert.deepEqual(runBody({ capAdd: "IPC_LOCK", capDrop: "MKNOD" }).HostConfig, { PortBindings: {}, CapAdd: ["IPC_LOCK"], CapDrop: ["MKNOD"] });
});

test("variables may have dots and dashes", () => {
  assert.deepEqual(parseEnv("discovery.type=single-node"), ["discovery.type=single-node"]);
});

const image = { Config: { Env: ["PATH=/bin", "LANG=C"], Cmd: ["run"], Entrypoint: ["/entry"], ExposedPorts: { "80/tcp": {} }, Labels: { vendor: "x" }, WorkingDir: "/srv" } };
const container = {
  Id: "abcdef123456" + "0".repeat(52), Name: "/db", Image: "sha256:1", State: { Running: true },
  Config: { Image: "team/db:1", Hostname: "abcdef123456", Env: ["PASSWORD=a=b", "KEY=line1\nline2", "PATH=/bin", "LANG=C"], Cmd: ["run"], Entrypoint: ["/entry"],
    ExposedPorts: { "80/tcp": {}, "5000/tcp": {}, "7000/tcp": {} }, WorkingDir: "/srv", User: "app",
    Labels: { vendor: "x", mine: "1", "com.docker.compose.project": "p", "org.testcontainers.sessionId": "s" } },
  HostConfig: { PortBindings: { "5000/tcp": [{ HostIp: "", HostPort: "5000" }] }, Privileged: false, CapAdd: ["CAP_IPC_LOCK"], CapDrop: null,
    Binds: ["data:/data"], NetworkMode: "backend", RestartPolicy: { Name: "always", MaximumRetryCount: 0 }, ShmSize: 1 << 28,
    MaskedPaths: ["/proc/kcore"], ReadonlyPaths: ["/proc/sys"], AutoRemove: false },
  Mounts: [{ Type: "volume", Name: "f".repeat(64), Destination: "/anonymous" }],
  NetworkSettings: { Networks: { backend: { Aliases: ["database", "abcdef123456"], IPAMConfig: { IPv4Address: "172.18.0.9" }, IPAddress: "172.18.0.9" } } },
};

test("an existing container fills the form without the image's defaults", () => {
  const s = readSettings(container, image);
  assert.deepEqual([s.name, s.image, s.ports, s.env, s.command, s.privileged, s.capAdd, s.capDrop],
    ["db", "team/db:1", "5000:5000", "PASSWORD=a=b", "", false, "IPC_LOCK", ""]);
  assert.deepEqual(s.kept, ["1 volume shared with the original", "network backend", "restart policy always", "1 multi-line variable"]);
});

test("a duplicate carries over what the form does not show", () => {
  const before = structuredClone(container);
  const body = copyBody(container, image, { ...readSettings(container, image), name: "db-2", ports: "5001:5000", privileged: true });
  assert.deepEqual(container, before, "the original's settings are not modified");
  assert.deepEqual(body.Env, ["PASSWORD=a=b", "KEY=line1\nline2"]);
  assert.deepEqual(body.Labels, { mine: "1" });
  assert.deepEqual([body.Image, body.User, body.Cmd, body.Entrypoint, body.Hostname, body.WorkingDir], ["team/db:1", "app", undefined, undefined, undefined, undefined]);
  assert.deepEqual(body.ExposedPorts, { "5000/tcp": {}, "7000/tcp": {} });
  const h = body.HostConfig;
  assert.deepEqual([h.PortBindings, h.Privileged, h.CapAdd, h.Binds, h.ShmSize, h.RestartPolicy.Name], [{ "5000/tcp": [{ HostPort: "5001" }] }, true, [], ["data:/data"], 1 << 28, "always"]);
  assert.ok(!("MaskedPaths" in h) && !("ReadonlyPaths" in h), "Docker recomputes these for a privileged container");
  assert.deepEqual(body.NetworkingConfig, { EndpointsConfig: { backend: { Aliases: ["database"] } } });
});

test("a custom entrypoint keeps the image's command, and a missing image keeps everything", () => {
  const custom = structuredClone(container);
  custom.Config.Entrypoint = ["/other"];
  assert.deepEqual(copyBody(custom, image, readSettings(custom, image)).Cmd, ["run"]);
  const orphan = readSettings(container, null);
  assert.equal(orphan.command, "run");
  assert.match(orphan.env, /PATH=\/bin/);
});

test("host ports in use move to the next free one", async () => {
  const taken = new Set(["5432/tcp", "5433/tcp", "80/tcp"]);
  const { bindings, moved } = await freePorts({ "5432/tcp": [{ HostPort: "5432" }], "1/tcp": [{ HostPort: "5434" }], "80/tcp": [{ HostIp: "", HostPort: "80" }],
    "53/udp": [{ HostPort: "80" }], "9/tcp": [{ HostPort: "" }] }, async (p, proto) => taken.has(`${p}/${proto}`));
  assert.equal(formatPorts(bindings), "5434:5432, 5435:1, 8080:80, 80:53/udp, 9");
  assert.deepEqual(moved, [{ from: 5432, to: 5434 }, { from: 5434, to: 5435 }, { from: 80, to: 8080 }]);
});
