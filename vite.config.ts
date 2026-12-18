import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import path from "node:path";

const ALLOWED_LOCALHOST_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function localhostOnlyGuard(): Plugin {
  const middleware = (
    req: { headers?: { host?: string }; socket?: { remoteAddress?: string } },
    res: { statusCode: number; end: (body?: string) => void },
    next: () => void,
  ) => {
    const rawHost = (req.headers?.host ?? "").trim().toLowerCase();
    const hostWithoutPort = rawHost.startsWith("[")
      ? rawHost.slice(0, rawHost.indexOf("]") + 1)
      : rawHost.split(":")[0];
    const remote = req.socket?.remoteAddress ?? "";
    const isLoopbackRemote =
      remote === "127.0.0.1" ||
      remote === "::1" ||
      remote === "::ffff:127.0.0.1" ||
      remote === "";
    if (!ALLOWED_LOCALHOST_HOSTS.has(hostWithoutPort) || !isLoopbackRemote) {
      res.statusCode = 403;
      res.end("Forbidden: Foundation web app is only accessible from localhost (127.0.0.1).");
      return;
    }
    next();
  };

  return {
    name: "foundation-localhost-only",
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}

export default defineConfig({
  plugins: [
    react(),
    localhostOnlyGuard(),
    {
      name: "foundation-license",
      generateBundle() {
        // The standalone CLI embeds the complete web distribution.
        this.emitFile({
          type: "asset",
          fileName: "LICENSE.txt",
          source: readFileSync(path.resolve(__dirname, "LICENSE")),
        });
      },
    },
  ],
  resolve: {
    alias: {
      "@shared": path.resolve(__dirname, "shared"),
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4177",
        changeOrigin: false,
      },
      "/ws": {
        target: "ws://127.0.0.1:4177",
        ws: true,
        changeOrigin: false,
      },
    },
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
    strictPort: true,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
