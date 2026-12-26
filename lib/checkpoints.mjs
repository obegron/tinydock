// Checkpoints from the side of the launcher: closes connections to the VM
// before, and brings its clock, network and published ports up to date after.
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { closeRelayConnections, reconnect } from "./snapshot/network.mjs";

const clock = "tdio reseed || exit $?; { tdio clock 2>/dev/null || hwclock -s -u; }";
// A connection that the VM closed would otherwise be in its list for a minute,
// and a checkpoint would wait for it. Best set when the VM starts.
export const forgetClosed = "echo 0 > /proc/sys/net/ipv4/tcp_max_tw_buckets";

// dns: resolv.conf for the VM. forwards(): the AutoForward, if there is one.
export function checkpoints({ vm, relay, ip, dns, disk, forwards = () => {} }) {
  let last = Promise.resolve(), state = "none";
  const inTurn = step => () => (last = last.catch(() => {}).then(() => {
    if (vm.paused) throw new Error("the VM is paused. Continue with tinydock resume");
    return step();
  }));

  async function guest(script) {
    const { rc, output } = await vm.run(script);
    if (rc !== 0) throw new Error(`Guest command failed (${rc}): ${output.trim()}`);
  }

  return {
    checkpoint: inTurn(async () => {
      if (vm.jobs.size) throw new Error("the VM is still busy, for example with an image. Try again when it is done");
      const begin = performance.now();
      await guest(forgetClosed);
      // Later the VM would wait for these connections, which nobody has any more.
      const reopen = await relay?.closeConnections();
      try {
        if (relay) await closeRelayConnections(vm, 700);
        // Beside the disk, where there is room for what it holds.
        const undo = disk && path.join(disk.overlay ? os.tmpdir() : path.dirname(disk.path), `.tinydock-undo-${randomUUID()}`);
        const { bytes } = await vm.checkpoint(undo);
        state = "saved";
        return { ms: Math.round(performance.now() - begin), bytes };
      } finally {
        await reopen?.();
        await forwards()?.rewatch();
      }
    }),
    reset: inTurn(async () => {
      if (state === "none") throw new Error("there is no checkpoint yet");
      if (state === "broken") throw new Error("an earlier reset failed. Start the VM again");
      const begin = performance.now();
      state = "broken";
      relay?.forgetIP(ip);
      const result = await vm.revert().catch(error => {
        // The last checkpoint failed after it had dropped the one before. The VM runs on.
        if (/has no checkpoint/.test(error.message)) state = "none";
        throw error;
      });
      await guest(clock + (relay ? " || exit $?\n" + reconnect(ip, process.env, dns) : ""));
      await relay?.waitForIP(ip);
      await forwards()?.rewatch();
      state = "saved";
      return { ms: Math.round(performance.now() - begin), ...result };
    }),
  };
}

// For a VM or cluster that runs in another terminal. Without a connection,
// status is undefined and text says why.
export function ask({ host, port, method = "POST", path }) {
  return new Promise((resolve, reject) => {
    http.request({ host, port, method, headers: { "X-Tinydock": "1" }, path }, res => {
      let text = "";
      res.setEncoding("utf8").on("data", data => { text += data; }).on("end", () => {
        let answer;
        try { answer = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, text, answer });
      }).on("error", reject);
    }).on("error", reject).end();
  }).catch(error => ({ text: error.message }));
}

// Where it listens, from the options or DOCKER_HOST.
export function dockerAddress(opt, env = process.env) {
  const from = /^(?:tcp|http):\/\/(\[[^\]]+\]|[^:/]+):(\d+)\/?$/.exec(env.DOCKER_HOST ?? "");
  return { host: opt.bind ?? from?.[1].replace(/^\[|\]$/g, "") ?? "127.0.0.1", port: opt.port ?? from?.[2] ?? "2375" };
}
