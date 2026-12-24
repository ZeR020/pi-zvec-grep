import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const SCOPE_VERSION = 3;

export class ScopeError extends Error {
  readonly code = "ZG_SCOPE_ERROR" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ScopeError";
  }
}

export interface Scope {
  /** Canonical physical project root selected for this scope. */
  readonly root: string;
  /** Stable identity of this native project scope. */
  readonly fingerprint: string;
  /** Native default scan arguments passed to zg (empty under native file selection). */
  readonly scanArguments: readonly string[];
  /** Physical containment and metadata-boundary check: inside root, no symlinks, never .git/.zvec-grep. */
  includes(relativePath: string): boolean;
}

/** True when `value` is a clean relative path with no control chars, traversal, or reserved metadata segments. */
export function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || /[\u0000-\u001f\u007f]/.test(value)) return false;
  if (value.startsWith("/") || value.includes("\\")) return false;
  return value
    .split("/")
    .every(
      (part) =>
        part.length > 0 &&
        part !== "." &&
        part !== ".." &&
        part !== ".git" &&
        part !== ".zvec-grep" &&
        part.trim() === part,
    );
}

function normalizeContainedPath(root: string, input: string): string | null {
  if (typeof input !== "string" || input.length === 0 || /[\u0000-\u001f\u007f]/.test(input)) return null;
  let value = input;
  if (isAbsolute(value)) {
    const absolute = resolve(value);
    if (absolute === root) return null;
    if (!absolute.startsWith(`${root}${sep}`)) return null;
    value = relative(root, absolute).split(sep).join("/");
  }
  value = value.replaceAll("\\", "/");
  while (value.startsWith("./")) value = value.slice(2);
  if (value === "" || value === ".") return null;
  const parts = value.split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".." || part === ".git" || part === ".zvec-grep")) {
    return null;
  }
  return parts.join("/");
}

function isContainedWithoutSymlinks(root: string, input: string): boolean {
  const normalized = normalizeContainedPath(root, input);
  if (normalized === null) return false;
  const parts = normalized.split("/");
  for (let index = 1; index <= parts.length; index += 1) {
    const candidate = join(root, parts.slice(0, index).join("/"));
    try {
      const info = lstatSync(candidate);
      if (info.isSymbolicLink()) return false;
      if (index < parts.length && !info.isDirectory()) return false;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      return false;
    }
  }
  return true;
}

function lstatGitMetadata(path: string, label: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw new ScopeError(`Unable to inspect Git metadata ${label}: ${(error as Error).message}`, { cause: error });
  }
}

function readOptionalGitMetadataFile(path: string, label: string): string | undefined {
  const info = lstatGitMetadata(path, label);
  if (!info) return undefined;
  if (info.isSymbolicLink()) throw new ScopeError(`Refusing symlinked Git metadata: ${label}`);
  if (!info.isFile()) throw new ScopeError(`Git metadata path is not a regular file: ${label}`);
  if (info.size > 1024 * 1024) throw new ScopeError(`Git metadata file is too large: ${label}`);
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new ScopeError(`Failed to read Git metadata ${label}: ${(error as Error).message}`, { cause: error });
  }
}

function readGitMetadataFile(path: string, label: string): string {
  const text = readOptionalGitMetadataFile(path, label);
  if (text === undefined) throw new ScopeError(`Git metadata file is missing: ${label}`);
  return text;
}

function isSafeGitDirectory(path: string, label: string): boolean {
  const info = lstatGitMetadata(path, label);
  if (!info) return false;
  if (info.isSymbolicLink()) throw new ScopeError(`Refusing symlinked Git metadata directory: ${label}`);
  if (!info.isDirectory()) throw new ScopeError(`Git metadata path is not a directory: ${label}`);
  return true;
}

function resolvePhysicalGitDirectory(path: string, label: string): string {
  const resolved = resolve(path);
  let info;
  try {
    info = lstatSync(resolved);
  } catch (error) {
    throw new ScopeError(`Unsafe Git metadata directory ${label}: ${(error as Error).message}`, { cause: error });
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new ScopeError(`Unsafe Git metadata directory: ${label}`);
  }
  let physical: string;
  try {
    physical = realpathSync(resolved);
  } catch (error) {
    throw new ScopeError(`Unable to resolve Git metadata directory ${label}: ${(error as Error).message}`, {
      cause: error,
    });
  }
  if (physical !== resolved) {
    throw new ScopeError(`Unsafe Git metadata directory traverses links: ${label}`);
  }
  return physical;
}

function resolveGitExcludeDirectory(root: string): string | undefined {
  const dotGit = join(root, ".git");
  const stat = lstatGitMetadata(dotGit, ".git");
  if (!stat) return undefined;
  if (stat.isSymbolicLink()) throw new ScopeError("Refusing symlinked Git metadata: .git");
  if (stat.isDirectory()) return dotGit;
  if (!stat.isFile()) {
    throw new ScopeError("Git metadata path is not a regular file or directory: .git");
  }
  const content = readGitMetadataFile(dotGit, ".git");
  const lines = content.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length !== 1) throw new ScopeError("Unsafe Git redirect: malformed .git file");
  const match = /^gitdir:[ \t]*(.+)$/.exec(lines[0]!);
  if (!match) throw new ScopeError("Unsafe Git redirect: missing gitdir in .git file");
  const redirect = match[1]!.trim();
  if (redirect.length === 0 || /[\u0000-\u001f\u007f]/.test(redirect)) {
    throw new ScopeError("Unsafe Git redirect: invalid gitdir path");
  }
  const gitDir = resolvePhysicalGitDirectory(resolve(root, redirect), "worktree gitdir");
  if (basename(dirname(gitDir)) !== "worktrees") {
    throw new ScopeError("Unsafe Git redirect: unsupported non-worktree gitdir");
  }
  const backlinkText = readGitMetadataFile(join(gitDir, "gitdir"), "worktree gitdir backlink");
  const backlinkLines = backlinkText.split(/\r?\n/).filter((line) => line.length > 0);
  if (backlinkLines.length !== 1) throw new ScopeError("Unsafe Git redirect: malformed worktree backlink");
  const backlink = backlinkLines[0]!.trim();
  if (backlink.length === 0 || /[\u0000-\u001f\u007f]/.test(backlink)) {
    throw new ScopeError("Unsafe Git redirect: invalid worktree backlink");
  }
  if (resolve(gitDir, backlink) !== join(root, ".git")) {
    throw new ScopeError("Unsafe Git redirect: worktree backlink does not match project");
  }
  const commonText = readGitMetadataFile(join(gitDir, "commondir"), "worktree commondir").trim();
  if (commonText.length === 0 || /[\u0000-\u001f\u007f]/.test(commonText)) {
    throw new ScopeError("Unsafe Git redirect: invalid worktree commondir");
  }
  const commonDir = resolvePhysicalGitDirectory(resolve(gitDir, commonText), "common gitdir");
  if (resolve(commonDir, "worktrees", basename(gitDir)) !== gitDir) {
    throw new ScopeError("Unsafe Git redirect: commondir does not belong to worktree");
  }
  return commonDir;
}

/** True when `root` has a `.git` metadata entry (directory or file). */
export function hasGitMetadataEntry(root: string): boolean {
  try {
    lstatSync(join(root, ".git"));
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/**
 * True only when safe local Git metadata already ignores `/.zvec-grep/`.
 * Any missing, unreadable or unsafe metadata returns false so callers fall back to the shell guard.
 */
export function gitExcludeHasManagedEntry(root: string): boolean {
  try {
    const gitDir = resolveGitExcludeDirectory(root);
    if (!gitDir) return false;
    const infoDir = join(gitDir, "info");
    if (!isSafeGitDirectory(infoDir, "info")) return false;
    const text = readOptionalGitMetadataFile(join(infoDir, "exclude"), "info/exclude");
    if (text === undefined) return false;
    return text.split(/\r?\n/).some((line) => line.replace(/\r$/, "").trim() === "/.zvec-grep/");
  } catch {
    return false;
  }
}

/**
 * Compiles the native project scope for `rootInput`.
 *
 * File selection belongs to the pinned `zg` engine's defaults; this scope only binds the canonical
 * physical project root and enforces root/symlink/metadata containment on returned evidence.
 */
export async function compileScope(rootInput: string): Promise<Scope> {
  let root: string;
  try {
    root = realpathSync(rootInput);
    if (!statSync(root).isDirectory()) throw new Error("not a directory");
  } catch (error) {
    throw new ScopeError(`Unable to resolve project root ${rootInput}: ${(error as Error).message}`, { cause: error });
  }

  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ scopeVersion: SCOPE_VERSION, mode: "native", root }))
    .digest("hex");

  return Object.freeze({
    root,
    fingerprint,
    scanArguments: Object.freeze([]),
    includes: (relativePath: string) => isContainedWithoutSymlinks(root, relativePath),
  });
}
