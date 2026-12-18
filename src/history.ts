import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { sessionEntryToContextMessages, type CustomMessageEntry } from "@earendil-works/pi-coding-agent";
import type { BridgeSession } from "./sessions.js";
import { displayContent } from "./content.js";

export const SUBAGENT_SLASH_RESULT = "subagent-slash-result";

export function subagentSlashRequestId(message: Pick<CustomMessageEntry, "customType" | "details">): string | undefined {
  if (message.customType !== SUBAGENT_SLASH_RESULT) return undefined;
  const id = (message.details as { requestId?: unknown } | undefined)?.requestId;
  return typeof id === "string" && id ? id : undefined;
}

export function customMessageUpdates(message: Pick<CustomMessageEntry, "customType" | "content" | "display" | "details">): SessionUpdate[] {
  // pi-subagents marks final slash-command results display:false when hasUI is
  // true because TUI renders them via a stateful in-place component. ACP has no
  // component renderer, so surface the final export text here.
  const isSlashResult = message.customType === SUBAGENT_SLASH_RESULT;
  if (!message.display && !isSlashResult) return [];
  const blocks = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
  return blocks.map((content, index) => {
    const displayed = displayContent(content);
    if (isSlashResult && displayed.type === "text" && index === blocks.length - 1 && displayed.text && !displayed.text.endsWith("\n\n")) {
      return { sessionUpdate: "agent_message_chunk" as const, content: { type: "text" as const, text: `${displayed.text.replace(/\n*$/, "")}\n\n` } };
    }
    return { sessionUpdate: "agent_message_chunk" as const, content: displayed };
  });
}

export function* replayHistory(session: BridgeSession): Generator<SessionUpdate> {
  // Model context is compacted; the chat transcript must retain earlier turns.
  const messages = session.sessionManager
    ? session.sessionManager.getBranch().flatMap((entry) =>
      entry.type === "message" || entry.type === "custom_message" ? sessionEntryToContextMessages(entry) : [])
    : session.messages ?? [];
  const settledSlashResults = new Set<string>();
  for (const message of messages) {
    if (message.role === "custom" && !message.display) {
      const id = subagentSlashRequestId(message);
      if (id) settledSlashResults.add(id);
    }
  }
  for (const [index, message] of messages.entries()) {
    if (message.role === "bashExecution") {
      const toolCallId = `pi-bash-${index}-${message.timestamp}`;
      yield { sessionUpdate: "tool_call", toolCallId, title: message.command, kind: "execute",
        status: "in_progress", rawInput: { command: message.command } };
      yield { sessionUpdate: "tool_call_update", toolCallId,
        status: message.cancelled || message.exitCode !== 0 ? "failed" : "completed",
        content: [{ type: "content", content: { type: "text", text: message.output } }],
      };
    } else if (message.role === "custom") {
      const id = message.display ? subagentSlashRequestId(message) : undefined;
      if (id && settledSlashResults.has(id)) continue;
      yield* customMessageUpdates(message);
    } else if (message.role === "toolResult") {
      yield { sessionUpdate: "tool_call_update", toolCallId: message.toolCallId,
        status: message.isError ? "failed" : "completed",
        content: message.content.map((content) => ({ type: "content", content: displayContent(content) })),
      };
    } else if (message.role === "user" || message.role === "assistant") {
      const blocks = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
      for (const content of blocks) {
        if (content.type === "text" || content.type === "image") {
          yield { sessionUpdate: message.role === "user" ? "user_message_chunk" : "agent_message_chunk", content: displayContent(content) };
        } else if (content.type === "thinking") {
          yield { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: content.thinking } };
        } else if (content.type === "toolCall") {
          yield { sessionUpdate: "tool_call", toolCallId: content.id, title: content.name,
            status: "in_progress", rawInput: content.arguments,
          };
        }
      }
    }
  }
}
