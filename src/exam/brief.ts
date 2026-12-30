import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { renderStepBrief } from "../flow/brief.ts";
import { loadFlow, nodeOf } from "../flow/flow-file.ts";
import { ExamError } from "./proc.ts";

/** The flow and node a build case is graded on: where the engine gives a CTO a request to build. */
export const BUILD_NODE = { flow: "code", node: "build" } as const;

/**
 * What the engine would give the CTO for the graded node, rendered by `src/flow/brief.ts` from the harness in `flowsDir`
 * with the case's request: the step's own brief, nothing about the exam.
 */
export const buildPrompt = (input: { flowsDir: string; caseId: string; title: string; request: string; project: string; now: string }): string => {
  const parsed = loadFlow(join(input.flowsDir, `${BUILD_NODE.flow}.yaml`));
  if (!parsed.ok) throw new ExamError(`the harness's ${BUILD_NODE.flow} flow does not load: ${parsed.problems.join("; ")}`);
  const flow = parsed.flow;
  const node = nodeOf(flow, BUILD_NODE.node);
  if (node?.kind !== "task") throw new ExamError(`the harness's ${BUILD_NODE.flow} flow has no task node ${BUILD_NODE.node}`);
  let brief: string | null = null;
  try {
    brief = readFileSync(join(input.flowsDir, node.brief), "utf8");
  } catch {
    brief = null;
  }
  const leadsToCi = Object.entries(node.next).find(([, to]) => {
    const next = nodeOf(flow, to);
    return next?.kind === "wait" && next.for === "github.checks";
  })?.[0] ?? null;
  // An item number of the size a real one has, the same for a case every time.
  const item = 100 + (createHash("sha256").update(input.caseId).digest().readUInt16BE(0) % 900);
  return renderStepBrief({
    step: { id: `w${item}.1`, node: BUILD_NODE.node },
    item: { id: item, title: input.title, projectId: input.project, flow: flow.flow, vars: { request: input.request }, pr: null, createdAt: input.now },
    projectName: input.project,
    declared: { in: node.in, maybe: node.maybe ?? [] },
    outcomes: Object.keys(node.next),
    brief,
    tried: [],
    leadsToCi,
    edited: false,
    unseen: false,
    problem: null,
    now: input.now,
  });
};
