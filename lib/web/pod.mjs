import { WebSocket } from "ws";

// Logs of a pod, or a shell in it. kube is the Kubernetes connection of a
// cluster, id is NAMESPACE/NAME.
export async function connectPod(ws, kube, mode, id, { timestamps = false } = {}) {
  if (!kube) throw new Error("No Kubernetes");
  const [namespace, name] = id.split("/"), base = `/api/v1/namespaces/${namespace}/pods/${name}`;
  // The page can be gone after each wait, and has told so then.
  const gone = () => ws.readyState !== WebSocket.OPEN;
  const { spec } = await kube.api("GET", base);
  if (gone()) return;
  const container = encodeURIComponent(spec.containers[0].name);
  function send(bytes) {
    if (gone()) return;
    if (ws.bufferedAmount > 4 * 1024 * 1024) return ws.close(1013, "Output too fast. Reopen to retry.");
    ws.send(bytes);
  }
  if (mode === "logs") {
    const logs = await kube.request("GET", `${base}/log?container=${container}&follow=true&tailLines=500${timestamps ? "&timestamps=true" : ""}`);
    ws.once("close", () => logs.destroy());
    if (gone()) return logs.destroy();
    if (logs.statusCode !== 200) throw new Error("No logs");
    try { for await (const chunk of logs) send(chunk); } catch {}
    ws.close(1000, "End of logs");
    return;
  }
  // Each message starts with a channel: 0 input, 1 output, 2 errors, 3 the
  // result, 4 the size of the terminal.
  const shell = new WebSocket(`wss://127.0.0.1:${kube.port}${base}/exec?container=${container}&command=/bin/sh&stdin=true&stdout=true&stderr=true&tty=true`,
    ["v4.channel.k8s.io"], { ...kube.tls, handshakeTimeout: 30000 });
  ws.once("close", () => shell.terminate());
  shell.on("open", () => send("ready"));
  shell.on("message", data => {
    if (data[0] === 1 || data[0] === 2) return data.length > 1 && send(data.subarray(1));
    if (data[0] === 3 && /executable file not found|no such file/.test(String(data))) ws.close(1011, "Shell unavailable. Check that /bin/sh is installed.");
  });
  shell.on("error", () => ws.close(1011, "Could not start shell"));
  shell.on("close", () => ws.close(1000, "Shell ended"));
  ws.on("message", (data, binary) => {
    if (shell.readyState !== WebSocket.OPEN) return;
    if (binary) return shell.send(Buffer.concat([Buffer.from([0]), data]));
    let size;
    try { size = JSON.parse(data); } catch { return ws.close(1007); }
    const { cols, rows } = size || {};
    if ([cols, rows].every(n => Number.isInteger(n) && n > 0 && n <= 2000)) {
      shell.send(Buffer.concat([Buffer.from([4]), Buffer.from(JSON.stringify({ Width: cols, Height: rows }))]));
    }
  });
}
