import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

function browsers() {
  const env = process.env;
  if (env.TINYDOCK_BROWSER) return [env.TINYDOCK_BROWSER];
  if (process.platform === "win32") {
    const roots = [env["ProgramFiles(x86)"], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean);
    return ["Microsoft/Edge/Application/msedge.exe", "Google/Chrome/Application/chrome.exe"]
      .flatMap(file => roots.map(root => path.join(root, file)));
  }
  if (process.platform === "darwin") {
    return ["Google Chrome", "Microsoft Edge", "Chromium", "Brave Browser"]
      .map(name => `/Applications/${name}.app/Contents/MacOS/${name}`);
  }
  return ["google-chrome-stable", "google-chrome", "microsoft-edge", "chromium", "chromium-browser", "brave"];
}

export async function openWindow(url, warn) {
  // A process listing on a shared desktop must not reveal the console token.
  const dir = mkdtempSync(path.join(tmpdir(), "tinydock-"));
  const file = path.join(dir, "launch.html");
  function cleanup() {
    process.off("exit", cleanup);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      warn(`Could not remove temporary launch file: ${error.message}`);
    }
  }
  process.once("exit", cleanup);
  setTimeout(cleanup, 60000).unref();
  writeFileSync(file, `<!doctype html><title>tinydock</title><script>location.replace(${JSON.stringify(url)})</script>`, { mode: 0o600 });
  for (const executable of browsers()) {
    const child = spawn(executable, [`--app=${pathToFileURL(file).href}`, "--window-size=1100,720"], {
      detached: true, stdio: "ignore",
    });
    try {
      await once(child, "spawn");
    } catch {
      continue;
    }
    child.on("exit", code => {
      if (code) warn("Browser exited with an error. Open the console URL manually.");
    });
    child.unref();
    return;
  }
  warn("No app-mode browser found. Open the console URL manually or set TINYDOCK_BROWSER.");
}
