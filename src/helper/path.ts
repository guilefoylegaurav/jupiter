/** Which helper binary to run: Kestrel's own build, unless KESTREL_HELPER names another. */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const OWN_HELPER = fileURLToPath(
  new URL("../../helper/target/release/kestrel-helper", import.meta.url),
);

export function helperPath(): string {
  const path = process.env.KESTREL_HELPER || OWN_HELPER;
  if (!existsSync(path)) {
    throw new Error(`No helper at ${path}. Run "npm run build:helper", then restart Kestrel.`);
  }
  return path;
}
