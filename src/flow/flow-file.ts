import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";
import { z } from "zod";

const name = z.string().min(1);
const names = z.array(name);
const outcomes = z.record(name, name);

const taskNode = z.object({
  kind: z.literal("task"),
  to: z.enum(["cto", "ceo"]),
  brief: name,
  in: names,
  maybe: names.optional(),
  sets: names.optional(),
  next: outcomes,
  max: z.number().int().min(1).optional(),
  over: name.optional(),
}).strict();

const splitNode = z.object({
  kind: z.literal("split"),
  each: name,
  child: z.object({ flow: name, at: name }).strict(),
  next: z.object({ all_done: name, any_dropped: name }).strict(),
}).strict();

const waitNode = z.object({
  kind: z.literal("wait"),
  for: z.enum(["github.checks", "github.merged"]),
  in: names,
  next: outcomes,
}).strict();

const switchNode = z.object({ kind: z.literal("switch"), by: name, next: outcomes }).strict();

const endNode = z.object({
  kind: z.literal("end"),
  evidence: z.enum(["merged_pr", "children", "answer"]),
  tell: z.literal("owner").optional(),
}).strict();

export type TaskNode = z.infer<typeof taskNode>;
export type SplitNode = z.infer<typeof splitNode>;
export type WaitNode = z.infer<typeof waitNode>;
export type SwitchNode = z.infer<typeof switchNode>;
export type EndNode = z.infer<typeof endNode>;
export type FlowNode = TaskNode | SplitNode | WaitNode | SwitchNode | EndNode;

/** `nodes` holds what the file defines; the built-in `ceo` node is reached through `nodeOf`. */
export interface Flow {
  flow: string;
  start: string;
  nodes: Record<string, FlowNode>;
}

const KINDS: Record<string, z.ZodType<FlowNode>> = {
  task: taskNode,
  split: splitNode,
  wait: waitNode,
  switch: switchNode,
  end: endNode,
};
const LATER_KINDS = new Set(["review", "run", "merge", "ask"]);

export const WAIT_OUTCOMES = {
  "github.checks": ["pass", "fail", "conflict", "closed"],
  "github.merged": ["merged", "closed", "conflict", "fail"],
} as const;

/** Every flow has this node. Nothing leaves it by outcome: the CEO moves the item. */
export const CEO: TaskNode = Object.freeze({
  kind: "task",
  to: "ceo",
  brief: "briefs/ceo.md",
  in: Object.freeze(["request"]) as string[],
  next: Object.freeze({}) as Record<string, string>,
});

export const nodeOf = (flow: Flow, node: string): FlowNode | undefined =>
  node === "ceo" ? CEO : Object.hasOwn(flow.nodes, node) ? flow.nodes[node] : undefined;

export const nextOf = (node: FlowNode): Record<string, string> => ("next" in node ? node.next : {});

/** The node every `merged` outcome in the flow leads to; the graph check allows at most one. */
export const mergedTarget = (flow: Flow): string | undefined =>
  Object.values(flow.nodes).map((node) => nextOf(node)).find((next) => Object.hasOwn(next, "merged"))?.["merged"];

/** Values the engine itself supplies to an `in`. `answer` is not one: some node has to set it. */
const ENGINE_VALUES = ["request", "ci_log", "tried", "pr"];

const edgesOf = (node: FlowNode): string[] => [
  ...Object.values(nextOf(node)),
  ...(node.kind === "task" && node.over !== undefined ? [node.over] : []),
];

export type ParsedFlow = { ok: true; flow: Flow } | { ok: false; problems: string[] };

export const parseFlow = (text: string): ParsedFlow => {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    return { ok: false, problems: [`yaml: ${(error as Error).message}`] };
  }
  const top = z.object({ flow: name, start: name, nodes: z.record(z.string(), z.unknown()) }).strict().safeParse(raw);
  if (!top.success) {
    return { ok: false, problems: top.error.issues.map((issue) => `${issue.path.join(".") || "flow"}: ${issue.message}`) };
  }
  const problems: string[] = [];
  const nodes: Record<string, FlowNode> = {};
  for (const [node, value] of Object.entries(top.data.nodes)) {
    if (node === "ceo") {
      problems.push("ceo: is built into every flow and may not be defined");
      continue;
    }
    const kind = (value as { kind?: unknown } | null)?.kind;
    if (typeof kind === "string" && LATER_KINDS.has(kind)) {
      problems.push(`${node}: kind ${kind} is not built yet`);
      continue;
    }
    const schema = typeof kind === "string" && Object.hasOwn(KINDS, kind) ? KINDS[kind]! : undefined;
    if (!schema) {
      problems.push(`${node}: unknown kind ${String(kind)}`);
      continue;
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      problems.push(...parsed.error.issues.map((issue) => `${node}: ${issue.path.length > 0 ? `${issue.path.join(".")} ` : ""}${issue.message}`));
      continue;
    }
    nodes[node] = parsed.data;
  }
  if (problems.length > 0) return { ok: false, problems };
  const flow: Flow = { flow: top.data.flow, start: top.data.start, nodes };
  const graph = graphProblems(flow);
  return graph.length > 0 ? { ok: false, problems: graph } : { ok: true, flow };
};

/** The flows this build ships: `dist/flows`, or the repository's `flows` when it runs from source. */
export const defaultFlowsDir = (): string => {
  const built = fileURLToPath(new URL("../flows", import.meta.url));
  return existsSync(built) ? built : fileURLToPath(new URL("../../flows", import.meta.url));
};

/** Reads and checks a flow file. A brief it names is beside it, or among the shipped ones. */
export const loadFlow = (path: string): ParsedFlow => {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return { ok: false, problems: [`${path}: ${(error as Error).message}`] };
  }
  const parsed = parseFlow(text);
  if (!parsed.ok) return parsed;
  const missing = Object.entries(parsed.flow.nodes).flatMap(([node, def]) =>
    def.kind === "task" && ![dirname(path), defaultFlowsDir()].some((dir) => existsSync(join(dir, def.brief)))
      ? [`${node}: brief ${def.brief} does not exist`] : []);
  return missing.length > 0 ? { ok: false, problems: missing } : parsed;
};

const graphProblems = (flow: Flow): string[] => {
  const problems: string[] = [];
  const exists = (node: string): boolean => nodeOf(flow, node) !== undefined;
  const entries = Object.entries(flow.nodes);
  const splitsHere = entries.flatMap(([, node]) => (node.kind === "split" && node.child.flow === flow.flow ? [node] : []));

  if (!exists(flow.start)) problems.push(`${flow.start}: start names a node that does not exist`);
  for (const [node, def] of entries) {
    for (const [outcome, target] of Object.entries(nextOf(def))) {
      if (!exists(target)) problems.push(`${node}: next ${outcome} names ${target}, which does not exist`);
    }
    if (def.kind === "wait") {
      const expected: readonly string[] = WAIT_OUTCOMES[def.for];
      const actual = Object.keys(def.next);
      if (actual.length !== expected.length || !expected.every((outcome) => actual.includes(outcome))) {
        problems.push(`${node}: a ${def.for} wait has exactly the outcomes ${expected.join(", ")}`);
      }
    }
    if (def.kind === "task") {
      if ((def.max === undefined) !== (def.over === undefined)) problems.push(`${node}: max and over come together`);
      if (def.over !== undefined && !exists(def.over)) problems.push(`${node}: over names ${def.over}, which does not exist`);
    }
    if (def.kind === "split" && def.child.flow === flow.flow && !exists(def.child.at)) {
      problems.push(`${node}: child.at names ${def.child.at}, which does not exist`);
    }
  }
  // The checks below walk the graph, so they need every name above to resolve.
  if (problems.length > 0) return problems;

  const reached = new Set<string>();
  const queue = [flow.start, ...splitsHere.map((split) => split.child.at)];
  while (queue.length > 0) {
    const node = queue.pop()!;
    if (reached.has(node)) continue;
    reached.add(node);
    queue.push(...edgesOf(nodeOf(flow, node)!));
  }
  for (const [node] of entries) {
    if (!reached.has(node)) problems.push(`${node}: cannot be reached from start or a split's child.at`);
  }

  const into = new Map<string, string[]>();
  for (const [node, def] of entries) {
    for (const target of edgesOf(def)) into.set(target, [...(into.get(target) ?? []), node]);
  }
  const finishes = new Set<string>();
  const back = ["ceo", ...entries.filter(([, def]) => def.kind === "end").map(([node]) => node)];
  while (back.length > 0) {
    const node = back.pop()!;
    if (finishes.has(node)) continue;
    finishes.add(node);
    back.push(...(into.get(node) ?? []));
  }
  for (const [node] of entries) {
    if (!finishes.has(node)) problems.push(`${node}: cannot reach an end or ceo`);
  }

  const provided = new Set([
    ...ENGINE_VALUES,
    ...entries.flatMap(([, def]) => (def.kind === "task" ? def.sets ?? [] : [])),
    ...(splitsHere.length > 0 ? ["paths"] : []),
  ]);
  for (const [node, def] of entries) {
    if (def.kind !== "task" && def.kind !== "wait") continue;
    for (const value of def.in) {
      if (!provided.has(value)) problems.push(`${node}: in names ${value}, which no node sets, no split passes and the engine does not provide`);
    }
  }
  const set = new Set(entries.flatMap(([, def]) => (def.kind === "task" ? def.sets ?? [] : [])));
  for (const [node, def] of entries) {
    if (def.kind === "split" && !set.has(def.each)) problems.push(`${node}: each names ${def.each}, which no node sets`);
    if (def.kind === "switch" && !set.has(def.by)) problems.push(`${node}: by names ${def.by}, which no node sets`);
  }
  const start = nodeOf(flow, flow.start)!;
  if (!((start.kind === "task" || start.kind === "wait") && start.in.includes("request"))) {
    problems.push(`${flow.start}: the start node must read request`);
  }

  const merging = entries.filter(([, def]) => Object.hasOwn(nextOf(def), "merged"));
  const mergedTo = new Set(merging.map(([, def]) => nextOf(def)["merged"]));
  if (mergedTo.size > 1) {
    problems.push(`${merging.map(([node]) => node).join(", ")}: the outcome merged leads to more than one node (${[...mergedTo].join(", ")})`);
  }

  const loop = loopWithoutStop(flow);
  if (loop) problems.push(`${loop.join(" -> ")}: this loop passes neither the body of a node with max nor ceo`);

  for (const [node, def] of entries) {
    if (def.kind !== "task" || def.over === undefined) continue;
    const seen = new Set([node]);
    let at = def.over;
    while (at !== "ceo") {
      if (seen.has(at)) {
        problems.push(`${node}: following over comes back to ${at} before it reaches ceo`);
        break;
      }
      const next = nodeOf(flow, at)!;
      if (next.kind !== "task" || next.over === undefined) {
        problems.push(`${node}: following over stops at ${at}, which has no max and is not ceo`);
        break;
      }
      seen.add(at);
      at = next.over;
    }
  }
  return problems;
};

/**
 * A node is split into a gate, where the `max` diversion happens, and a body, where its step runs. Leaving a
 * body by outcome enters the next node's gate; a gate with `max` may divert to its `over`'s gate. A loop is
 * stopped only by a body that counts visits (one with `max`) or by `ceo`, so those edges are removed and the
 * rest must be acyclic. Returns the names of the nodes on one remaining cycle.
 */
const loopWithoutStop = (flow: Flow): string[] | null => {
  const edges = new Map<string, string[]>();
  const add = (from: string, to: string): void => {
    edges.set(from, [...(edges.get(from) ?? []), to]);
  };
  for (const [node, def] of Object.entries(flow.nodes)) {
    for (const target of Object.values(nextOf(def))) add(`body:${node}`, `gate:${target}`);
    if (def.kind === "task" && def.max !== undefined) add(`gate:${node}`, `gate:${def.over!}`);
    else add(`gate:${node}`, `body:${node}`);
  }
  const state = new Map<string, "open" | "done">();
  const path: string[] = [];
  const visit = (at: string): string[] | null => {
    state.set(at, "open");
    path.push(at);
    for (const to of edges.get(at) ?? []) {
      if (state.get(to) === "open") {
        const cycle = path.slice(path.indexOf(to)).map((id) => id.slice(id.indexOf(":") + 1));
        return cycle.filter((node, index) => cycle.indexOf(node) === index);
      }
      if (!state.has(to)) {
        const found = visit(to);
        if (found) return found;
      }
    }
    path.pop();
    state.set(at, "done");
    return null;
  };
  for (const id of edges.keys()) {
    if (!state.has(id)) {
      const found = visit(id);
      if (found) return found;
    }
  }
  return null;
};
