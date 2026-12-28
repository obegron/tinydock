# Effect's PostgreSQL tests

The library [Effect](https://github.com/Effect-TS/effect) has 256 tests that need a real PostgreSQL. They start 31
servers, one for each group of tests. We run them unchanged, with the time limits that Effect chose. Each group gets
its own copy of a saved computer in which PostgreSQL already runs. It has been our yardstick since December 2026:

| Date | tinydock | How | Time | Passed |
| --- | --- | --- | ---: | ---: |
| 17 December | before the first release | one file after another | 404 s | 239 |
| 17 December | the same, longer time limits, `--maxConcurrency=1` | one file after another | 484 s | 256 |
| 24 December | 0.6.1, JIT | files at the same time | 79 to 81 s | 255 or 256 |
| 24 December | what became 0.8.0, JIT | divided | 46 to 48 s | 256 |
| 25 December | 0.9.0, JIT | divided | 42 to 43 s | 256 |
| 26 December | 0.28.0, JIT | divided | 38 s | 256 |
| 28 December | 0.39.0, JIT | divided | **34 to 36 s** | 256 |

All on one laptop with a Ryzen 7 5800H (8 cores), and nothing else running in the later rows. The JIT is on by default
now. *Divided* means that groups of the two slowest files run in processes of their own, because Vitest runs them one
after another. The tests are the same.

**Is that faster than Docker?** We don't know. Docker took 102 s on 17 December with one file after another, when
tinydock took 484 s. We have not run Docker with the files divided. It would gain from that too, and a single query is
much faster there, because nothing is emulated.

## What made the difference

- **Restore, don't start.** A copy is ready in under a second. In the first version that took 5 s, of which 3 s were
  spent unpacking memory.
- **Unpack once.** Since 0.39.0, all processes share one unpacked copy of the memory (`keepMemory`). That saved 17% of
  the CPU.
- **The JIT.** It turns the guest's code into WebAssembly. Copies that run at the same time share what it has made.
- **Use all cores, but not at once.** When everything started together, the computer was full for the first seconds,
  and tests missed their limits. `divided.sh` starts the longest groups first and the others a little later. Three
  tests at a time instead of two were no faster, and failed more often.
- **A faster allocator.** With musl's `malloc` in the Alpine image, the largest test missed its limit of 60 s. The
  snapshot is made with jemalloc (`TD_PG_JEMALLOC=1`).

## What limits it now

One test, "stores a batch with more ids than one statement can bind", writes 65,536 rows. It decides the total: the
others are done before it. Shorter restores no longer help here, only faster queries do.

## Advice for your own tests

- Save the server running, with its schema. [Testcontainers](testcontainers.md) has a complete example.
- Look for the one file that takes longest, and divide it. More copies than the computer has cores for make every
  test slower.
- Many restores of one snapshot save CPU with `keepMemory: true`, also in several processes at once. These tests use
  it. See the [Node.js guide](node-api.md).
- When a test misses a limit of 5 s, look at the load of the computer first. Try the test alone.
- Before you compare two versions, close other programs, make more than one snapshot for each version, and change the
  order of the runs. Two snapshots made the same way can differ by a few percent.

## Do it yourself

The [steps are here](../tools/effect-pg/README.md). `tools/effect-pg/divided.sh SNAPSHOT_DIR` gives the time in the
last row.

The first version of this page has the detailed measurements of December 2026, of restores, the network and bulk
writes: [as it was in v0.31.1](https://github.com/obegron/tinydock/blob/v0.31.1/docs/effect-postgres.md). Most of what
it found slow has been fixed since.
