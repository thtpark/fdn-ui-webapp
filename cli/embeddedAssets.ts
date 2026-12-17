import type { EmbeddedAsset } from "../server/appServer.js";

// Replaced at CLI bundle time via scripts/build-cli-executable.mjs with compiled dist/ assets.
export function loadEmbeddedWebAssets(): Map<string, EmbeddedAsset> {
  return new Map();
}

export const CLI_VERSION = "0.4.32";
