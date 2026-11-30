import manifest from "../package.json";

export const AGENT_VERSION: string = manifest.version;

export function agentPackageUrl(origin: string) {
  return `${origin}/downloads/orbit-agent-${AGENT_VERSION}.tgz`;
}

function parts(version: string) {
  return version.split(".").map((part) => Number.parseInt(part, 10) || 0);
}

export function versionBefore(version: string | null | undefined, minimum: string) {
  if (!version) return true;
  const have = parts(version);
  const want = parts(minimum);
  for (let index = 0; index < Math.max(have.length, want.length); index += 1) {
    const difference = (have[index] ?? 0) - (want[index] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}
