// Honor HTTPS_PROXY, HTTP_PROXY and NO_PROXY (or their lowercase forms) for
// the launcher's own downloads: release images, the emulator, fast pull,
// snapshot registries and S3. Node's fetch ignores these variables unless
// proxy support is switched on. Loopback always bypasses the proxy, because
// the launcher talks to its relay and the guest's Docker API on 127.0.0.1.
import http from "node:http";

const NAMES = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"];
const LOOPBACK = "localhost,127.0.0.1,::1";

export function useEnvProxy(env = process.env, log = message => console.error(`[tinydock] ${message}`)) {
  if (!NAMES.some(name => env[name])) return false;
  if (typeof http.setGlobalProxyFromEnv !== "function") {
    log(`proxy settings are ignored by Node ${process.versions.node}; use a newer Node release for downloads through a proxy`);
    return false;
  }
  const noProxy = [env.NO_PROXY ?? env.no_proxy, LOOPBACK].filter(Boolean).join(",");
  http.setGlobalProxyFromEnv({ ...env, NO_PROXY: noProxy, no_proxy: noProxy });
  return true;
}
