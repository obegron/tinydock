// Bind mounts name folders on this computer, and Docker runs in a VM. With
// --share DIR, paths inside DIR are at /mnt/host in the guest.
import fs from "node:fs";
import path from "node:path";

// These exist in the VM as well, and containers usually want the VM's.
const system = /^\/(?:$|(?:bin|boot|dev|etc|lib|lib64|proc|run|sbin|sys|usr|var)(?:\/|$))/;

// Containers want the Docker that runs them, also when DIR contains this
// computer's socket. A socket does not work through the share anyway.
export const dockerSocket = /^\/{1,2}(var\/)?run\/docker\.sock$/;

export function hostPaths(shareDir, { warn = () => {}, windows = process.platform === "win32" } = {}) {
  const { relative, isAbsolute } = windows ? path.win32 : path.posix;
  const roots = shareDir ? [shareDir] : [];
  // docker compose can use either name of a folder behind a symbolic link.
  try { if (shareDir) roots.push(fs.realpathSync(shareDir)); } catch {}
  const warned = new Set();

  function translate(source) {
    if (!source || dockerSocket.test(source) || !(windows ? /^[a-z]:[\\/]/i : /^\//).test(source)) return source;
    for (const root of roots) {
      const inside = relative(root, source);
      if (inside !== ".." && !/^\.\.[\\/]/.test(inside) && !isAbsolute(inside)) {
        return ["/mnt/host", ...inside.split(windows ? /[\\/]/ : "/").filter(Boolean)].join("/");
      }
    }
    if (!warned.has(source) && !system.test(source) && !/^\/mnt\/host(\/|$)/.test(source) && fs.existsSync(source)) {
      warned.add(source);
      warn(`${source} is a folder of this computer that the VM cannot see, so the container gets an empty one. Start tinydock with --share and a folder that contains it.`);
    }
    return source;
  }

  // Changes the body of a container create request.
  return function mapMounts({ HostConfig }) {
    if (HostConfig?.Binds) {
      HostConfig.Binds = HostConfig.Binds.map(bind => {
        const [, source, rest] = (windows ? /^([a-z]:[\\/][^:]*|[^:]*)(:.*)$/is : /^([^:]*)(:.*)$/s).exec(bind) ?? [];
        return rest ? translate(source) + rest : bind;
      });
    }
    for (const mount of HostConfig?.Mounts ?? []) if (mount.Type === "bind") mount.Source = translate(mount.Source);
  };
}
