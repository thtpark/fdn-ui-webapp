import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

export interface DiscoveredCLI {
  executable: string;
  configuration: string;
  source: string;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isReadableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function inferCompanionConfig(executablePath: string): string {
  const realDir = path.dirname(executablePath);
  const candidates = [
    path.resolve(realDir, "../config/agent.json"),
    path.resolve(realDir, "../../config/agent.json"),
    path.join(os.homedir(), ".foundation", "config", "agent.json"),
    path.join(os.homedir(), ".config", "foundation", "agent.json"),
  ];
  for (const c of candidates) {
    if (isReadableFile(c)) return c;
  }
  return "";
}

function readMacOSFoundationDefaults(): { executable?: string; configuration?: string } | null {
  if (process.platform !== "darwin") return null;
  try {
    const domains = ["FoundationDesktop", "org.foundation.desktop"];
    for (const domain of domains) {
      try {
        const execOut = execFileSync("defaults", ["read", domain, "cliExecutable"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 1500,
        }).trim();
        let cfgOut = "";
        try {
          cfgOut = execFileSync("defaults", ["read", domain, "cliConfiguration"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
            timeout: 1500,
          }).trim();
        } catch {
          // Optional config
        }
        if (execOut && isExecutableFile(execOut)) {
          return {
            executable: execOut,
            configuration: cfgOut && isReadableFile(cfgOut) ? cfgOut : inferCompanionConfig(execOut),
          };
        }
      } catch {
        // Domain not set
      }
    }
  } catch {
    // Ignore defaults errors
  }
  return null;
}

export function discoverInstalledCLIs(extraDirs: string[] = []): DiscoveredCLI[] {
  const seen = new Set<string>();
  const results: DiscoveredCLI[] = [];
  const home = os.homedir();

  const addCandidate = (executable: string | undefined, configuration: string | undefined, source: string) => {
    if (!executable) return;
    const resolved = path.resolve(executable);
    if (!isExecutableFile(resolved)) return;
    const cfg = configuration && isReadableFile(configuration)
      ? path.resolve(configuration)
      : inferCompanionConfig(resolved);
    const dedupeKey = `${resolved}|${cfg}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    results.push({ executable: resolved, configuration: cfg, source });
  };

  // 1. Explicit environment variables
  addCandidate(
    process.env.FOUNDATION_CLI || process.env.AGENT_CLI,
    process.env.FOUNDATION_CONFIG,
    "Environment variable",
  );

  // 2. Standard Foundation user install (~/.foundation/bin/agent-cli)
  addCandidate(
    path.join(home, ".foundation", "bin", "agent-cli"),
    path.join(home, ".foundation", "config", "agent.json"),
    "~/.foundation",
  );

  // 3. PATH lookup
  const pathEntries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    addCandidate(path.join(dir, "agent-cli"), undefined, `PATH (${dir})`);
  }

  // 4. macOS FoundationDesktop saved preferences (if present on macOS)
  const macDefaults = readMacOSFoundationDefaults();
  if (macDefaults?.executable) {
    addCandidate(macDefaults.executable, macDefaults.configuration, "Foundation macOS preferences");
  }

  // 5. Common Linux/macOS binary directories
  const standardDirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".local", ".foundation", "bin"),
    "/usr/local/bin",
    "/opt/homebrew/bin",
    "/usr/bin",
    ...extraDirs,
  ];
  for (const dir of standardDirs) {
    addCandidate(path.join(dir, "agent-cli"), undefined, dir);
  }

  // 6. Sibling / workspace Foundation source installs
  const workspaceCandidates = [
    path.resolve(process.cwd(), ".local", ".foundation", "bin", "agent-cli"),
    path.resolve(process.cwd(), "..", "fdn", ".local", ".foundation", "bin", "agent-cli"),
    path.join(home, "workspace", "foundation", "fdn", ".local", ".foundation", "bin", "agent-cli"),
    path.join(home, "foundation", "fdn", ".local", ".foundation", "bin", "agent-cli"),
  ];
  for (const p of workspaceCandidates) {
    addCandidate(p, undefined, "Workspace Foundation install");
  }

  return results;
}

export function pickBestInstalledCLI(): DiscoveredCLI | null {
  const all = discoverInstalledCLIs();
  return all[0] ?? null;
}

export function isValidExecutablePath(filePath: string | undefined): boolean {
  return Boolean(
    filePath &&
      filePath.startsWith("/") &&
      !filePath.includes("\0") &&
      !filePath.includes("\r") &&
      !filePath.includes("\n") &&
      path.isAbsolute(filePath) &&
      isExecutableFile(filePath),
  );
}

export function isValidConfigurationPath(filePath: string | undefined): boolean {
  return Boolean(
    filePath &&
      filePath.startsWith("/") &&
      !filePath.includes("\0") &&
      !filePath.includes("\r") &&
      !filePath.includes("\n") &&
      path.isAbsolute(filePath) &&
      isReadableFile(filePath),
  );
}
