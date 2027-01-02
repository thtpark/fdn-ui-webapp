import { afterAll } from "vitest";
import { installIsolatedXdgEnv } from "./xdgIsolation";

const isolatedXdg = installIsolatedXdgEnv(process.env);

function restoreXdg(): void {
  process.off("exit", restoreXdg);
  isolatedXdg.restore();
}

afterAll(() => {
  restoreXdg();
});

process.once("exit", restoreXdg);
