import { normalizeCheckout } from "@/lib/worktree-conflict";

/** The fields the folder lookup reads off a project. */
export interface ProjectFolderLike {
  id: string;
  working_directory: string;
  is_uncategorized?: boolean;
}

const isDrivePath = (value: string) => /^[a-zA-Z]:[\\/]/.test(value);

/**
 * The project whose folder holds `dir` (the deepest one when projects nest),
 * or null when none does. The server accepts a project-bound session only
 * inside that project's folder, so the New Session form derives its Project
 * from the typed Working Directory with this. The comparison is lexical, like
 * the server's own prefix rule; a link or case alias the server would resolve
 * can only miss here, which leaves the session project-less for the server.
 */
export function findProjectForDirectory<P extends ProjectFolderLike>(
  dir: string,
  projects: readonly P[],
  homeDir?: string | null
): P | null {
  const opts = {
    homeDir: homeDir || undefined,
    // Drive-letter paths are Windows: the server compares those without case.
    // A ~ path has no drive letter, so the home folder's shape decides for it.
    caseInsensitive:
      isDrivePath(dir) ||
      isDrivePath(homeDir ?? "") ||
      projects.some((project) => isDrivePath(project.working_directory)),
  };
  const key = normalizeCheckout(dir, opts);
  // ".." segments are resolved by the server, so a lexical match could bind
  // the wrong project. Leave such a path project-less for the server to judge.
  if (/(^|\/)\.\.(\/|$)/.test(key)) return null;
  let match: P | null = null;
  let matchRoot = "";
  for (const project of projects) {
    if (project.is_uncategorized) continue;
    const root = normalizeCheckout(project.working_directory, opts);
    if (
      root &&
      (key === root || key.startsWith(root + "/")) &&
      root.length > matchRoot.length
    ) {
      match = project;
      matchRoot = root;
    }
  }
  return match;
}
