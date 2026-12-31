import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { CHANNEL_REGISTERED_LINE, DEV_CHANNELS_WARNING } from "../../src/runtime/cto-channel-launch.ts";

/**
 * Fake `gh`, `buzz`, the relay's admission command, `claude` and `tmux` for `agentctl project create` and `cto create`,
 * written as programs into a bin directory that goes first on PATH. Each keeps its world in a JSON file and never reaches
 * GitHub, a relay, a real Claude Code or a real tmux server.
 *
 * Each call that changes something is listed in FAKE_WRITES. With FAKE_KILL_SEEN, a call that changes something and was
 * not made before (same program, arguments and body) does its change and then SIGKILLs its caller: run again and again,
 * a command is stopped once right after each one of its outward steps. With FAKE_KILL_RUN=1 as well, what is killed is the
 * whole process group of the engine's run (`work-runs.ts` supervise) the call is made under, as when the Mac goes down;
 * a call made under no such run kills nothing.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

const PRELUDE = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync as psOf } from "node:child_process";
const load = (file, empty) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return empty; } };
const save = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2));
const KEY = process.argv.slice(1).join(" ");
/** The engine run's supervisor this call is made under: the leader of its process group. */
const supervisor = () => {
  for (let pid = process.ppid; pid > 1;) {
    const [ppid = "0", ...command] = psOf("ps", ["-o", "ppid=,command=", "-p", String(pid)], { encoding: "utf8" }).trim().split(/\\s+/);
    if (command.includes("supervise") && command.some((part) => part.endsWith("work-runs.ts"))) return pid;
    pid = Number(ppid);
  }
  return null;
};
const wrote = (key = KEY) => {
  const file = process.env.FAKE_WRITES;
  if (file) appendFileSync(file, key + "\\n");
  const seen = process.env.FAKE_KILL_SEEN;
  if (!seen) return;
  if (existsSync(seen) && readFileSync(seen, "utf8").split("\\n").includes(key)) return;
  const group = process.env.FAKE_KILL_RUN === "1" ? supervisor() : process.ppid;
  if (group === null) return;
  appendFileSync(seen, key + "\\n");
  process.kill(process.env.FAKE_KILL_RUN === "1" ? -group : group, "SIGKILL");
};
const option = (args, name) => { const at = args.indexOf(name); return at === -1 ? undefined : args[at + 1]; };
`;

const GH = `${PRELUDE}
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
const file = process.env.FAKE_GH_STATE;
const gh = load(file, { viewer: "owner", repos: {} });
const args = process.argv.slice(2);
appendFileSync(file + ".calls", JSON.stringify(args) + "\\n");
const answer = (value) => { process.stdout.write(JSON.stringify(value)); process.exit(0); };
const refuse = (status, message) => { process.stdout.write(JSON.stringify({ message })); process.stderr.write("gh: " + message + " (HTTP " + status + ")\\n"); process.exit(1); };
if (process.env.FAKE_GH_DOWN === "1") { process.stderr.write("error connecting to api.github.com\\n"); process.exit(1); }
const key = (owner, name) => (owner + "/" + name).toLowerCase();
const sha = (value) => createHash("sha1").update(JSON.stringify(value)).digest("hex");
if (args[0] === "repo" && args[1] === "clone") {
  const repo = gh.repos[args[2].toLowerCase()];
  if (!repo) { process.stderr.write("GraphQL: Could not resolve to a Repository\\n"); process.exit(1); }
  mkdirSync(args[3], { recursive: true });
  execFileSync("git", ["init", "-q", args[3]]);
  execFileSync("git", ["-C", args[3], "remote", "add", "origin", "https://github.com/" + repo.owner + "/" + repo.name + ".git"]);
  wrote();
  process.exit(0);
}
if (args[0] !== "api") { process.stderr.write("fake gh: unknown " + args.join(" ") + "\\n"); process.exit(2); }
const method = option(args, "--method") ?? "GET";
const [path, query = ""] = args[3].split("?");
const params = new URLSearchParams(query);
const text = args.includes("--input") ? readFileSync(0, "utf8") : "";
const body = text === "" ? null : JSON.parse(text);
const commit = (repo, message, tree, parents) => { const id = sha([message, tree, parents]); repo.objects[id] = { type: "commit", message, tree, parents }; repo.objects[sha(tree)] = { type: "tree", tree }; return id; };
const view = (repo) => ({ full_name: repo.owner + "/" + repo.name, name: repo.name, owner: { login: repo.owner }, private: repo.private, description: repo.description, default_branch: repo.default_branch, node_id: repo.node_id, created_at: repo.created_at });
/** Whether commit \`older\` is \`newer\` or one of its ancestors. */
const ancestor = (repo, older, newer) => { const seen = new Set(); const queue = [newer]; while (queue.length) { const at = queue.pop(); if (at === older) return true; if (seen.has(at) || !repo.objects[at]) continue; seen.add(at); queue.push(...repo.objects[at].parents); } return false; };
/** What GitHub must never be sent: refused loudly, so a change that sends it fails its tests. */
const never = (what) => refuse(400, "fake gh: must never be sent: " + what);
const page = (rows) => { const size = Number(params.get("per_page") ?? 30); const at = Number(params.get("page") ?? 1); return rows.slice((at - 1) * size, at * size); };
const done = (value) => { save(file, gh); wrote(KEY + " " + text); answer(value); };
const make = (owner) => {
  if (process.env.FAKE_GH_REFUSE_CREATE === "1") refuse(403, "Forbidden");
  if (process.env.FAKE_GH_REFUSE_CREATE) refuse(Number(process.env.FAKE_GH_REFUSE_CREATE), "Server Error");
  if (gh.repos[key(owner, body.name)]) refuse(422, "name already exists on this account");
  const repo = { owner, name: body.name, private: body.private === true, description: body.description ?? null, default_branch: "main", node_id: "R_" + sha([owner, body.name, Date.now()]).slice(0, 10), created_at: new Date().toISOString(), objects: {}, refs: {}, labels: [], milestones: [], issues: [], protection: {}, rulesets: [] };
  gh.repos[key(owner, body.name)] = repo;
  done(view(repo));
};
let m;
if (method === "GET" && path === "user") answer({ login: gh.viewer });
if (method === "POST" && path === "user/repos") make(gh.viewer);
if (method === "POST" && (m = /^orgs\\/([^/]+)\\/repos$/.exec(path))) make(m[1]);
if (!(m = /^repos\\/([^/]+)\\/([^/]+)(?:\\/(.*))?$/.exec(path))) refuse(404, "Not Found");
const repo = gh.repos[key(m[1], m[2])];
if (!repo) refuse(404, "Not Found");
const rest = m[3] ?? "";
const empty = Object.keys(repo.refs).length === 0;
if (rest === "" && method === "GET") answer(view(repo));
if (rest === "" && method === "PATCH") {
  if (body.private !== undefined || body.visibility !== undefined) never("a change of an existing repository's visibility");
  if (body.default_branch !== undefined && !repo.refs[body.default_branch]) refuse(422, "Validation Failed");
  for (const name of ["default_branch", "description"]) if (body[name] !== undefined) repo[name] = body[name];
  done(view(repo));
}
if (rest === "commits" && method === "GET") {
  if (empty) refuse(409, "Git Repository is empty.");
  let at = repo.refs[params.get("sha")];
  if (!at) refuse(404, "No commit found for SHA: " + params.get("sha"));
  const list = [];
  while (at) { const c = repo.objects[at]; list.push({ sha: at, commit: { message: c.message }, parents: c.parents.map((p) => ({ sha: p })) }); at = c.parents[0]; }
  answer(list.slice(0, Number(params.get("per_page") ?? 30)));
}
if ((m = /^contents\\/(.+)$/.exec(rest)) && method === "PUT") {
  const branch = body.branch ?? repo.default_branch;
  const parent = repo.refs[branch];
  const tree = { ...(parent ? repo.objects[parent].tree : {}), [m[1]]: Buffer.from(body.content, "base64").toString("utf8") };
  const id = commit(repo, body.message, tree, parent ? [parent] : []);
  repo.refs[branch] = id;
  done({ content: { path: m[1] }, commit: { sha: id } });
}
if (rest === "git/trees" && method === "POST") {
  if (empty) refuse(409, "Git Repository is empty.");
  const tree = { ...(body.base_tree ? repo.objects[body.base_tree]?.tree ?? {} : {}), ...Object.fromEntries(body.tree.map((entry) => [entry.path, entry.content])) };
  const id = sha(tree);
  repo.objects[id] = { type: "tree", tree };
  done({ sha: id });
}
if (rest === "git/commits" && method === "POST") done({ sha: commit(repo, body.message, repo.objects[body.tree].tree, body.parents) });
if ((m = /^git\\/commits\\/([0-9a-f]+)$/.exec(rest)) && method === "GET") {
  const found = repo.objects[m[1]];
  if (!found || found.type !== "commit") refuse(404, "Not Found");
  answer({ sha: m[1], tree: { sha: sha(found.tree) }, parents: found.parents.map((p) => ({ sha: p })) });
}
if (rest.startsWith("compare/") && process.env.FAKE_GH_COMPARE_404 === "1") refuse(404, "Not Found");
if ((m = /^compare\\/([^.]+)\\.\\.\\.(.+)$/.exec(rest)) && method === "GET") {
  const base = m[1];
  const head = repo.refs[m[2]] ?? m[2];
  if (!repo.objects[base] || !repo.objects[head]) refuse(404, "Not Found");
  answer({ status: base === head ? "identical" : ancestor(repo, base, head) ? "ahead" : ancestor(repo, head, base) ? "behind" : "diverged" });
}
if (rest === "rulesets" && method === "GET") answer(page((repo.rulesets ?? []).map(({ id, name, enforcement, target }) => ({ id, name, enforcement, target }))));
if ((m = /^rulesets\\/(\\d+)$/.exec(rest)) && method === "GET") {
  const found = (repo.rulesets ?? []).find((one) => String(one.id) === m[1]);
  if (!found) refuse(404, "Not Found");
  answer(found);
}
if (rest === "rulesets" && method === "POST") { repo.rulesets = [...(repo.rulesets ?? []), { id: (repo.rulesets ?? []).length + 1, ...body }]; done({ id: repo.rulesets.length, ...body }); }
if ((m = /^git\\/ref\\/heads\\/(.+)$/.exec(rest)) && method === "GET") {
  if (!repo.refs[m[1]]) refuse(404, "Not Found");
  answer({ ref: "refs/heads/" + m[1], object: { sha: repo.refs[m[1]] } });
}
if ((m = /^git\\/refs\\/heads\\/(.+)$/.exec(rest)) && method === "PATCH") {
  if (body.force !== undefined && body.force !== false) never("a forced update of a branch");
  if (!repo.refs[m[1]]) refuse(422, "Reference does not exist");
  if (!ancestor(repo, repo.refs[m[1]], body.sha)) refuse(422, "Update is not a fast forward");
  repo.refs[m[1]] = body.sha;
  done({ ref: "refs/heads/" + m[1], object: { sha: body.sha } });
}
if (rest === "git/refs" && method === "POST") {
  const name = body.ref.replace(/^refs\\/heads\\//, "");
  if (repo.refs[name]) refuse(422, "Reference already exists");
  repo.refs[name] = body.sha;
  done({ ref: body.ref, object: { sha: body.sha } });
}
for (const list of ["labels", "milestones", "issues"]) {
  if (rest === list && method === "GET") answer(page(repo[list]));
  if (rest === list && method === "POST") {
    if (list === "labels" && repo.labels.some((one) => one.name.toLowerCase() === body.name.toLowerCase())) refuse(422, "already_exists");
    const number = repo.milestones.length + repo.issues.length + 1;
    repo[list].push({ ...body, number });
    done({ ...body, number });
  }
}
if ((m = /^branches\\/([^/]+)\\/protection$/.exec(rest))) {
  if (!repo.refs[m[1]]) refuse(404, "Branch not found");
  if (method === "GET") {
    const held = repo.protection[m[1]];
    if (!held) refuse(404, "Branch not protected");
    answer({ allow_force_pushes: { enabled: held.allow_force_pushes }, allow_deletions: { enabled: held.allow_deletions } });
  }
  if (method === "PUT") never("a branch's whole protection, which replaces what others set");
}
refuse(404, "fake gh: no route for " + method + " " + args[3]);
`;

const BUZZ = `${PRELUDE}
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
const { getPublicKey } = createRequire(${JSON.stringify(join(ROOT, "package.json"))})("nostr-tools");
const file = process.env.FAKE_BUZZ_STATE;
const buzz = load(file, { users: {}, channels: [], admitted: [] });
const args = process.argv.slice(2);
if (process.env.FAKE_BUZZ_DOWN === "1") { process.stderr.write(JSON.stringify({ error: "relay_unreachable", message: "the relay does not answer" }) + "\\n"); process.exit(1); }
const out = (value) => { process.stdout.write(JSON.stringify(value)); process.exit(0); };
if (process.argv[1].endsWith("/admit")) {
  buzz.admitted.push(option(args, "--pubkey"));
  save(file, buzz); wrote(); process.exit(0);
}
const signer = getPublicKey(Buffer.from(process.env.BUZZ_PRIVATE_KEY, "hex"));
const room = (id) => buzz.channels.find((one) => one.channel_id === id);
const [group, verb] = args;
if (group === "users" && verb === "set-profile") { buzz.users[signer] = option(args, "--name"); save(file, buzz); wrote(); out({}); }
if (group === "channels" && verb === "search") out(buzz.channels.filter((one) => one.name === option(args, "--query") && one.members.some((m) => m.pubkey === signer)).map(({ members, ...rest }) => rest));
if (group === "canvas" && verb === "set") out({});
if (group === "channels" && verb === "get") {
  const found = room(option(args, "--channel"));
  if (!found) { process.stderr.write("no such channel\\n"); process.exit(1); }
  const { members, ...shown } = found; out(shown);
}
if (group === "channels" && verb === "members") {
  const found = room(option(args, "--channel"));
  if (!found || !found.members.some((m) => m.pubkey === signer)) { process.stderr.write("not a member\\n"); process.exit(1); }
  out(found.members);
}
if (group === "channels" && verb === "create") {
  const made = { channel_id: randomUUID(), name: option(args, "--name"), channel_type: option(args, "--type"), visibility: option(args, "--visibility"), members: [{ pubkey: signer, role: "owner" }] };
  buzz.channels.push(made); save(file, buzz); wrote();
  const { members, ...shown } = made; out(shown);
}
if (group === "channels" && verb === "add-member") {
  const found = room(option(args, "--channel"));
  found.members = [...found.members.filter((m) => m.pubkey !== option(args, "--pubkey")), { pubkey: option(args, "--pubkey"), role: option(args, "--role") }];
  save(file, buzz); wrote(); out({});
}
process.stderr.write("fake buzz: unknown " + args.join(" ") + "\\n");
process.exit(2);
`;

const CLAUDE = `${PRELUDE}
import { spawn } from "node:child_process";
const args = process.argv.slice(2);
const home = process.env.HOME;
if (args[0] === "mcp") {
  const config = join(process.env.CLAUDE_CONFIG_DIR || home, ".claude.json");
  const all = load(config, {});
  const folder = realpathSync(process.cwd());
  const entry = ((all.projects ??= {})[folder] ??= {});
  entry.mcpServers ??= {};
  if (args[1] === "remove") delete entry.mcpServers[args[args.length - 1]];
  if (args[1] === "add") { const at = args.indexOf("--"); entry.mcpServers[args[at - 1]] = { type: "stdio", command: args[at + 1], args: args.slice(at + 2), env: {} }; }
  save(config, all); wrote(); process.exit(0);
}
const uuid = option(args, "--session-id") ?? option(args, "--resume");
const server = JSON.parse(option(args, "--mcp-config")).mcpServers["acp-buzz-channel"].args;
const launchId = option(server, "--launch-id");
appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ uuid, mode: args.includes("--session-id") ? "new" : "resume", launchId, pid: process.pid, prompt: args[args.length - 1] }) + "\\n");
const pane = process.env.FAKE_PANE;
writeFileSync(pane + ".screen", ${JSON.stringify(DEV_CHANNELS_WARNING)});
const started = Date.now();
const tick = setInterval(() => {
  if (Date.now() - started > 600000) process.exit(0);
  if (!existsSync(pane + ".keys") || !readFileSync(pane + ".keys", "utf8").includes("Enter")) return;
  clearInterval(tick);
  writeFileSync(pane + ".screen", ${JSON.stringify(CHANNEL_REGISTERED_LINE)});
  const receipts = join(option(server, "--state-dir"), "buzz-channel", option(server, "--project-id") + ".receipts.jsonl");
  mkdirSync(dirname(receipts), { recursive: true });
  appendFileSync(receipts, JSON.stringify({ type: "registered", registeredAt: Math.floor(Date.now() / 1000), launchId }) + "\\n");
  // As Claude Code names the folder: every character that is not a letter or digit becomes "-".
  const transcript = join(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects", realpathSync(process.cwd()).replace(/[^A-Za-z0-9]/g, "-"), uuid + ".jsonl");
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, "{}\\n");
  // As the acp-cto entry would, a CTO that is told to claims its role from inside this process.
  if (process.env.FAKE_CLAUDE_CLAIM) {
    const claim = spawn(JSON.parse(process.env.FAKE_CLAUDE_CLAIM)[0], [...JSON.parse(process.env.FAKE_CLAUDE_CLAIM).slice(1), "--claimed-session-id", uuid, "--project-id", option(server, "--project-id")],
      { cwd: process.env.FAKE_CLAUDE_CLAIM_CWD, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let said = "";
    claim.stdout.on("data", (chunk) => (said += chunk));
    claim.stderr.on("data", (chunk) => (said += chunk));
    claim.on("exit", (code) => appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ claim: code, said: said.slice(-2000) }) + "\\n"));
  }
  setTimeout(() => process.exit(0), 600000);
}, 100);
`;

const TMUX = `${PRELUDE}
import { spawn } from "node:child_process";
const dir = process.env.FAKE_TMUX_DIR;
mkdirSync(join(dir, "panes"), { recursive: true });
const args = process.argv.slice(2);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const panes = () => load(join(dir, "panes.json"), []);
const sessionOf = (target) => target.replace(/^=/, "").replace(/:$/, "");
const find = (target) => target.startsWith("%") ? panes().find((p) => p.pane === target) : panes().filter((p) => p.session === sessionOf(target) && alive(p.pid)).at(-1);
const start = (session, command) => {
  const list = panes();
  const pane = "%" + (list.length + 1);
  const child = spawn("/bin/sh", [command], { detached: true, stdio: "ignore", env: { ...process.env, FAKE_PANE: join(dir, "panes", pane) } });
  child.unref();
  save(join(dir, "panes.json"), [...list, { pane, session, start: command, pid: child.pid }]);
  wrote();
  process.stdout.write(pane + "\\n");
  process.exit(0);
};
const [verb] = args;
const target = option(args, "-t");
if (verb === "has-session") process.exit(find(target) ? 0 : 1);
if (verb === "new-session") { if (find("=" + option(args, "-s"))) { process.stderr.write("duplicate session\\n"); process.exit(1); } start(option(args, "-s"), args.at(-1)); }
if (verb === "new-window") start(sessionOf(target), args.at(-1));
const pane = target === undefined ? undefined : find(target);
if (!pane) { process.stderr.write("can't find pane: " + target + "\\n"); process.exit(1); }
if (verb === "display-message") {
  const format = args.at(-1);
  process.stdout.write((format === "#{pane_id}" ? pane.pane : format === "#{pane_start_command}" ? pane.start : format === "#{pane_dead}" ? (alive(pane.pid) ? "0" : "1") : "") + "\\n");
  process.exit(0);
}
if (verb === "capture-pane") { try { process.stdout.write(readFileSync(join(dir, "panes", pane.pane) + ".screen", "utf8")); } catch {} process.exit(0); }
if (verb === "send-keys") { appendFileSync(join(dir, "panes", pane.pane) + ".keys", args.at(-1) + "\\n"); wrote(); process.exit(0); }
if (verb === "kill-session") { process.kill(-pane.pid, "SIGTERM"); process.exit(0); }
process.stderr.write("fake tmux: unknown " + args.join(" ") + "\\n");
process.exit(2);
`;

/** Writes the fakes into `bin`; `admit` is the relay's admission command. */
export const writeFakeTools = (bin: string): void => {
  mkdirSync(bin, { recursive: true });
  for (const [name, body] of [["gh", GH], ["buzz", BUZZ], ["admit", BUZZ], ["claude.mjs", CLAUDE], ["tmux", TMUX]] as const) {
    writeFileSync(join(bin, name), `#!${process.execPath}\n${body}`);
    chmodSync(join(bin, name), 0o755);
  }
  // A process whose first argument is a path named claude, as the kernel shows Claude Code's to the claim.
  writeFileSync(join(bin, "claude"), `#!/bin/bash\nexec -a "$0" ${JSON.stringify(process.execPath)} ${JSON.stringify(join(bin, "claude.mjs"))} "$@"\n`);
  chmodSync(join(bin, "claude"), 0o755);
};
