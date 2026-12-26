/**
 * Client-side mirror of the conservative branch-name rules enforced by the
 * Git commit route (`isValidBranchName` in lib/git-status.ts, which is
 * server-only and must not be imported into client bundles). Pure.
 */
export function isValidBranchName(name: string): boolean {
  if (!name || name.startsWith("-")) return false;
  if (
    name.startsWith(".") ||
    name.startsWith("/") ||
    name.endsWith(".") ||
    name.endsWith("/") ||
    name.includes("..") ||
    name.includes("//") ||
    name.includes("/.") ||
    name.includes("@{") ||
    name.split("/").some((part) => part.endsWith(".lock"))
  ) {
    return false;
  }

  return !/[\x00-\x20~^:?*[\\]/.test(name);
}
