// Load before the CLI, host or pane reads input. Older Node 26 builds have a critical V8 JSON.parse bug.
export const MIN_NODE = "26.15.1";

export function supportsNode(version: string): boolean {
  const value = version.replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+$/.test(value)) return false;
  const parts = value.split(".");
  for (const [i, minimum] of MIN_NODE.split(".").entries()) {
    const difference = Number(parts[i]) - Number(minimum);
    if (difference !== 0) return difference > 0;
  }
  return true;
}

if (!supportsNode(process.versions.node)) {
  console.error(
    `rex-pack needs Node >= ${MIN_NODE} for the JSON.parse security fix. Found ${process.version} at ${process.execPath}. Upgrade Node and reinstall the launcher or service.`,
  );
  process.exit(2);
}
