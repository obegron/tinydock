// Bind mounts name folders on this computer, and Docker runs in a VM. With
// --share DIR, paths inside DIR are at /mnt/host in the guest.
import fs from "node:fs";
import path from "node:path";

// These exist in the VM as well, and containers usually want the VM's.
const system = /^\/(?:$|(?:bin|boot|dev|etc|lib|lib64|proc|run|sbin|sys|usr|var)(?:\/|$))/;

// Containers want the Docker that runs them, also when DIR contains this
// computer's socket. A socket does not work through the share anyway.
export const dockerSocket = /^\/{1,2}(var\/)?run\/docker\.sock$/;

export function hostPaths(shareDir, { windows = process.platform === "win32", snapshot = false } = {}) {
  const { relative, isAbsolute } = windows ? path.win32 : path.posix;
  const roots = shareDir ? [shareDir] : [];
  // docker compose can use either name of a folder behind a symbolic link.
  try { if (shareDir) roots.push(fs.realpathSync(shareDir)); } catch {}

  // Docker would make an empty folder in the VM, and the container would start without its files.
  const hidden = source => !system.test(source) && !/^\/mnt\/host(\/|$)/.test(source) && fs.existsSync(source);

  function translate(source, refuse) {
    if (!source || dockerSocket.test(source) || !(windows ? /^[a-z]:[\\/]/i : /^\//).test(source)) return source;
    for (const root of roots) {
      const inside = relative(root, source);
      if (inside !== ".." && !/^\.\.[\\/]/.test(inside) && !isAbsolute(inside)) {
        return ["/mnt/host", ...inside.split(windows ? /[\\/]/ : "/").filter(Boolean)].join("/");
      }
    }
    if (hidden(source)) refuse(source);
    return source;
  }

  // Changes the body of a container create request, or says why it cannot work.
  return function mapMounts({ HostConfig }) {
    let problem;
    const refuse = source => {
      problem ??= `tinydock: ${source} is on this computer, and the VM cannot see it. ${snapshot ? "Snapshots have no folders of this computer. Use a named volume, or copy the files into an image" : (shareDir
        ? `Only ${shareDir} is shared` : "Nothing is shared yet") + ": start tinydock with --share and a folder that contains it, or use a named volume"}`;
    };
    if (HostConfig?.Binds) {
      HostConfig.Binds = HostConfig.Binds.map(bind => {
        const [, source, rest] = (windows ? /^([a-z]:[\\/][^:]*|[^:]*)(:.*)$/is : /^([^:]*)(:.*)$/s).exec(bind) ?? [];
        return rest ? translate(source, refuse) + rest : bind;
      });
    }
    for (const mount of HostConfig?.Mounts ?? []) if (mount.Type === "bind") mount.Source = translate(mount.Source, refuse);
    return problem;
  };
}

// Where a folder of this computer is in the VM, or "" when the VM does not have it.
export function guestFolder(shareDir, folder, { windows = process.platform === "win32" } = {}) {
  if (!shareDir) return "";
  const { relative, isAbsolute } = windows ? path.win32 : path.posix, inside = relative(shareDir, folder);
  if (inside === ".." || /^\.\.[\\/]/.test(inside) || isAbsolute(inside)) return "";
  return ["/mnt/host", ...inside.split(windows ? /[\\/]/ : "/").filter(Boolean)].join("/");
}
