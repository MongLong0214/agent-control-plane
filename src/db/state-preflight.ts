import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

import { acpError } from "../core/errors.ts";
import { ReasonCode } from "../core/reason-codes.ts";

export const PRIVATE_DIRECTORY_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

export type StatePathKind = "directory" | "file";

/**
 * Why `path` cannot be used as a state `kind`, or null when it can: it must be absolute, exist and be
 * that kind of object.
 */
export const statePathProblem = (path: string, kind: StatePathKind): string | null => {
  if (!isAbsolute(path)) return "path is not absolute";
  const stat = statSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return "path does not exist";
  if (kind === "directory" ? !stat.isDirectory() : !stat.isFile()) return `path is not a regular ${kind}`;
  return null;
};

export const assertPrivatePath = (path: string, kind: StatePathKind): void => {
  const problem = statePathProblem(path, kind);
  if (problem === null) return;
  throw acpError(ReasonCode.STATE_PATH_INSECURE, `refusing state ${kind}: ${problem}`, { path, kind, reason: problem });
};

/** Creates the directory, and any missing parent, owner-only; an existing one must be a directory. */
export const ensurePrivateDirectory = (path: string): void => {
  if (!isAbsolute(path)) {
    throw acpError(ReasonCode.STATE_PATH_INSECURE, "state directory must be absolute", { path });
  }
  if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  assertPrivatePath(path, "directory");
};

export const databaseSidecarPaths = (databasePath: string): string[] => [
  `${databasePath}-wal`,
  `${databasePath}-shm`,
  `${databasePath}-journal`,
];

/** The database file, and every SQLite sidecar currently beside it, must be regular files. */
export const assertPrivateDatabaseFiles = (databasePath: string): void => {
  assertPrivatePath(databasePath, "file");
  for (const sidecar of databaseSidecarPaths(databasePath)) {
    if (existsSync(sidecar)) assertPrivatePath(sidecar, "file");
  }
};

/** A new SQLite file is created by SQLite itself, so it and its sidecars are made owner-only here. */
export const finalizeNewPrivateDatabaseFiles = (databasePath: string, databaseExisted: boolean): void => {
  if (!databaseExisted && existsSync(databasePath)) chmodSync(databasePath, PRIVATE_FILE_MODE);
  for (const sidecar of databaseSidecarPaths(databasePath)) {
    if (existsSync(sidecar)) chmodSync(sidecar, PRIVATE_FILE_MODE);
  }
  assertPrivateDatabaseFiles(databasePath);
};
