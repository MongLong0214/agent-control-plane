import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { ManualClock } from "../../src/core/clock.ts";
import { AuditLog } from "../../src/db/audit.ts";
import { Db } from "../../src/db/database.ts";
import { loadFlow, parseFlow } from "../../src/flow/flow-file.ts";
import { WorkLedger } from "../../src/flow/ledger.ts";
import { WorkService } from "../../src/flow/work-service.ts";
import { issueMarker, prdOf, readmeOf, readProjectFile } from "../../src/project/project-file.ts";
import { cleanupTempDirs, tempDir } from "../helpers/fixtures.ts";

afterAll(cleanupTempDirs);

/**
 * The project file the CEO writes (docs/prd/FLOW_ENGINE_PRD.md §6.4), the project flow's file, and `work add --flow
 * project`, which registers the project before it has a repository.
 */

const GOOD = `
name: widget
visibility: public
description: Counts words.
requirements: [It prints the word count of a file.]
milestones: [{ title: First, due: 2027-01-31 }]
issues: [{ title: Count words, body: Print the count., milestone: First, labels: [feature] }]
private:
  notes:
    - The owner keeps the client's name to himself.
    - Short one.
`;

const write = (text: string): string => {
  const path = join(tempDir("acp-project-file-"), "project.yaml");
  writeFileSync(path, text);
  return path;
};

describe("the project file", () => {
  it("reads a good file, with the public text made from it when the file gives none", () => {
    const read = readProjectFile(write(GOOD));
    if (!read.ok) throw new Error(read.problems.join("\n"));
    expect(read.notes).toBe("The owner keeps the client's name to himself.\nShort one.");
    expect(readmeOf(read.file)).toContain("# widget\n\nCounts words.");
    expect(prdOf(read.file)).toContain("- **First**");
    expect(issueMarker("Count words")).toMatch(/^<!-- acp-issue [0-9a-f]{16} -->$/u);
    expect(readProjectFile(GOOD).ok).toBe(true);
  });

  it("names every mistake of a broken file at once", () => {
    const read = readProjectFile(write(GOOD.replace("visibility: public", "visibility: secret").replace("description: Counts words.\n", "")
      .replace("milestone: First", "milestone: Second").replace("name: widget", "name: wid get")));
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.problems).toHaveLength(4);
    expect(read.problems.join("\n")).toMatch(/visibility[\s\S]*description|description[\s\S]*visibility/u);
    expect(read.problems).toContain("issues[0].milestone: Second is not the title of a milestone in this file");
    expect(read.problems.some((problem) => problem.startsWith("name:"))).toBe(true);
  });

  it("stops at a sentence of the private notes in the public text, whatever its case and spacing, and shows it", () => {
    const read = readProjectFile(write(GOOD.replace("Print the count.", "Print the count.  the OWNER   keeps the client's name to himself")));
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.problems).toEqual([`private.notes says "The owner keeps the client's name to himself.", and so does the public issues[0].body; take it out of one of them`]);
    // A short sentence is looked for too, as whole words: the CEO is told rather than a private sentence published.
    const short = readProjectFile(write(GOOD.replace("Counts words.", "Counts words. Short one.")));
    expect(!short.ok && short.problems).toEqual([`private.notes says "Short one.", and so does the public description; take it out of one of them`]);
    expect(readProjectFile(write(GOOD.replace("Counts words.", "Counts words in shortones."))).ok).toBe(true);
  });

  it("finds a private sentence in any string that reaches GitHub: a label an issue names, a short Korean sentence", () => {
    const read = (extra: string) => readProjectFile(`name: widget\nvisibility: public\ndescription: Counts words.\n${extra}`);
    const label = read('private: {notes: "Do not announce the merger yet."}\nissues: [{title: Launch, labels: ["Do not announce the merger yet."]}]');
    expect(!label.ok && label.problems.join("\n")).toContain("issues[0].labels[0]");
    const korean = read('private: {notes: "매각은 비밀이다."}\nreadme: "매각은 비밀이다."');
    expect(!korean.ok && korean.problems.join("\n")).toContain("readme");
    // A code that ends in a digit or a Latin letter, with a Korean particle after it: signs count for its length, and
    // Hangul after a short one does not hide it.
    const code = read('private: {notes: "ACME-123-45"}\ndescription: ACME-123-45를 인수한다.');
    expect(!code.ok && code.problems.join("\n")).toContain("description");
    const short = read('private: {notes: "AB-12"}\nreadme: "AB-12를 쓴다"');
    expect(!short.ok && short.problems.join("\n")).toContain("readme");
    expect(read('private: {notes: "AB-12"}\nreadme: "AB-123 쓴다"').ok).toBe(true);
    // A Korean word takes its particle without a space, and a long sentence counts wherever it stands.
    const particle = read('private: {notes: "삼성"}\nreadme: "삼성과 함께 만든다."');
    expect(!particle.ok && particle.problems.join("\n")).toContain("readme");
    // Latin letters or digits right after a short one that ends in Hangul do not hide it either.
    const joined = read('private: {notes: 오로라}\nreadme: 오로라API를 연동한다.\nissues: [{title: 오로라2차 배포}]');
    expect(!joined.ok && joined.problems.join("\n")).toMatch(/readme.*issues\[0\]\.title/u);
    const inside = read('private: {notes: "매각 상대는 아직 정하지 않았다"}\nreadme: "그래서 매각 상대는 아직 정하지 않았다고 한다."');
    expect(!inside.ok && inside.problems.join("\n")).toContain("readme");
    expect(read('private: {notes: "cat"}\nreadme: "It concatenates words."').ok).toBe(true);
  });

  it("takes titles as the schema keeps them, and says every problem of a file at once, a private sentence too", () => {
    const read = (extra: string) => readProjectFile(`name: widget\nvisibility: public\ndescription: Counts words.\n${extra}`);
    const blanks = read('milestones: [{title: Alpha}, {title: " Alpha "}]\nissues: [{title: Launch, body: First, milestone: " Alpha"}, {title: "Launch ", body: Second}]');
    expect(!blanks.ok && blanks.problems).toEqual([
      "milestones[1].title: Alpha is already the title of another milestone",
      "issues[1].title: Launch is already the title of another issue",
    ]);
    const all = read('private: {notes: "Keep the merger confidential."}\nreadme: "Keep the merger confidential."\nissues: [{title: Launch, milestone: Missing}]');
    expect(!all.ok && all.problems.some((problem) => problem.includes("Missing"))).toBe(true);
    expect(!all.ok && all.problems.some((problem) => problem.includes("Keep the merger confidential."))).toBe(true);
  });

  it("names the mistakes of a file whose YAML alias names its own list, and does not loop", () => {
    const read = readProjectFile("name: widget\nvisibility: public\nissues: &tasks [*tasks]\n");
    expect(read.ok).toBe(false);
    expect(!read.ok && read.problems.join("\n")).toMatch(/description[\s\S]*issues|issues[\s\S]*description/u);
  });

  it("says when the file cannot be read or is not YAML", () => {
    const missing = readProjectFile(join(tempDir("acp-project-file-"), "none.yaml"));
    expect(!missing.ok && missing.problems[0]).toMatch(/cannot be read/u);
    const garbled = readProjectFile(write("name: [unclosed\n"));
    expect(!garbled.ok && garbled.problems[0]).toMatch(/not YAML/u);
  });
});

describe("the project flow", () => {
  it("is §6.4's graph; only the run and merge kinds of another packet may still be missing", () => {
    const dir = tempDir("acp-project-flow-");
    copyFileSync(fileURLToPath(new URL("../../flows/project.yaml", import.meta.url)), join(dir, "project.yaml"));
    mkdirSync(join(dir, "briefs"));
    for (const brief of ["project", "base", "backlog"]) writeFileSync(join(dir, "briefs", `${brief}.md`), `# ${brief}\n`);
    const loaded = loadFlow(join(dir, "project.yaml"));
    const left = loaded.ok ? [] : loaded.problems.filter((problem) => !/kind (run|merge) is not built yet/u.test(problem));
    expect(left).toEqual([]);
  });
});

describe("work add --flow project", () => {
  // A stand-in with the project flow's start and end, for a build whose engine has no run and merge nodes yet.
  const STAND_IN = parseFlow(`
flow: project
start: brief
nodes:
  brief: { kind: task, to: ceo, brief: briefs/project.md, in: [request], sets: [project_file], next: { ok: end } }
  end: { kind: end, evidence: answer }
`);
  const make = () => {
    if (!STAND_IN.ok) throw new Error(STAND_IN.problems.join("\n"));
    const flow = STAND_IN.flow;
    const db = new Db(":memory:");
    const clock = new ManualClock("2026-12-30T00:00:00.000Z");
    const audit = new AuditLog(db, clock);
    const ledger = new WorkLedger({ db, clock, audit, flows: { flowFor: () => ({ ok: true, flow, digest: "sha256:stand-in", brief: () => null }) } });
    const service = new WorkService({ db, audit, ledger, delivery: { deliverOpenSteps: () => ({ enqueued: [], withdrawn: [] }) } });
    return { db, ledger, service };
  };

  it("registers the project by the item's title, without a repository, and the item opens for the CEO", () => {
    const { db, service } = make();
    const added = service.handle("work.add", { title: "widget", flow: "project", request: "a word counter" });
    expect(added.allowed, JSON.stringify(added)).toBe(true);
    expect(db.all("SELECT project_id, name FROM projects")).toEqual([{ project_id: "widget", name: "widget" }]);
    expect(db.all("SELECT project_id, repository_id, node FROM work_items")).toEqual([{ project_id: "widget", repository_id: null, node: "brief" }]);
    expect(db.all("SELECT role_key FROM work_steps")).toEqual([{ role_key: "CEO" }]);
    expect(db.all("SELECT kind FROM audit_events WHERE kind = 'PROJECT_REGISTERED'")).toHaveLength(1);
    // One item at a time makes a project; once it is dropped, a second one for the same name lives on the same project.
    expect(service.handle("work.add", { title: "widget", flow: "project", request: "again" })).toMatchObject({ allowed: false, reasonCode: "CONFLICT" });
    expect(service.handle("work.drop", { item: "w1", why: "another way" }).allowed).toBe(true);
    expect(service.handle("work.add", { title: "widget", flow: "project", request: "again" }).allowed).toBe(true);
    expect(db.all("SELECT project_id FROM projects")).toHaveLength(1);
    // Any other flow still needs a project that is there.
    expect(service.handle("work.add", { title: "x", project: "nobody", request: "y" })).toMatchObject({ allowed: false, reasonCode: "NOT_FOUND" });
    expect(service.handle("work.add", { title: "x", request: "y" })).toMatchObject({ allowed: false, reasonCode: "INVALID_ARGUMENT" });
  });

  it("a dropped project item tells what stays as it was", () => {
    const { db, ledger } = make();
    const item = ledger.add({ projectId: "widget", title: "widget", request: "a word counter", flow: "project" });
    if (!item.allowed) throw new Error(item.message);
    db.run("INSERT INTO repositories (repository_id, identity, checkout_path, project_id, repository_role, created_at) VALUES ('r1', 'github:acme/widget', '/x/widget', 'widget', 'primary', ?)", [new Date().toISOString()]);
    expect(ledger.drop(`w${item.value.id}`, "the owner changed his mind").allowed).toBe(true);
    const told = db.all<{ input_json: string }>("SELECT input_json FROM work_effects WHERE kind = 'tell_dropped'");
    expect(told).toHaveLength(1);
    expect(JSON.parse(told[0]!.input_json).why).toBe("the owner changed his mind · 남겨 둔 것: 저장소 acme/widget (/x/widget).");
  });
});
