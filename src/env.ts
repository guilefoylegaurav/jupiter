/**
 * Reads a JUPITER_<name> setting from the environment. The product was called Kestrel until
 * 2026-12-28, so a KESTREL_<name> setting is still read when the new name is unset.
 */
export function setting(name: string): string | undefined {
  return process.env[`JUPITER_${name}`] ?? process.env[`KESTREL_${name}`];
}
