import { setTimeout as sleep } from "node:timers/promises";

// The entrypoint's temporary initdb server only accepts Unix sockets.
// Require a query over TCP before snapshotting the final server.
export async function waitForPostgres({ query, inspect, signal, log, timeoutMs }) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  let marker = "container-started";
  try {
    for (;;) {
      deadline.throwIfAborted();
      try {
        return await query(deadline);
      } catch (error) {
        if (error.code !== 2 || deadline.aborted) throw error;
      }
      const state = await inspect(deadline);
      if (!state.Running) throw new Error(`PostgreSQL container ${state.Status} (exit ${state.ExitCode})`);
      marker = "waiting-for-tcp-query";
      log(marker);
      await sleep(1000, undefined, { signal: deadline });
    }
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.aborted) throw new Error(`PostgreSQL timed out after ${timeoutMs} ms (last marker ${marker})`,
      { cause: error });
    throw error;
  }
}
