// Copy next to vitest.config.ts in the isolated Effect checkout.
import config from "./vitest.config.ts"

const project = config.test.projects.find((p) => p.test?.name === "@effect/sql-pg")
if (!project || !process.env.TD_PG_FIXTURE || !process.env.TD_PG_SNAPSHOT) {
  throw new Error("Expected Effect sql-pg and Tinydock fixture paths")
}
const limit = process.env.TD_PG_CONCURRENCY
if (limit !== undefined) {
  if (!/^[1-9]\d*$/.test(limit) || !Number.isSafeInteger(Number(limit)) || process.env.TD_PG_SERIAL === "1") {
    throw new Error("Set TD_PG_CONCURRENCY to a positive integer without TD_PG_SERIAL=1")
  }
  project.test.maxConcurrency = Number(limit)
}
if (process.env.TD_PG_LONG_TIMEOUTS === "1") {
  // The transform below depends on this variable, which Vitest's module
  // cache key ignores. Keep patched modules out of the default cache.
  config.test.fsModuleCachePath = "node_modules/.vitest-cache-td-long"
}
project.plugins = [...(project.plugins ?? []), {
  name: "tinydock-pg-fixture",
  enforce: "pre",
  transform(code, id) {
    // Diagnostic run only. Vitest's default timeout cannot override the
    // explicit deadline on the 65,536-ID batch test.
    if (process.env.TD_PG_LONG_TIMEOUTS === "1" &&
        id.endsWith("/effect/test/eventlog/SqlEventLogServerEncryptedStorageTest.ts")) {
      const batch = code.indexOf('it.effect("stores a batch with more ids than one statement can bind"')
      const deadline = code.indexOf("timeout: 60_000", batch)
      if (batch < 0 || deadline < 0) throw new Error("Unexpected batch test")
      return code.slice(0, deadline) + code.slice(deadline).replace("timeout: 60_000", "timeout: 300_000")
    }
    if (!id.endsWith("/packages/sql/pg/test/utils.ts")) return
    const start = code.indexOf('new PostgreSqlContainer("postgres:14-alpine")')
    const end = code.indexOf(".start()", start)
    const release = "(container) => releasePgContainer(container.getId())"
    if (start < 0 || end < 0 || !code.includes(release)) throw new Error("Unexpected PostgreSQL fixture")
    return 'import { createRequire } from "node:module"\n' +
      code.slice(0, start) + 'createRequire(import.meta.url)(process.env.TD_PG_FIXTURE)' +
      code.slice(end).replace(release,
        '(container) => Effect.promise(() => lifecycle(container.getId(), "remove", () => container.close()))')
  }
}]
export default config
