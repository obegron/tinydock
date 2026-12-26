// Honor HTTPS_PROXY, HTTP_PROXY and NO_PROXY (or their lowercase forms) for
// the launcher's own downloads: release images, the emulator, fast pull,
// snapshot registries and S3. Node's fetch ignores these variables unless
// proxy support is switched on. Loopback always bypasses the proxy, because
// the launcher talks to its relay and the guest's Docker API on 127.0.0.1.
//
// Proxies often intercept TLS with a company certificate that the operating
// system trusts but Node's bundled list does not, so with a proxy the system
// certificates are trusted too.
import { spawn } from "node:child_process";
import http from "node:http";
import os from "node:os";
import tls from "node:tls";

const NAMES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];
const LOOPBACK = "localhost,127.0.0.1,::1";

// The proxy URL without credentials, for logs.
export function maskProxy(value) {
  try {
    const url = new URL(value);
    if (url.username || url.password) { url.username = "***"; url.password = ""; }
    return url.href.replace(/\/$/, "");
  } catch {
    return "(unparsable URL)";
  }
}

// Node 22 has proxy support, but only from its start: start again with it. The
// other process gets the same terminal. Resolves to its exit code, or to
// undefined if this process can go on.
export function restartWithProxy(env = process.env, args = process.argv.slice(1)) {
  if (env.NODE_USE_ENV_PROXY || typeof http.setGlobalProxyFromEnv === "function" || !NAMES.some(name => env[name]) ||
    !process.allowedNodeEnvironmentFlags.has("--use-env-proxy")) return;
  const noProxy = [env.NO_PROXY ?? env.no_proxy, LOOPBACK].filter(Boolean).join(",");
  const child = spawn(process.execPath, ["--disable-warning=UNDICI-EHPA", ...process.execArgv, ...args], { stdio: "inherit", env: { ...env, NODE_USE_ENV_PROXY: "1", NO_PROXY: noProxy, no_proxy: noProxy } });
  // Ctrl-C reaches both. The child decides when to end.
  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  return new Promise((resolve, reject) => child.once("error", reject).once("exit", (code, signal) => resolve(code ?? 128 + (os.constants.signals[signal] ?? 0))));
}

export function useEnvProxy(env = process.env, { say = () => {}, log = () => {} } = {}) {
  const set = NAMES.filter(name => env[name]);
  if (!set.length) {
    log("no HTTPS_PROXY or HTTP_PROXY set: downloads connect directly");
    return false;
  }
  if (typeof http.setGlobalProxyFromEnv !== "function") {
    if (env.NODE_USE_ENV_PROXY) {
      for (const name of set) log(`proxy: ${name}=${maskProxy(env[name])}`);
      return true;
    }
    say(`warning: Node ${process.versions.node} cannot use ${set[0]}, so downloads connect directly. Use Node 22.21, 24.5 or newer`);
    return false;
  }
  const noProxy = [env.NO_PROXY ?? env.no_proxy, LOOPBACK].filter(Boolean).join(",");
  http.setGlobalProxyFromEnv({ ...env, NO_PROXY: noProxy, no_proxy: noProxy });
  for (const name of set) log(`proxy: ${name}=${maskProxy(env[name])}`);
  log(`proxy bypass: NO_PROXY=${noProxy}`);
  if (typeof tls.getCACertificates === "function" && typeof tls.setDefaultCACertificates === "function") {
    try {
      const system = tls.getCACertificates("system");
      tls.setDefaultCACertificates([...new Set([...tls.getCACertificates("default"), ...system])]);
      log(`trusting ${system.length} system CA certificates in addition to Node's`);
    } catch (error) {
      log(`cannot read system CA certificates: ${error.message}`);
    }
  }
  return true;
}

// fetch() reports "fetch failed" and keeps the reason in error.cause.
export function describeError(error) {
  const parts = [error.message];
  for (let cause = error.cause; cause && parts.length < 4; cause = cause.cause) {
    const text = [cause.code, cause.message].filter(Boolean).join(": ");
    if (text && !parts.includes(text)) parts.push(text);
  }
  const text = parts.join(": ");
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|issuer/i.test(text)) {
    return `${text} (a proxy that inspects TLS needs its CA certificate: set NODE_EXTRA_CA_CERTS=/path/to/ca.pem)`;
  }
  return text;
}
