import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FoundationLocalServer } from "./appServer.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveDir(candidates: string[]): string | undefined {
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

async function main() {
  const port = Number.parseInt(process.env.FOUNDATION_PORT ?? "4177", 10) || 4177;
  const initialPreview =
    process.argv.includes("--preview") || process.env.FOUNDATION_PREVIEW === "1";

  const staticDir = resolveDir([
    path.resolve(__dirname, "../../dist"),
    path.resolve(process.cwd(), "dist"),
  ]);
  const novncDir = resolveDir([
    path.resolve(__dirname, "../../node_modules/@novnc/novnc"),
    path.resolve(process.cwd(), "node_modules/@novnc/novnc"),
  ]);

  const server = new FoundationLocalServer({
    port,
    staticDir,
    novncDir,
    initialPreview,
  });

  const bound = await server.start();
  console.log(`Foundation localhost-only server listening on ${bound.url} (127.0.0.1 only)`);

  const shutdown = async () => {
    await server.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("Failed to start Foundation localhost server:", err);
  process.exit(1);
});
