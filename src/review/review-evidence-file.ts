import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

import { sha256 } from "../core/digest.ts";
import { acpError, allow, deny, isAcpError, type Decision } from "../core/errors.ts";
import { BOOTSTRAP_REVIEW_EVIDENCE_MAX_BYTES } from "../core/mcp-limits.ts";
import { ReasonCode } from "../core/reason-codes.ts";
import { ensurePrivateDirectory } from "../db/state-preflight.ts";

/**
 * GAP 2 — a STANDARD_WORK or CONTRACT_CHANGE run's review evidence bundle as a file, so a large bundle need not
 * pass through the CTO's MCP call. The server names the file itself, `<stateRoot>/review-evidence/<runId>/<sha256>`;
 * the caller names only the digest. `prepareReviewEvidenceFile` (`agentctl review-evidence prepare`) writes it there,
 * and `readReviewEvidenceFile` reads it for `review_evidence_stage`, which then checks the bytes exactly as it
 * checks an inline body.
 */
export const REVIEW_EVIDENCE_DIRECTORY = "review-evidence";
const MAX_BYTES = BOOTSTRAP_REVIEW_EVIDENCE_MAX_BYTES;
/** The inline path's refusal text (review/standard-review-evidence.ts parseStandardBundle), so both inputs read alike. */
const OVERSIZE_MESSAGE = `review evidence bundle exceeds the ${MAX_BYTES}-byte UTF-8 staging limit`;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** A name the server joins under a directory: one component, never `.` or `..`. */
const isComponent = (name: string): boolean =>
  name.length > 0 && name.length <= 255 && name !== "." && name !== ".." && !/[/\0]/.test(name);

/**
 * The exact bytes at `<stateRoot>/review-evidence/<runId>/<expectedSha256>`, or the refusal (`evidence.refusal`
 * says which check; no path is echoed). Content is not judged here.
 */
export const readReviewEvidenceFile = (stateRoot: string, runId: string, expectedSha256: string): Decision<Buffer> => {
  if (!isComponent(runId) || !DIGEST.test(expectedSha256)) {
    return deny(ReasonCode.INVALID_ARGUMENT, "review evidence file names a run id and a sha256:<64 lowercase hex> digest", { refusal: "NAME" });
  }
  const path = join(stateRoot, REVIEW_EVIDENCE_DIRECTORY, runId, expectedSha256);
  const stat = statSync(path, { throwIfNoEntry: false });
  if (stat === undefined) {
    return deny(ReasonCode.NOT_FOUND, "no review evidence file at review-evidence/<runId>/<expectedSha256> under the state root; write it with agentctl review-evidence prepare", { refusal: "MISSING" });
  }
  if (!stat.isFile()) return deny(ReasonCode.INVALID_ARGUMENT, "review evidence file is not a regular file", { refusal: "NOT_REGULAR_FILE" });
  if (stat.size > MAX_BYTES) return deny(ReasonCode.INVALID_ARGUMENT, OVERSIZE_MESSAGE, { refusal: "OVERSIZE" });
  const bytes = readFileSync(path);
  if (bytes.length > MAX_BYTES) return deny(ReasonCode.INVALID_ARGUMENT, OVERSIZE_MESSAGE, { refusal: "OVERSIZE" });
  return allow(ReasonCode.OK, bytes);
};

/** A bundle source file's bytes, read once and bounded by the staging limit. */
const readSource = (path: string): Buffer => {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    throw acpError(ReasonCode.NOT_FOUND, "the bundle file cannot be opened", { code: (error as NodeJS.ErrnoException).code ?? null });
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) throw acpError(ReasonCode.INVALID_ARGUMENT, "the bundle file is not a regular file");
    if (stat.size > BigInt(MAX_BYTES)) throw acpError(ReasonCode.INVALID_ARGUMENT, OVERSIZE_MESSAGE, { refusal: "OVERSIZE" });
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, total);
      if (read === 0) break;
      total += read;
    }
    if (total > MAX_BYTES) throw acpError(ReasonCode.INVALID_ARGUMENT, OVERSIZE_MESSAGE, { refusal: "OVERSIZE" });
    return Buffer.from(buffer.subarray(0, total));
  } finally {
    closeSync(fd);
  }
};

/**
 * `agentctl review-evidence prepare <runId> <bundle-file>`: writes the bundle where `review_evidence_stage` reads it
 * with `evidenceFromFile`, and answers the `expectedSha256` to stage with. The evidence and run directories are
 * created 0700 when absent; the file is written 0600 beside its final name and renamed onto it, so the name only
 * ever holds a whole file. Identical bytes already in place are left as they are. The written file is then read back through the
 * stage's own reader, so an answer here is a file the stage accepts. Nothing about the run or the bundle is judged.
 */
export const prepareReviewEvidenceFile = (
  stateRoot: string, runId: string, sourcePath: string,
): Decision<{ runId: string; expectedSha256: string; bytes: number }> => {
  try {
    if (!isComponent(runId)) return deny(ReasonCode.INVALID_ARGUMENT, "the run id must be a single path component", { refusal: "NAME" });
    const bytes = readSource(sourcePath);
    const expectedSha256 = sha256(bytes);
    const prepared = allow(ReasonCode.OK, { runId, expectedSha256, bytes: bytes.length });
    const existing = readReviewEvidenceFile(stateRoot, runId, expectedSha256);
    if (existing.allowed && existing.value.equals(bytes)) return prepared;
    const runDirectory = join(stateRoot, REVIEW_EVIDENCE_DIRECTORY, runId);
    ensurePrivateDirectory(runDirectory);
    const temporary = join(runDirectory, `.${expectedSha256.slice("sha256:".length)}.${process.pid}.${randomUUID()}.tmp`);
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      try {
        fchmodSync(fd, 0o600);
        let written = 0;
        while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, join(runDirectory, expectedSha256));
    } finally {
      rmSync(temporary, { force: true });
    }
    const directory = openSync(runDirectory, constants.O_RDONLY | constants.O_DIRECTORY);
    try { fsyncSync(directory); } finally { closeSync(directory); }
    const written = readReviewEvidenceFile(stateRoot, runId, expectedSha256);
    if (!written.allowed) return written as Decision<never>;
    if (!written.value.equals(bytes)) return deny(ReasonCode.CONFLICT, "the review evidence file changed after it was written", { refusal: "CHANGED_DURING_READ" });
    return prepared;
  } catch (error) {
    if (isAcpError(error)) return deny(error.reasonCode, error.message, error.evidence);
    throw error;
  }
};
