import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

import Database from "better-sqlite3";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";

import { parseBuzzSubscriberConfig } from "../buzz/buzz-mention-subscriber.ts";
import { transcriptFolderOf } from "../buzz/session-transcript.ts";
import { newRepositoryId } from "../core/ids.ts";
import type { Db } from "../db/database.ts";
import { CanonicalSessionRegistry } from "../registry/canonical-session-registry.ts";
import {
  channelEmittedBy, confirmChannelStartup, ctoCommandLine, ctoLauncherScript, ctoModelArgs, launchFolderTrust, tmuxChannelDriver,
} from "../runtime/cto-channel-launch.ts";
import type { ProjectFile } from "./project-file.ts";
import { readCeoRecord } from "../session/ceo-buzz-identity.ts";
import { registerProjectWithoutRepository, type Rows } from "./project-id.ts";
import { installCommitGate } from "./commit-gate.ts";
import { type Exec, ghApi, ghOk, must, StepFailed, why, writeWhole } from "./tools.ts";

/**
 * `agentctl cto create <file>` (docs/prd/FLOW_ENGINE_PRD.md §6.4, §14 step 4): a CTO for a project whose repository is on
 * GitHub, with no run behind it. In order, each part looked for before it is made: the project, its checkout, the
 * repository registered with it, a Buzz identity (key pair, admitted at the relay), the project's room with the owner, the
 * CEO and the CTO in it, the private notes, the binding (the canonical entitlement the CTO's own claim binds with), the
 * trusted folder and the acp-cto entry, and the conversation, started with the channel on its first launch.
 *
 * The binding is written once the identity and the room are there and names the conversation, so a run stopped after it
 * starts that same conversation, and one stopped before it finds the key at its path and the room by name and membership.
 * A project that already has a CTO bound some other way is refused: a second CTO would take its work. So is one that has
 * another repository: a project gets one.
 */

export interface CtoCreateIo {
  run: Exec;
  say(line: string): void;
  home: string;
  stateDir: string;
  databasePath: string;
  env: NodeJS.ProcessEnv;
  /** The project of the engine's project item this runs for, by its id, whatever the file names: its CTO is the one made. */
  project?: string;
}

interface Entitlement { session_uuid: string; buzz_actor_id: string; buzz_address: string }
interface RepositoryRow { repository_id: string; checkout_path: string; project_id: string | null }
interface Room { channel_id?: string; id?: string; name?: string }
interface Member { pubkey: string; role: string }

/** The launcher record `agentctl cto relaunch` reads to resume a canonical CTO, with this launch's id beside it. */
interface Launcher { tmux: string; cwd: string; claude: string; keyFile: string; roomId: string; resume: string[]; launchId: string }

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
const roomIdOf = (room: Room): string => String(room.channel_id ?? room.id ?? "");

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8")) as unknown;
const objectOr = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** The program a pinned variable names, else the one on PATH. */
const binaryOf = (env: NodeJS.ProcessEnv, name: string): string | null => {
  const pinned = env[`ACP_${name.toUpperCase()}_BINARY`] || env[`ACP_RESOLVED_${name.toUpperCase()}_BINARY`];
  if (pinned) return pinned;
  for (const dir of (env["PATH"] ?? "").split(delimiter).filter(Boolean)) {
    try {
      accessSync(join(dir, name), constants.X_OK);
      return join(dir, name);
    } catch {
      // not in this one
    }
  }
  return null;
};

const sameRepository = (url: string, repository: string): boolean => {
  const path = /github\.com[:/](.+?)(?:\.git)?\/?$/u.exec(url.trim())?.[1];
  return path !== undefined && path.toLowerCase() === repository.toLowerCase();
};

export const createCto = async (file: ProjectFile, notes: string, io: CtoCreateIo): Promise<void> => {
  const { run, say, home, stateDir, env } = io;
  if (!existsSync(io.databasePath)) throw new StepFailed(`there is no ACP database at ${io.databasePath}`);
  const raw = new Database(io.databasePath, { fileMustExist: true });
  raw.pragma("busy_timeout = 10000");
  raw.pragma("foreign_keys = ON");
  const db: Rows & { all<T>(sql: string, params?: unknown[]): T[] } = {
    get: <T>(sql: string, params: unknown[] = []) => raw.prepare(sql).get(...params) as T | undefined,
    all: <T>(sql: string, params: unknown[] = []) => raw.prepare(sql).all(...params) as T[],
    run: (sql: string, params: unknown[] = []) => raw.prepare(sql).run(...params),
  };
  const now = (): string => new Date().toISOString();
  try {
    // The repository on GitHub.
    const owner = file.owner ?? String((ghOk(run, "GET", "user") as { login: string }).login);
    const found = ghApi(run, "GET", `repos/${owner}/${file.name}`);
    if (found.status === 404) throw new StepFailed(`${owner}/${file.name} is not on GitHub; agentctl project create makes it`);
    if (found.status >= 300) throw new StepFailed(`${owner}/${file.name} could not be read: GitHub answered ${found.status}`);
    const repository = (found.body as { full_name: string }).full_name;
    const identity = `github:${repository}`;

    // The project, by id or name, and everything that refuses: all of it before anything is registered or made.
    const ref = io.project ?? file.project ?? file.name;
    // The engine's item names its project by id, and only as that: one not there, or retired meanwhile, makes nothing.
    const projects = io.project !== undefined
      ? db.all<{ project_id: string }>("SELECT project_id FROM projects WHERE project_id = ? AND retired_at IS NULL", [io.project])
      : db.all<{ project_id: string }>("SELECT project_id FROM projects WHERE (project_id = ? OR name = ?) AND retired_at IS NULL", [ref, ref]);
    if (io.project !== undefined && projects.length === 0) throw new StepFailed(`project ${io.project}, whose item this run is for, is not there or was retired; nothing was changed`);
    if (projects.length > 1) throw new StepFailed(`${projects.length} projects answer to ${ref}: ${projects.map((one) => one.project_id).join(", ")}; name one by its id in project:`);
    const known = projects[0]?.project_id ?? null;
    const row = db.get<RepositoryRow>("SELECT repository_id, checkout_path, project_id FROM repositories WHERE lower(identity) = lower(?) AND retired_at IS NULL", [identity]);
    if (row?.project_id && row.project_id !== known) throw new StepFailed(`${repository} is registered with project ${row.project_id}, not ${ref}; nothing was changed`);
    // A project gets one repository: one it has already gets no brother.
    const refuseBrother = (projectId: string, changed: string): void => {
      const other = db.get<{ identity: string }>(`SELECT identity FROM repositories WHERE project_id = ? AND repository_role = 'primary'
          AND retired_at IS NULL AND lower(identity) <> lower(?)`, [projectId, identity]);
      if (other) throw new StepFailed(`project ${projectId} has its repository ${other.identity.replace(/^github:/u, "")} already, and a project gets one; ${changed}`);
    };
    if (known !== null) refuseBrother(known, "nothing was changed");
    // The project's CTO now, as the rest of ACP finds it: its entitlement, or the conversation a handover moved it to.
    const holderOf = (projectId: string): Entitlement | undefined => {
      let entries;
      try {
        entries = new CanonicalSessionRegistry(db as unknown as Db).effective();
      } catch (error) {
        throw new StepFailed(`the CTO entitlements do not agree: ${error instanceof Error ? error.message : String(error)}`);
      }
      const entry = entries.find((one) => one.projectId === projectId && one.buzzAddress !== undefined);
      return entry ? { session_uuid: entry.sessionUuid, buzz_actor_id: entry.buzzActorId, buzz_address: entry.buzzAddress! } : undefined;
    };
    let entitlement = known === null ? undefined : holderOf(known);
    const bound = known === null ? undefined : db.get<{ session_id: string }>("SELECT session_id FROM assignments WHERE role_key = ? AND status = 'ACTIVE'", [`PRIMARY_CTO:${known}`]);
    // A binding with no entitlement here is a CTO made some other way (a resident, or one this daemon's environment names).
    if (bound && !entitlement) throw new StepFailed(`${known} already has a CTO (session ${bound.session_id}); cto create makes one only for a project without`);
    const checkout = row?.checkout_path ?? join(home, "projects", file.name);
    if (existsSync(checkout)) {
      const origin = run("git", ["-C", checkout, "remote", "get-url", "origin"]);
      if (origin.status !== 0 || !sameRepository(origin.stdout, repository)) {
        throw new StepFailed(`${checkout} is there and is not a checkout of ${repository} (${origin.status === 0 ? origin.stdout.trim() : why("git", origin)}); nothing was changed`);
      }
    }
    // A CTO identity the ledger already holds: its key must be at its path and be that identity, before anything is written.
    const keyFileOf = (projectId: string): string => join(home, ".hermes", "bridge", "keys", `cto-${projectId}.priv`);
    if (entitlement && known !== null) {
      if (!existsSync(keyFileOf(known))) throw new StepFailed(`${known}'s CTO identity ${entitlement.buzz_actor_id} has no key at ${keyFileOf(known)}; nothing was changed`);
      const held = getPublicKey(Buffer.from(readFileSync(keyFileOf(known), "utf8").trim(), "hex"));
      if (held !== entitlement.buzz_actor_id) {
        throw new StepFailed(`the key at ${keyFileOf(known)} is ${held}, but ${known}'s CTO identity is ${entitlement.buzz_actor_id}; nothing was changed`);
      }
    }
    // The CEO the ledger has standing now, as the daemon reads it: one the operator dismissed is no CEO, and with none no
    // room is made, since nobody could administer it. Read here to change nothing without one, and again right before the invite.
    const ceoNow = (changed: string): string => {
      const record = readCeoRecord(db);
      if (record === null || record.standing === "decision" || record.identity === null) {
        throw new StepFailed(`no CEO stands in the ledger now${record?.standing === "decision" ? " (the last one was dismissed)" : ""}, so the room would have no admin; bind the CEO, then run this again; ${changed}`);
      }
      return record.identity;
    };
    ceoNow("nothing was changed");
    const projectId = known ?? raw.transaction(() => registerProjectWithoutRepository(db, ref, now()))();
    say(`project: ${projectId}${known === null ? " registered" : ""}`);

    // The checkout and the repository registered with the project.
    if (!existsSync(checkout)) {
      must(run, "gh", ["repo", "clone", repository, checkout]);
      say(`checkout: cloned ${repository} into ${checkout}`);
    } else {
      say(`checkout: ${checkout} is there`);
    }
    installCommitGate(checkout, binaryOf(env, "commitlore") ?? "commitlore", { run, say });
    const repositoryId = raw.transaction(() => {
      // Again where it is written: another create may have registered one since.
      refuseBrother(projectId, `${repository} was not registered`);
      let id = row?.repository_id;
      if (id === undefined) {
        id = newRepositoryId();
        db.run(`INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, observed_remote_url, created_at)
                VALUES (?, ?, ?, ?, 'primary', ?, ?)`, [id, identity, checkout, projectId, `https://github.com/${repository}.git`, now()]);
      } else if (row?.project_id === null) {
        db.run("UPDATE repositories SET project_id = ?, repository_role = 'primary' WHERE repository_id = ?", [projectId, id]);
      }
      // The project's item was added before there was a repository: it lives on this one from now on.
      db.run("UPDATE work_items SET repository_id = ? WHERE project_id = ? AND repository_id IS NULL AND state = 'open'", [id, projectId]);
      return id;
    })();
    say(`repository: ${repository} registered as ${repositoryId}`);

    // The Buzz identity: its key at its path, its public half derived from it, admitted at the relay.
    const identityName = `cto-${projectId}`;
    // What people read, the room, the profile and the session's name: the repository's name when the id is a made-up one, as
    // for a project whose title is not Latin.
    const label = projectId.startsWith("prj_") ? file.name.toLowerCase() : projectId;
    const keyFile = keyFileOf(projectId);
    if (!existsSync(keyFile)) writeWhole(keyFile, `${Buffer.from(generateSecretKey()).toString("hex")}\n`);
    const secret = readFileSync(keyFile, "utf8").trim();
    const pubkey = getPublicKey(Buffer.from(secret, "hex"));
    const pubFile = keyFile.replace(/\.priv$/u, ".pub");
    if (!existsSync(pubFile) || readFileSync(pubFile, "utf8").trim() !== pubkey) writeWhole(pubFile, `${pubkey}\n`);
    const buzzBin = binaryOf(env, "buzz") ?? "buzz";
    const buzzEnv = { ...env, BUZZ_IDENTITY: identityName, BUZZ_PRIVATE_KEY: secret };
    const buzz = (args: string[]): unknown => JSON.parse(must(run, buzzBin, args, { env: buzzEnv }) || "null") as unknown;
    let roomId: string;
    if (entitlement) {
      roomId = entitlement.buzz_address;
      say(`identity: ${identityName} ${pubkey} is there; room ${roomId} is there`);
    } else {
      const admission = env["ACP_BUZZ_ADMISSION_COMMAND"]
        ? JSON.parse(env["ACP_BUZZ_ADMISSION_COMMAND"]) as string[]
        : [join(home, ".orbstack", "bin", "docker"), "exec", "buzz-prod-relay-1", "buzz-admin", "add-member"];
      if (!Array.isArray(admission) || admission.length === 0 || !admission.every((part) => typeof part === "string")) {
        throw new StepFailed("ACP_BUZZ_ADMISSION_COMMAND is not a JSON list of strings");
      }
      must(run, admission[0]!, [...admission.slice(1), "--pubkey", pubkey, "--role", "member"]);
      buzz(["users", "set-profile", "--name", `cto-${label}`]);
      say(`identity: ${identityName} ${pubkey} admitted at the relay`);

      // The room: found by its name and this key's membership. One this key already holds under the project's id, as rooms
      // were named before, is the one; else one named after the repository.
      const ours = (name: string): Room[] => {
        const rooms = buzz(["channels", "search", "--query", name, "--exact"]);
        if (!Array.isArray(rooms)) throw new StepFailed("buzz channels search did not answer with a list");
        return (rooms as Room[]).filter((room) => room.name === name
          && (buzz(["channels", "members", "--channel", roomIdOf(room)]) as Member[]).some((member) => member.pubkey === pubkey));
      };
      let rooms = ours(projectId);
      if (rooms.length === 0 && label !== projectId) rooms = ours(label);
      if (rooms.length === 0) {
        buzz(["channels", "create", "--name", label, "--type", "stream", "--visibility", "private"]);
        rooms = ours(label);
        say(`room: made ${label}`);
      }
      if (rooms.length !== 1) throw new StepFailed(`${identityName} is in ${rooms.length} rooms named ${label}: ${rooms.map(roomIdOf).join(", ")}; archive all but one`);
      roomId = roomIdOf(rooms[0]!);
    }
    // The owner and the CEO in the room, on every run: the CEO the ledger names now, so a change of CEO is repaired too.
    const keyOf = (name: string): string => {
      const path = join(home, ".hermes", "bridge", "keys", `${name}.pub`);
      if (!existsSync(path)) throw new StepFailed(`the ${name}'s Buzz key is not at ${path}`);
      return readFileSync(path, "utf8").trim();
    };
    // A CEO replaced while the repository was cloned or the room made is not the one invited or written in the roster.
    const ceo = ceoNow("the room was not given its admin yet");
    const members = buzz(["channels", "members", "--channel", roomId]) as Member[];
    for (const [key, role] of [[keyOf("owner"), "owner"], [ceo, "admin"]] as const) {
      if (members.some((member) => member.pubkey === key && member.role === role)) continue;
      buzz(["channels", "add-member", "--channel", roomId, "--pubkey", key, "--role", role]);
    }
    say(`room: ${roomId} has the owner, the CEO and ${identityName}`);

    // Hermes's roster routes the room to this project and its CTO, and the daemon's subscriber listens with its key.
    const rosterFile = join(home, ".hermes", "bridge", "required-mentions.json");
    const roster = objectOr(existsSync(rosterFile) ? readJson(rosterFile) : { version: 2, generation: 0, channels: {} });
    const channels = objectOr(roster["channels"]);
    const v1 = roster["version"] === undefined || roster["version"] === 1;
    const route = {
      relay_name: env["ACP_BUZZ_RELAY_NAME"] ?? "production",
      ceo: { pubkey: ceo, handle: "ceo" },
      peer: { pubkey, handle: identityName },
      acp_project_id: projectId,
      status: "active",
      classification: v1 ? "current project" : "project",
    };
    const old = objectOr(channels[roomId]);
    if (Object.keys(old).length > 0 && old["acp_project_id"] !== projectId) throw new StepFailed(`the roster routes room ${roomId} to project ${String(old["acp_project_id"])}`);
    if (JSON.stringify(old) !== JSON.stringify(route)) {
      writeWhole(rosterFile, `${JSON.stringify({ ...roster, ...(v1 ? {} : { generation: Number(roster["generation"] ?? 0) + 1 }), channels: { ...channels, [roomId]: route } }, null, 2)}\n`);
    }
    const map = join(home, ".hermes", "bridge", "buzz-identity-map.sh");
    if (existsSync(map)) must(run, map, [], { env: { ...env, HOME: home } });
    // The subscriber's file, made for the first CTO when there is none yet, with the relay the daemon and the CLI use.
    const missing: string[] = [];
    const subscriberFile = join(stateDir, "buzz-nostr-subscriber.json");
    const relayHost = join(home, ".hermes", "bridge", "relay-host.txt");
    const relayUrl = env["ACP_BUZZ_RELAY_URL"] || env["BUZZ_RELAY_URL"] || (existsSync(relayHost) ? `wss://${readFileSync(relayHost, "utf8").trim()}` : "");
    let present: Record<string, unknown> = {};
    try {
      present = objectOr(existsSync(subscriberFile) ? readJson(subscriberFile) : null);
    } catch {
      present = {};
    }
    const identities = (Array.isArray(present["identities"]) ? present["identities"] as unknown[] : []).map(objectOr);
    const own = { privateKeyFile: keyFile, encoding: "hex", rooms: [roomId] };
    // Only what the daemon itself accepts is written; a file it would refuse is repaired with a relay address it accepts.
    const refusedBy = (config: Record<string, unknown>): string | null => {
      try {
        parseBuzzSubscriberConfig(JSON.stringify(config));
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    const candidates = [present["relayUrl"], relayUrl].filter((url): url is string => typeof url === "string" && url !== "")
      .map((url) => ({ ...present, relayUrl: url, identities: [...identities.filter((one) => one["privateKeyFile"] !== keyFile), own] }));
    const next = candidates.find((one) => refusedBy(one) === null);
    if (next === undefined) {
      missing.push(candidates.length === 0
        ? `the daemon's subscriber for room ${roomId}: there is no ${subscriberFile} and no relay address to make one with (ACP_BUZZ_RELAY_URL or ${relayHost})`
        : `the daemon's subscriber for room ${roomId}: it would refuse ${subscriberFile} (${refusedBy(candidates.at(-1)!)}); give a relay address it takes in ACP_BUZZ_RELAY_URL`);
    } else if (JSON.stringify(present) !== JSON.stringify(next)) {
      writeWhole(subscriberFile, `${JSON.stringify(next, null, 2)}\n`);
    }
    say(`routing: room ${roomId} goes to ${projectId}`);
    // The last line: done, or what is not, and the command fails so that a later run makes it.
    const finish = (): void => {
      if (missing.length > 0) throw new StepFailed(`${projectId}'s CTO runs, but not yet: ${missing.join("; ")}`);
      say(`done: ${projectId}'s CTO`);
    };

    // The notes for the new CTO alone. Once a CTO is there they are its own, and never replaced.
    const notesFile = join(stateDir, "projects", projectId, "private-notes.md");
    const heldNotes = existsSync(notesFile) ? readFileSync(notesFile, "utf8") : null;
    if (notes !== "" && heldNotes !== `${notes}\n`) {
      if (heldNotes !== null && entitlement) throw new StepFailed(`${projectId}'s CTO has other notes in ${notesFile}, and they are never replaced; they were left as they are`);
      writeWhole(notesFile, `${notes}\n`);
    }

    // The binding: the conversation that is this project's CTO, its identity and its room.
    if (!entitlement) {
      const uuid = randomUUID();
      raw.transaction(() => {
        db.run("INSERT INTO canonical_session_entitlements (session_uuid, project_id, buzz_actor_id, buzz_address) VALUES (?, ?, ?, ?)", [uuid, projectId, pubkey, roomId]);
        db.run("UPDATE projects SET buzz_address = ? WHERE project_id = ?", [roomId, projectId]);
      })();
      entitlement = { session_uuid: uuid, buzz_actor_id: pubkey, buzz_address: roomId };
      say(`binding: conversation ${uuid}`);
    } else {
      say(`binding: conversation ${entitlement.session_uuid} is there`);
    }
    const uuid = entitlement.session_uuid;

    // The folder trusted, as ~/.claude/scripts/claude-trust-dir.sh records it, so no dialog comes before the channel's.
    const configFile = join(env["CLAUDE_CONFIG_DIR"] || home, ".claude.json");
    const folder = realpathSync(checkout);
    for (let attempt = 0; !launchFolderTrust(checkout, { home, env }).trusted; attempt += 1) {
      if (attempt === 3) throw new StepFailed(`${folder} could not be recorded as trusted in ${configFile}`);
      const config = objectOr(existsSync(configFile) ? readJson(configFile) : {});
      const entries = objectOr(config["projects"]);
      writeWhole(configFile, `${JSON.stringify({ ...config, projects: { ...entries, [folder]: { ...objectOr(entries[folder]), hasTrustDialogAccepted: true } } }, null, 2)}\n`,
        existsSync(configFile) ? statSync(configFile).mode & 0o777 : 0o600);
      say(`trust: recorded ${folder}`);
    }

    // The acp-cto entry, whose claim from inside the started claude binds the role.
    const claude = binaryOf(env, "claude");
    if (claude === null) throw new StepFailed("claude was not found: set ACP_CLAUDE_BINARY or put claude on PATH");
    const runtimeNode = join(stateDir, "current", "dist", "bin", "node");
    const runtimeCli = join(stateDir, "current", "dist", "cli", "agentctl.js");
    const entryArgs = [runtimeCli, "attach", "canonical-cto", "--claimed-session-id", uuid, "--project-id", projectId, "--expected-binding-generation", "auto"];
    const entry = objectOr(objectOr(objectOr(objectOr(objectOr(existsSync(configFile) ? readJson(configFile) : {})["projects"])[folder])["mcpServers"])["acp-cto"]);
    if (entry["command"] !== runtimeNode || JSON.stringify(entry["args"]) !== JSON.stringify(entryArgs)) {
      if (Object.keys(entry).length > 0) run(claude, ["mcp", "remove", "--scope", "local", "acp-cto"], { cwd: checkout });
      must(run, claude, ["mcp", "add", "--scope", "local", "acp-cto", "--", runtimeNode, ...entryArgs], { cwd: checkout });
      say("acp-cto: set");
    }

    // The conversation, with the channel from its first launch.
    const session = `cto-${projectId}`;
    const launcherFile = join(stateDir, `cto-launch-${projectId}.sh`);
    const recorded = ((): Launcher | null => {
      try {
        const line = readFileSync(launcherFile, "utf8").split("\n").find((one) => one.startsWith("# cto-launch: "));
        return line ? JSON.parse(line.slice("# cto-launch: ".length)) as Launcher : null;
      } catch {
        return null;
      }
    })();
    const ps = run("ps", ["-A", "-ww", "-o", "pid=,command="]);
    if (ps.status !== 0) throw new StepFailed(`the process table could not be read: ${why("ps", ps)}`);
    const running = ps.stdout.split("\n").some((line) => new RegExp(`(?:^|\\s)--(?:session-id|resume)\\s+${uuid}(?:\\s|$)`, "u").test(line));
    const tmux = (args: string[]) => run("tmux", args, { timeoutMs: 10_000 });
    const paneOf = (target: string): { dead: boolean; start: string } | null => {
      const answer = tmux(["display-message", "-p", "-t", target, "#{pane_dead}"]);
      const start = tmux(["display-message", "-p", "-t", target, "#{pane_start_command}"]);
      return answer.status === 0 && start.status === 0 ? { dead: answer.stdout.trim() === "1", start: start.stdout.replace(/\n$/u, "") } : null;
    };
    const hasSession = tmux(["has-session", "-t", `=${session}`]).status === 0;
    const starting = hasSession && recorded !== null ? paneOf(`=${session}:`) : null;
    let target: string;
    let launchId: string;
    if (running && bound) {
      say(`conversation: ${uuid} runs and holds the role`);
      finish();
      return;
    }
    if ((running || (starting !== null && !starting.dead && starting.start === launcherFile)) && recorded !== null) {
      launchId = recorded.launchId;
      if (channelEmittedBy(stateDir, projectId, launchId)()) {
        say(`conversation: ${uuid} runs with its channel`);
        finish();
        return;
      }
      if (!hasSession) throw new StepFailed(`conversation ${uuid} runs outside tmux session ${session} and its channel has not come up; stop it and run this again`);
      target = `=${session}:`;
    } else if (running) {
      throw new StepFailed(`conversation ${uuid} runs, started by something else than ${launcherFile}; stop it and run this again`);
    } else {
      // Where Claude Code keeps it: every character of the folder that is not a letter or digit becomes "-".
      const transcript = join(transcriptFolderOf(env["CLAUDE_CONFIG_DIR"] || join(home, ".claude"), folder), `${uuid}.jsonl`);
      const first = !existsSync(transcript);
      const notesLine = notes === "" ? "There are no private notes." : `Read ${notesFile} first: the CEO's notes for you alone; never put their text in the repository, a pull request or an issue.`;
      const prompt = `You are the CTO of ${projectId}: repository ${repository}, checkout ${checkout}. ${notesLine} `
        + "Your work arrives through the acp-buzz-channel as steps named like w12.3: do what a step asks and record its result with "
        + "agentctl work done <step> <outcome> (agentctl work help lists the rest). Talk to the CEO in this project's Buzz room.";
      launchId = randomUUID();
      const plan: Launcher = {
        tmux: session, cwd: checkout, claude, keyFile, roomId,
        resume: [first ? "--session-id" : "--resume", uuid, ...ctoModelArgs(), "--name", `${label} CTO`, "--remote-control", `${label} CTO`,
          "--messaging-socket-path", join(stateDir, `cc-session-${projectId}.sock`), "--permission-mode", "bypassPermissions", ...(first ? [prompt] : [])],
        launchId,
      };
      const argv = ctoCommandLine(claude, {
        runtimeNode, runtimeCli, projectId, keyFile, roomId, stateDir, launchId, ...(first ? { historyBefore: Math.floor(Date.now() / 1000) } : {}),
      }, plan.resume);
      writeWhole(launcherFile, ctoLauncherScript({
        record: plan, projectId, stateDir, cwd: checkout, argv, launchId, configDir: env["CLAUDE_CONFIG_DIR"] ?? "",
        exports: [`export ACP_STATE_DIR=${quote(stateDir)}`, `export PATH="$PATH":${quote(join(home, ".local", "bin"))}`],
      }), 0o700);
      const started = hasSession
        ? tmux(["new-window", "-d", "-P", "-F", "#{pane_id}", "-t", `=${session}:`, launcherFile])
        : tmux(["new-session", "-d", "-s", session, "-P", "-F", "#{pane_id}", launcherFile]);
      target = started.stdout.trim();
      if (started.status !== 0 || !/^%\d+$/u.test(target)) throw new StepFailed(`tmux could not start ${launcherFile}: ${why("tmux", started)}`);
      say(`conversation: started ${uuid} in tmux session ${session}`);
    }
    const startup = await confirmChannelStartup(tmuxChannelDriver({
      tmux: "tmux",
      target,
      startCommand: launcherFile,
      run: (bin, args) => must(run, bin, args, { timeoutMs: 10_000 }),
      registered: channelEmittedBy(stateDir, projectId, launchId),
    }));
    if (!startup.ok) throw new StepFailed(`the CTO started, but its channel did not come up (${startup.failure}, screen ${startup.screen}); look at tmux session ${session}, then run this again`);
    say(`conversation: ${uuid} runs with its channel`);
    finish();
  } finally {
    raw.close();
  }
};
