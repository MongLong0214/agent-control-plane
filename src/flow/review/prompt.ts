import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import { defaultFlowsDir } from "../flow-file.ts";

/**
 * What the reviewer is given, and how its answer is read. The rules are the brief `briefs/review.md` (the repository's
 * own `.agent-control-plane/flows/briefs/review.md` replaces the shipped one); the request, the change and the earlier
 * findings follow it.
 */

/** A diff longer than this is named by its stat and the command that shows it. */
const DIFF_CHARACTERS = 400_000;
const FILE_CHARACTERS = 4_000;

export const reviewBrief = (checkout: string): string => {
  const own = join(checkout, ".agent-control-plane", "flows", "briefs", "review.md");
  return readFileSync(existsSync(own) ? own : join(defaultFlowsDir(), "briefs", "review.md"), "utf8").trim();
};

export interface EarlierFinding {
  title: string;
  detail: string;
  command: string | null;
  files: { path: string; content: string }[];
  failed: boolean;
  /** What became of it at this head. */
  became: string;
}

export interface EarlierReview {
  head: string;
  verdict: "pass" | "fail";
  findings: EarlierFinding[];
}

export interface PromptInput {
  brief: string;
  repository: string;
  pr: number;
  head: string;
  mergeBase: string;
  request: string;
  minutes: number;
  /** The change to look at: the whole pull request, or what changed since the last reviewed head. */
  change: { text: string; stat: string; range: string; since: string | null; note: string | null };
  earlier: EarlierReview[];
}

const fence = (text: string, language = ""): string => {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}${language}\n${text.replace(/\n$/, "")}\n${ticks}`;
};

export const reviewPrompt = (input: PromptInput): string => {
  const short = (sha: string): string => sha.slice(0, 12);
  const parts = [
    input.brief,
    `재현 하나의 시간 한도: ${input.minutes}분.`,
    `## 요청\n${input.request.trim() || "(요청 없음)"}`,
    `## PR\n${input.repository} #${input.pr}, head ${input.head}, merge base ${input.mergeBase}. 이 PR 전체의 변경은 worktree에서 \`git diff ${input.mergeBase} HEAD\`로 볼 수 있다.`,
  ];
  const heading = input.change.since === null
    ? `## 변경 (merge base ${short(input.mergeBase)}에서 head ${short(input.head)}까지)`
    : `## 지난 리뷰 뒤의 변경 (지난번에 본 head ${short(input.change.since)}에서 head ${short(input.head)}까지, 이 PR이 바꾸는 파일만)`;
  const body = input.change.text.length === 0
    ? "(바뀐 것 없음)"
    : input.change.text.length <= DIFF_CHARACTERS
      ? fence(input.change.text, "diff")
      : `너무 길어 여기 싣지 않는다. worktree에서 \`git diff ${input.change.range}\`로 본다.\n${fence(input.change.stat)}`;
  parts.push([heading, input.change.note, body].filter((part) => part).join("\n"));
  if (input.earlier.length > 0) {
    const reviews = input.earlier.map((earlier, index) => {
      const findings = earlier.findings.length === 0
        ? "지적 없음."
        : earlier.findings.map((finding) => {
          const lines = [`- **${finding.title}** (${finding.command === null ? "의견" : finding.failed ? "재현 실패함" : "재현이 실패하지 않아 의견"})`, `  ${finding.detail.trim().replace(/\n/g, "\n  ")}`];
          if (finding.command !== null) lines.push(`  재현 명령: \`${finding.command}\``);
          for (const file of finding.files) {
            const content = file.content.length > FILE_CHARACTERS ? `${file.content.slice(0, FILE_CHARACTERS)}\n… (잘림)` : file.content;
            lines.push(`  파일 ${file.path}:\n${fence(content)}`);
          }
          lines.push(`  그 뒤: ${finding.became}`);
          return lines.join("\n");
        }).join("\n");
      return `### ${index + 1}번째 리뷰 (head ${short(earlier.head)}, ${earlier.verdict})\n${findings}`;
    });
    parts.push(`## 이전 리뷰\n${reviews.join("\n\n")}`);
  }
  return `${parts.join("\n\n")}\n`;
};

export const AGAIN_PROMPT = (why: string): string =>
  `방금 답은 읽을 수 없었다: ${why}\n처음에 말한 모양의 JSON 하나만 마지막 메시지로 다시 답한다.\n`;

const replySchema = z.object({
  findings: z.array(z.object({
    title: z.string().trim().min(1),
    detail: z.string().default(""),
    files: z.array(z.object({ path: z.string().min(1), content: z.string() })).nullish().transform((files) => files ?? []),
    command: z.string().nullish().transform((command) => (command?.trim() ? command.trim() : null)),
  })),
});

export type Reply = z.infer<typeof replySchema>;

/** The answer as JSON: the whole text, a fenced block in it, or the outermost braces in it. */
export const parseReply = (text: string): { ok: true; reply: Reply } | { ok: false; why: string } => {
  const candidates = [text.trim()];
  for (const match of text.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/g)) candidates.push(match[1]!);
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  let why = text.trim().length === 0 ? "the answer was empty" : "the answer is not JSON";
  for (const candidate of candidates) {
    let value: unknown;
    try {
      value = JSON.parse(candidate);
    } catch {
      continue;
    }
    const parsed = replySchema.safeParse(value);
    if (parsed.success) return { ok: true, reply: parsed.data };
    const issue = parsed.error.issues[0]!;
    why = `${issue.path.join(".") || "answer"}: ${issue.message}`;
  }
  return { ok: false, why };
};
