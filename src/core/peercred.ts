import { createRequire } from "node:module";
import { join } from "node:path";

/**
 * What the kernel records about the process on the other end of a connected `AF_UNIX` socket
 * (`getsockopt(SOL_LOCAL, LOCAL_PEERPID / LOCAL_PEERCRED)`). The token-less sockets in
 * `canonical-self-claim-listener.ts` use `peerPid` to find which session connected: the claim walks
 * that pid's process tree to the claude process and its session.
 */
export interface PeerCredentials {
  peerPid: number;
  /** The peer's effective uid (`xucred.cr_uid`). Recorded, never compared. */
  uid: number;
}

interface PeercredAddon {
  peercred(fd: number): { peerPid: number; effectivePid: number; uid: number; gid: number };
}

let addon: PeercredAddon | null | undefined;

const loadAddon = (): PeercredAddon | null => {
  if (addon !== undefined) return addon;
  if (process.platform !== "darwin") {
    addon = null;
    return addon;
  }
  try {
    const require = createRequire(import.meta.url);
    addon = require(join("..", "..", "native", "peercred", "build", "Release", "peercred.node")) as PeercredAddon;
  } catch {
    // Not built (`pnpm install` skipped the native build): the peer cannot be identified.
    addon = null;
  }
  return addon;
};

/**
 * The kernel's peer record for a connected `AF_UNIX` socket's file descriptor, or `null` when it
 * cannot be read: not on Darwin, the addon is not built, or `fd` is not a connected local socket.
 * `fd` is bounded to int32 because the addon reads it with `Int32Value()`, which wraps rather than
 * refuses a larger number.
 */
export const getPeerCredentials = (fd: number): PeerCredentials | null => {
  if (!Number.isSafeInteger(fd) || fd < 0 || fd > 0x7fffffff) return null;
  const native = loadAddon();
  if (native === null) return null;
  try {
    const { peerPid, uid } = native.peercred(fd);
    return { peerPid, uid };
  } catch {
    return null;
  }
};
