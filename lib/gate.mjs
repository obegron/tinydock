import { setTimeout as sleep } from "node:timers/promises";

// These answer for as long as something runs, or are the start of much work.
const LONG = /\/(events|wait|attach|stats|build|load|get|export|archive|push|session)$|\/logs$|\/exec\/[^/]+\/start$|\/images\/create$/;

// Docker's API while a checkpoint or reset breaks all connections to the VM. Short
// requests that have begun may finish, and new ones wait instead of failing.
export function requestGate() {
  const short = new Set();
  let opened;
  return {
    // Before a request goes to the VM.
    async enter(req, res) {
      while (opened) await opened;
      if (!res || LONG.test(req.url.split("?")[0])) return;
      short.add(res);
      res.once("close", () => short.delete(res));
      if (res.destroyed) short.delete(res);
    },
    // Returns the function that opens it again.
    async close(patience = 1000) {
      const { promise, resolve } = Promise.withResolvers(), before = opened;
      opened = promise;
      await before;
      for (const end = performance.now() + patience; short.size && performance.now() < end;) await sleep(10);
      return () => { if (opened === promise) opened = undefined; resolve(); };
    },
  };
}
