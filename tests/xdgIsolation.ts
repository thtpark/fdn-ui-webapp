import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface IsolatedXdgEnv {
  root: string;
  dataHome: string;
  stateHome: string;
  restore: () => void;
}

export function installIsolatedXdgEnv(
  env: NodeJS.ProcessEnv = process.env,
  prefix = "fdn-ui-vitest-xdg-",
): IsolatedXdgEnv {
  const prevDataHome = env.XDG_DATA_HOME;
  const prevStateHome = env.XDG_STATE_HOME;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataHome = path.join(root, "data");
  const stateHome = path.join(root, "state");

  fs.mkdirSync(dataHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stateHome, { recursive: true, mode: 0o700 });

  env.XDG_DATA_HOME = dataHome;
  env.XDG_STATE_HOME = stateHome;

  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    if (prevDataHome === undefined) {
      delete env.XDG_DATA_HOME;
    } else {
      env.XDG_DATA_HOME = prevDataHome;
    }
    if (prevStateHome === undefined) {
      delete env.XDG_STATE_HOME;
    } else {
      env.XDG_STATE_HOME = prevStateHome;
    }
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of disposable XDG test root
    }
  };

  return { root, dataHome, stateHome, restore };
}
