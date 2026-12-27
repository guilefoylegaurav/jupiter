/** Which helper binary to run: Jupiter's own build, unless JUPITER_HELPER names another. */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { setting } from "../env.js";

const OWN_HELPER = fileURLToPath(
  new URL("../../helper/target/release/jupiter-helper", import.meta.url),
);

export function helperPath(): string {
  const path = setting("HELPER") || OWN_HELPER;
  if (!existsSync(path)) {
    throw new Error(`No helper at ${path}. Run "npm run build:helper", then restart Jupiter.`);
  }
  return path;
}
