import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

export class ProjectAccessError extends Error {
  readonly code = "ZG_PROJECT_DENIED" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProjectAccessError";
  }
}

/**
 * Explicit trust and shell-coverage evidence for the exact physical directory
 * being checked. Callers must not infer parent trust from a trusted child
 * (or child trust from a parent) when answering these probes.
 */
export interface TrustEvidence {
  isTrusted(path: string): boolean | Promise<boolean>;
  coversPath(path: string): boolean | Promise<boolean>;
}

export interface Project {
  /** Canonical physical root selected for scope, locks and settings. */
  readonly root: string;
  /** Canonical physical working directory that was resolved. */
  readonly cwd: string;
  /** True only when the selected root is the nearest Git checkout/worktree root. */
  readonly isGitCheckout: boolean;
}

function hasGitMarker(directory: string): boolean {
  try {
    lstatSync(join(directory, ".git"));
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw new ProjectAccessError(`Unable to inspect Git boundary at ${directory}: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

function findNearestGitRoot(start: string): string | null {
  let current = start;
  for (;;) {
    if (hasGitMarker(current)) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function affirmative(
  probe: (path: string) => boolean | Promise<boolean>,
  path: string,
): Promise<boolean> {
  try {
    return (await probe(path)) === true;
  } catch {
    return false;
  }
}

async function isAuthorized(path: string, trust: TrustEvidence): Promise<boolean> {
  if (!(await affirmative((candidate) => trust.isTrusted(candidate), path))) return false;
  return affirmative((candidate) => trust.coversPath(candidate), path);
}

export async function resolveProject(cwd: string, trust: TrustEvidence): Promise<Project> {
  let physicalCwd: string;
  try {
    physicalCwd = realpathSync(cwd);
    if (!statSync(physicalCwd).isDirectory()) {
      throw new ProjectAccessError(`Project path is not a directory: ${cwd}`);
    }
  } catch (error) {
    if (error instanceof ProjectAccessError) throw error;
    throw new ProjectAccessError(`Unable to resolve project directory ${cwd}: ${(error as Error).message}`, {
      cause: error,
    });
  }

  let gitRoot: string | null;
  try {
    gitRoot = findNearestGitRoot(physicalCwd);
  } catch (error) {
    if (error instanceof ProjectAccessError) throw error;
    throw new ProjectAccessError(`Unable to locate Git checkout for ${physicalCwd}: ${(error as Error).message}`, {
      cause: error,
    });
  }

  if (gitRoot !== null && (await isAuthorized(gitRoot, trust))) {
    return { root: gitRoot, cwd: physicalCwd, isGitCheckout: true };
  }

  if (await isAuthorized(physicalCwd, trust)) {
    return { root: physicalCwd, cwd: physicalCwd, isGitCheckout: false };
  }

  throw new ProjectAccessError(
    `Project access denied for ${physicalCwd}: affirmative trust and configured shell coverage are required`,
  );
}
