/**
 * Lines of a Claude Code transcript as the real one writes them (read off live transcripts, 2026-12-30): user and
 * assistant entries, tool calls and results, task notifications, queued commands, channel messages and compactions.
 */

export type Entry = Record<string, unknown>;

export const transcriptLines = (entries: readonly Entry[]): string => `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;

export const at = (base: number, minutes: number): string => new Date(base + minutes * 60_000).toISOString();

export const owner = (when: string, text: string): Entry => ({ type: "user", timestamp: when, origin: { kind: "human" }, message: { role: "user", content: text } });

export const tool = (when: string, id: string, name: string, input: Record<string, unknown>, cwd = "/work"): Entry =>
  ({ type: "assistant", timestamp: when, cwd, message: { role: "assistant", content: [{ type: "tool_use", id, name, input }], stop_reason: "tool_use" } });

export const result = (when: string, id: string, text: string): Entry =>
  ({ type: "user", timestamp: when, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] } });

export const said = (when: string, text: string, stop = "end_turn"): Entry =>
  ({ type: "assistant", timestamp: when, message: { role: "assistant", content: [{ type: "text", text }], stop_reason: stop } });

export const notification = (id: string, task: string, status: string, summary: string, extra = ""): string =>
  `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>${status}</status>\n<summary>${summary}</summary>\n${extra}</task-notification>`;

export const notified = (when: string, note: string): Entry => ({ type: "user", timestamp: when, origin: { kind: "task-notification" }, message: { role: "user", content: note } });

export const channel = (when: string, principal: string, messageId: string, room: string, eventId: string, text: string): Entry => ({
  type: "queue-operation", operation: "enqueue", timestamp: when,
  content: `<channel source="acp-buzz-channel" principal="${principal}" message_id="${messageId}" project="p" room="${room}" event_id="${eventId}" reply_to_event_id="">\n${text}\n</channel>`,
});

export const compaction = (when: string): Entry[] => [
  { type: "system", subtype: "compact_boundary", timestamp: when },
  { type: "user", timestamp: when, isCompactSummary: true, message: { role: "user", content: "This session is being continued from a previous conversation that ran out of context. Summary: ..." } },
];

/** A background Bash call and the result Claude Code gives it. */
export const backgroundBash = (when: string, id: string, task: string, command: string, outputDir: string, description = command): Entry[] => [
  tool(when, id, "Bash", { command, description, run_in_background: true }),
  result(when, id, `Command running in background with ID: ${task}. Output is being written to: ${outputDir}/${task}.output. You will be notified when it completes.`),
];

/** A background subagent call and the result Claude Code gives it. */
export const backgroundAgent = (when: string, id: string, agentId: string, description: string, prompt: string): Entry[] => [
  tool(when, id, "Agent", { description, prompt, run_in_background: true }),
  result(when, id, `Async agent launched successfully.\nagentId: ${agentId} (internal ID - do not mention to user.)`),
];
