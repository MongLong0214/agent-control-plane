import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { generateSecretKey } from "nostr-tools/pure";
import { afterAll, describe, expect, it } from "vitest";

import { usableCanonicalSessions } from "../../src/buzz/canonical-session-entries.ts";
import { parseBuzzSubscriberConfig, startBuzzMentionSubscriber } from "../../src/buzz/buzz-mention-subscriber.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * The live subscription listens to the CEO of now, not the one it started with, and a configuration entry that is skipped
 * is named by its own place in the list the operator wrote.
 */

const keyFile = (): string => {
  const path = join(tempDir(), "cto.key");
  writeFileSync(path, Buffer.from(generateSecretKey()).toString("hex"), { mode: 0o600 });
  return path;
};

describe("the live subscription after a change of CEO", () => {
  it("asks for the new CEO's posts, also when it started with none", async () => {
    let ceo: string[] = [];
    const live: string[][] = [];
    const handle = startBuzzMentionSubscriber({
      config: { relayUrl: "wss://relay.test", identities: [{ privateKeyFile: keyFile(), encoding: "hex", rooms: ["room"] }] },
      registry: { primaryCtoBindingFor: (buzzActorId) => ({ buzzActorId, roleKey: "PRIMARY_CTO:demo", room: "room" }) },
      sink: { admit: async () => "DURABLE" },
      ceoAuthors: () => ceo,
      openSocket: (_url, socket) => {
        queueMicrotask(() => socket.onFrame(JSON.stringify(["AUTH", "challenge"])));
        return {
          close: () => undefined,
          send: (raw) => {
            const [op, data, ...filters] = JSON.parse(raw) as [string, { id: string }, ...Array<{ limit?: number; authors?: string[] }>];
            if (op === "AUTH") socket.onFrame(JSON.stringify(["OK", data.id, true, ""]));
            if (op === "REQ" && filters[0]?.limit === 0) live.push(filters.flatMap((filter) => filter.authors ?? []));
          },
        };
      },
    });
    const settle = async () => {
      for (let n = 0; n < 4; n += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        await handle.settled();
      }
    };
    try {
      await settle();
      expect(live).toHaveLength(1);
      ceo = ["a".repeat(64)];
      handle.rejudge();
      await settle();
      expect(live.at(-1)).toContain("a".repeat(64));
      ceo = ["b".repeat(64)];
      handle.rejudge();
      await settle();
      expect(live.at(-1)).toContain("b".repeat(64));
      expect(live.at(-1)).not.toContain("a".repeat(64));
      const asked = live.length;
      handle.rejudge();
      await settle();
      expect(live).toHaveLength(asked);
    } finally { handle.close(); }
  });
});

describe("a refresh of the live subscription that fails", () => {
  const CEO = "a".repeat(64);
  for (const fault of ["a failed read of the CEO", "a failed socket write"] as const) {
    it(`${fault}: nothing leaves rejudge, and the CEO is in the live request by the next pass`, async () => {
      let bound = fault === "a failed read of the CEO";
      let reads = 0;
      let failWrite = fault === "a failed socket write";
      let live: string[] = [];
      const handle = startBuzzMentionSubscriber({
        config: { relayUrl: "wss://relay.test", identities: [{ privateKeyFile: keyFile(), encoding: "hex", rooms: ["room"] }] },
        registry: { primaryCtoBindingFor: (buzzActorId) => ({ buzzActorId, roleKey: "PRIMARY_CTO:demo", room: "room" }) },
        sink: { admit: async () => "DURABLE" },
        ceoAuthors: () => {
          // The second read of the CEO fails: a request built from one read and remembered from another would differ.
          if (fault === "a failed read of the CEO" && ++reads === 2) throw new Error("registry not available");
          return bound ? [CEO] : [];
        },
        openSocket: (_url, socket) => {
          queueMicrotask(() => socket.onFrame(JSON.stringify(["AUTH", "challenge"])));
          return {
            close: () => undefined,
            send: (raw) => {
              const [op, data, ...filters] = JSON.parse(raw) as [string, { id: string }, ...Array<{ limit?: number; authors?: string[] }>];
              if (op === "AUTH") socket.onFrame(JSON.stringify(["OK", data.id, true, ""]));
              if (op !== "REQ" || filters[0]?.limit !== 0) return;
              if (bound && failWrite) {
                failWrite = false;
                throw new Error("socket write failed");
              }
              live = filters.flatMap((filter) => filter.authors ?? []);
            },
          };
        },
      });
      const settle = async () => {
        for (let n = 0; n < 4; n += 1) {
          await new Promise((resolve) => setImmediate(resolve));
          await handle.settled();
        }
      };
      try {
        await settle();
        bound = true;
        for (let pass = 0; pass < 2; pass += 1) {
          expect(() => handle.rejudge()).not.toThrow();
          await settle();
        }
        expect(live).toContain(CEO);
      } finally { handle.close(); }
    });
  }
});

describe("a skipped configuration entry", () => {
  it("is named by its place in the subscriber file, whichever entries before it were skipped", () => {
    const lines: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const config = parseBuzzSubscriberConfig(JSON.stringify({ relayUrl: "wss://relay.test", identities: [
        null, { privateKeyFile: join(tempDir(), "missing.key"), encoding: "hex", rooms: ["room"] },
      ] }));
      startBuzzMentionSubscriber({ config, registry: { primaryCtoBindingFor: () => null }, sink: { admit: async () => "REFUSED" } }).close();
    } finally {
      process.stderr.write = write;
    }
    expect(lines.join("")).toMatch(/entry 0 of 2 skipped: .*must be a JSON object/);
    expect(lines.join("")).toMatch(/entry 1 of 2 skipped: .*key file could not be opened/);
  });

  it("after a reload, each subscription is named by its place in the file read now", () => {
    const entry = () => ({ privateKeyFile: keyFile(), encoding: "hex", rooms: ["room"] });
    const config = (...identities: unknown[]) => parseBuzzSubscriberConfig(JSON.stringify({ relayUrl: "wss://relay.test", identities }));
    const kept = entry();
    const handle = startBuzzMentionSubscriber({
      config: config(null, kept),
      registry: { primaryCtoBindingFor: () => null },
      sink: { admit: async () => "REFUSED" },
      reportAdmission: () => undefined,
      openSocket: () => { throw new Error("no connection is opened for an identity nobody holds"); },
    });
    try {
      expect(handle.admission().identities.map((one) => one.identity)).toEqual(["identities[1]"]);
      handle.reconcile!(config(kept, entry()).identities);
      expect(handle.admission().identities.map((one) => one.identity)).toEqual(["identities[0]", "identities[1]"]);
    } finally { handle.close(); }
  });

  it("in the canonical sessions, by its place in the variable", () => {
    const entry = (n: number) => ({ sessionUuid: `00000000-0000-4000-8000-00000000000${n}`, projectId: `prj_${n}`, buzzActorId: String(n).repeat(64) });
    const usable = usableCanonicalSessions(JSON.stringify([{ wrong: true }, entry(1), entry(2)]), { registered: () => true, conflicts: () => false });
    expect(usable.sessions).toHaveLength(2);
    expect(usable.count).toBe(3);
    expect(usable.positionOf(usable.sessions[1]!)).toBe(2);
  });
});
