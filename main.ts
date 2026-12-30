// Sandbox entrypoint for predicted-crypto-week-02.
// The live bot runs outside the sandbox (node/bot.mjs); in here the only
// scored artifact is the bind-by-receipt file, copied byte for byte.
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = process.env.OUTPUT_DIR ?? "/output";
mkdirSync(outDir, { recursive: true });
copyFileSync(join(here, "PREDICTED.json"), join(outDir, "PREDICTED.json"));
console.log("PREDICTED.json copied to", join(outDir, "PREDICTED.json"));
