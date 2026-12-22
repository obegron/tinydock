import test from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { GenericContainer, Wait } from "testcontainers";

test("Testcontainers runs inside restored Docker and forwards TCP", async t => {
  const guest = new URL(process.env.DOCKER_HOST.replace("tcp:", "http:"));
  const c = await new GenericContainer("tinydock-probe:1")
    .withCommand(["/bin/busybox", "sh", "-ec",
      "/bin/busybox --install -s /bin; exec /bin/busybox nc -lk -p 8080 -e /bin/cat"])
    .withExposedPorts(8080)
    .withWaitStrategy(Wait.forListeningPorts().withStartupTimeout(30000))
    .start();
  t.after(() => c.stop());
  const info = await fetch(new URL("/containers/" + c.getId() + "/json", guest));
  assert.equal(info.status, 200);
  assert.equal((await info.json()).Id, c.getId());
  const running = await (await fetch(new URL("/containers/json", guest))).json();
  assert.equal(running.some(item => item.Image.includes("ryuk")), process.env.EXPECT_RYUK === "1");
  const socket = connect(c.getMappedPort(8080), c.getHost());
  t.after(() => socket.destroy());
  socket.setTimeout(10000, () => socket.destroy(new Error("Echo timed out")));
  socket.write("hello\n");
  let reply = "";
  for await (const chunk of socket) {
    reply += chunk.toString();
    if (reply.includes("\n")) break;
  }
  assert.equal(reply, "hello\n");
});
