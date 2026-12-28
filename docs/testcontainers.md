# Testcontainers

## The simple way

```sh
npx tinydock -- npm test
```

This starts a Linux computer with Docker, runs your tests with `DOCKER_HOST` set to it, and stops it. It
works with Testcontainers in every language, and nothing in your tests changes. The first container
takes a while: the image is downloaded and unpacked, and the server starts on an emulated processor.

## Fast from the second run, in Node.js

Let PostgreSQL start once, and save the whole computer while it runs. Each `npm test` then gets a fresh
copy of it. With the example below, on a laptop, the first run took 53 s and later ones 2 s.

```sh
npm install --save-dev tinydock testcontainers @testcontainers/postgresql pg
```

**`test/database.js`** starts the container. With `withReuse()`, the tests find the one that is running
already:

```js
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { Wait } from "testcontainers";
import pg from "pg";

export async function database() {
  const container = await new PostgreSqlContainer("postgres:17-alpine")
    .withReuse()
    // The usual check runs a program in the container four times a second, which is slow here.
    .withHealthCheck({ test: ["NONE"] })
    .withWaitStrategy(Wait.forLogMessage(/ready to accept connections/, 2))
    .start();
  return new pg.Pool({ connectionString: container.getConnectionUri() });
}
```

**`test/prepare.js`** runs once, before the computer is saved:

```js
import { database } from "./database.js";

const db = await database();
await db.query("create table users (name text)");
await db.query("insert into users values ('ada')");
await db.end();
```

**`test/run.js`** is what `npm test` calls:

```js
import { fixture } from "tinydock";

const computer = fixture(".tinydock/tests", {
  prepare: ["node", "test/prepare.js"],
  files: ["test/prepare.js", "test/database.js"],   // a change of these prepares it again
});
process.exitCode = await computer.test(["node", "--test", "test/*.test.js"]);
```

**`test/users.test.js`** is an ordinary test:

```js
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { database } from "./database.js";

let db;
before(async () => { db = await database(); });
after(() => db.end());
beforeEach(() => db.query("truncate users; insert into users values ('ada')"));

test("adds a user", async () => {
  await db.query("insert into users values ('grace')");
  assert.equal((await db.query("select * from users")).rowCount, 2);
});
```

In `package.json`, set `"type": "module"` and `"scripts": { "test": "node test/run.js" }`.

- Each `npm test` begins with the saved state, whatever the last one did. Tests of one run share the
  computer, so they reset the tables. For a computer of its own for every test, see
  [A server for each test](node-api.md#a-server-for-each-test).
- `prepare` and `test` set `DOCKER_HOST`, turn on the reuse of containers, and turn off Ryuk. The computer is
  thrown away with everything in it, so nothing needs to be cleaned up.
- `.tinydock` is about 200 MB, and git ignores it. It holds the memory of the computer, with the password of
  the database. Delete the folder to begin anew, for example for a newer image with the same name.

## Fast from the second run, in other languages

Mark the container for reuse, save once, and test as often as you like:

```sh
tinydock snapshot save ./rabbit -- mvn test -Dtest=RabbitMqTest
tinydock snapshot test ./rabbit -- mvn test
```

More about this, with several test files at the same time:
[Testcontainers with snapshots](node-api.md#testcontainers-with-snapshots).

## When it is slow

- **Readiness checks** that run a program in the container, such as `pg_isready` or `curl`, can take longer than
  the server itself. Wait for a line in the log or for a port instead.
- **Time limits:** a large server can need more than the usual 60 seconds at its first start. Raise the limit
  with `withStartupTimeout`, or save it running.
- **Many restores of one snapshot**, in one program or several at once: `restore` with
  [`keepMemory: true`](node-api.md) unpacks it only once.
- `tinydock wait` and `tinydock why` tell what is missing when a server does not come up. See
  [the guide](agents.md).
