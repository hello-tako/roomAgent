// Classifies repository-relative changed paths for UI scope reviews.
import { pathToFileURL } from "node:url";
const backend = ["apps/api/", "durable-objects/", "packages/", "migrations/", "deploy/"];
export function backendPaths(paths) {
  return paths.filter((path) => backend.some((prefix) => path.startsWith(prefix)));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const changed = backendPaths(process.argv.slice(2));
  if (changed.length) console.error("Backend changes:", changed.join(", "));
  process.exitCode = changed.length ? 1 : 0;
}
