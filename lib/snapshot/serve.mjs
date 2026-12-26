// One VM from a snapshot for copies.mjs, which ends it by closing the channel.
import { restore } from "./api.mjs";

const controller = new AbortController();
process.on("SIGINT", () => {}); // Ctrl-C is for tinydock, which then ends this one
process.on("disconnect", () => controller.abort(new Error("stopped")));

// The ports of the snapshot can be in use, by the VM it was saved from or by
// another copy. The other addresses of this computer have the same ports free.
const addresses = process.platform === "darwin" ? ["127.0.0.1"] : Array.from({ length: 9 }, (_, i) => `127.0.0.${i + 1}`);

process.once("message", async ({ dir, ...options }) => {
  try {
    let vm;
    for (const bind of addresses) {
      try { vm = await restore(dir, { port: 0, ...options, bind, signal: controller.signal }); break; }
      catch (error) { if (error.code !== "EADDRINUSE" || bind === addresses.at(-1)) throw error; }
    }
    const { hostname } = new URL(vm.dockerHost);
    const containers = await (await fetch(vm.dockerHost.replace("tcp:", "http:") + "/containers/json")).json();
    const ports = [...new Set(containers.flatMap(c => c.Ports ?? []).filter(p => p.PublicPort && p.Type === "tcp").map(p => p.PublicPort))];
    process.send({ state: "running", name: vm.name, dockerHost: vm.dockerHost, ports: ports.map(port => `${hostname}:${port}`) });
    const reason = await vm.closed;
    if (!controller.signal.aborted) process.send({ error: reason.message }, () => process.exit(1));
    else process.exit();
  } catch (error) {
    if (process.connected) process.send({ error: error.message }, () => process.exit(1)); else process.exit();
  }
});
