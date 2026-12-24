import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EngineCancelledError } from "./engine.ts";
import type { Project } from "./project.ts";

const RETRY_INTERVAL_MS = 15;
const LOCK_FILE_NAME = "index-lock.sqlite";

export class IndexLockBusyError extends Error {
  readonly code = "ZG_INDEX_BUSY" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "IndexLockBusyError";
  }
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/** True only when a safe existing index lock database is present; never creates artifacts. */
export function hasIndexLockDatabase(project: Project): boolean {
  try {
    const root = realpathSync(project.root);
    const storage = join(root, ".zvec-grep");
    const storageInfo = lstatOrNull(storage);
    if (!storageInfo || storageInfo.isSymbolicLink() || !storageInfo.isDirectory()) return false;
    const artifactDirectory = join(storage, "pi-zg");
    const artifactInfo = lstatOrNull(artifactDirectory);
    if (!artifactInfo || artifactInfo.isSymbolicLink() || !artifactInfo.isDirectory()) return false;
    const databaseInfo = lstatOrNull(join(artifactDirectory, LOCK_FILE_NAME));
    return databaseInfo !== null && !databaseInfo.isSymbolicLink() && databaseInfo.isFile();
  } catch {
    return false;
  }
}

function ensurePrivateDirectory(path: string): void {
  let info = lstatOrNull(path);
  if (!info) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new IndexLockBusyError(`Unable to create index lock directory: ${(error as Error).message}`, {
          cause: error,
        });
      }
    }
    info = lstatOrNull(path);
  }
  if (!info) {
    throw new IndexLockBusyError("Index lock directory could not be created");
  }
  if (info.isSymbolicLink()) {
    throw new IndexLockBusyError("Index lock directory must not be a symbolic link");
  }
  if (!info.isDirectory()) {
    throw new IndexLockBusyError("Index lock destination is not a directory");
  }
}

function prepareLockDatabase(project: Project): string {
  let root: string;
  try {
    root = realpathSync(project.root);
    if (!statSync(root).isDirectory()) throw new Error("project root is not a directory");
  } catch (error) {
    throw new IndexLockBusyError(`Unable to resolve project root for index locking: ${(error as Error).message}`, {
      cause: error,
    });
  }
  const storage = join(root, ".zvec-grep");
  const artifactDirectory = join(storage, "pi-zg");
  ensurePrivateDirectory(storage);
  ensurePrivateDirectory(artifactDirectory);
  const databasePath = join(artifactDirectory, LOCK_FILE_NAME);
  let info = lstatOrNull(databasePath);
  if (info) {
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new IndexLockBusyError("Index lock database must be a regular file");
    }
  } else {
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    let descriptor: number | undefined;
    try {
      descriptor = openSync(
        databasePath,
        fsConstants.O_RDWR | fsConstants.O_CREAT | noFollow,
        0o600,
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw new IndexLockBusyError(`Unable to create index lock database: ${(error as Error).message}`, {
          cause: error,
        });
      }
    } finally {
      if (descriptor !== undefined) {
        try {
          closeSync(descriptor);
        } catch {
          // The database open below will surface any remaining failure.
        }
      }
    }
    info = lstatOrNull(databasePath);
    if (!info || info.isSymbolicLink() || !info.isFile()) {
      throw new IndexLockBusyError("Index lock database is not a safe regular file");
    }
  }
  return databasePath;
}

function sqliteErrorCode(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "errcode" in error) {
    const value = (error as { errcode?: unknown }).errcode;
    return typeof value === "number" ? value : undefined;
  }
  return undefined;
}

function isBusyError(error: unknown): boolean {
  const code = sqliteErrorCode(error);
  if (code === 5 || code === 6) return true;
  return error instanceof Error && /database is locked/i.test(error.message);
}

function waitForRetry(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new EngineCancelledError());
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new EngineCancelledError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, RETRY_INTERVAL_MS);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Serializes index changes for one physical project root across independent
 * processes. Exclusion uses SQLite's file locking inside the project's private
 * extension artifact directory, so the kernel releases it on process exit and
 * no PID or namespace liveness check is involved. The lock file is never
 * unlinked, keeping every waiter on the same inode across acquisitions.
 */
async function withIndexLockMode<T>(
  project: Project,
  mode: "shared" | "exclusive",
  signal: AbortSignal,
  action: () => Promise<T>,
): Promise<T> {
  if (signal.aborted) throw new EngineCancelledError();
  const databasePath = prepareLockDatabase(project);
  let database: DatabaseSync;
  try {
    database = new DatabaseSync(databasePath, { timeout: 0 });
  } catch (error) {
    throw new IndexLockBusyError(`Index lock database cannot be opened: ${(error as Error).message}`, {
      cause: error,
    });
  }

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    try {
      database.exec("ROLLBACK");
    } catch {
      // The transaction may not have started or may already have been rolled back.
    }
    try {
      database.close();
    } catch {
      // Process exit still releases any kernel lock if close fails.
    }
  };

  try {
    for (;;) {
      if (signal.aborted) throw new EngineCancelledError();
      try {
        if (mode === "exclusive") {
          database.exec("BEGIN EXCLUSIVE");
        } else {
          database.exec("BEGIN DEFERRED");
          try {
            database.prepare("SELECT count(*) AS count FROM sqlite_schema").get();
          } catch (error) {
            try {
              database.exec("ROLLBACK");
            } catch {
              // The transaction may not have acquired a shared lock yet.
            }
            throw error;
          }
        }
        break;
      } catch (error) {
        if (!isBusyError(error)) {
          throw new IndexLockBusyError(`Index exclusion cannot be assured: ${(error as Error).message}`, {
            cause: error,
          });
        }
        await waitForRetry(signal);
      }
    }
    if (signal.aborted) throw new EngineCancelledError();

    let outcome: { value: T };
    try {
      const value = await action();
      outcome = { value };
    } finally {
      release();
    }
    if (signal.aborted) throw new EngineCancelledError();
    return outcome.value;
  } catch (error) {
    release();
    throw error;
  }
}

/**
 * Serializes index changes for one physical project root across independent
 * processes. Exclusion uses SQLite's file locking inside the project's private
 * extension artifact directory, so the kernel releases it on process exit and
 * no PID or namespace liveness check is involved. The lock file is never
 * unlinked, keeping every waiter on the same inode across acquisitions.
 */
export async function withIndexLock<T>(
  project: Project,
  signal: AbortSignal,
  action: () => Promise<T>,
): Promise<T> {
  return withIndexLockMode(project, "exclusive", signal, action);
}

/**
 * Shares index read access across independent searches without serializing
 * them, while excluding writers (index builds and cleanup) that mutate or
 * delete retained index data.
 */
export async function withIndexReadLock<T>(
  project: Project,
  signal: AbortSignal,
  action: () => Promise<T>,
): Promise<T> {
  return withIndexLockMode(project, "shared", signal, action);
}
