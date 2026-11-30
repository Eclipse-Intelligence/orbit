import { createHash } from "node:crypto";

export function promptHash(system: string) {
  return createHash("sha256").update(system).digest("hex");
}
