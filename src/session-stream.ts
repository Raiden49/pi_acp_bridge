import type { SessionUpdate, StopReason } from "@agentclientprotocol/sdk";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { imageLink, toolImageLinks } from "./content.js";
import { errorDetail } from "./errors.js";
import { customMessageUpdates, SUBAGENT_SLASH_RESULT } from "./history.js";
import { ImageLinkStream } from "./image-links.js";
import { createToolUpdates } from "./tool-updates.js";
import type { ConfigCoordinator } from "./config-coordinator.js";
import { currentTurn, type ManagedSession, type SessionHost, type TurnHandle } from "./managed-session.js";
import type { SessionIndex } from "./session-index.js";

export interface PromptTurnState {
  failed: boolean;
  failureDetail?: string;
  stopReason: StopReason;
  deliveryFailed: boolean;
}

export interface PromptTurnScope {
  active: TurnHandle;
  state: PromptTurnState;
  enqueue(task: () => Promise<void>, settleTool?: boolean): Promise<void>;
  enqueueText(text: string, sessionUpdate?: "agent_message_chunk" | "agent_thought_chunk"): Promise<void>;
  flushText(): Promise<void>;
  finish(): Promise<void>;
}

export interface SessionStream {
  markReady(): void;
  abortStartup(): void;
  beginPrompt(command: boolean): PromptTurnScope;
  notify(text: string): void;
  forceSettleAutonomous(): void;
  dispose(): void;
}

interface SessionStreamOptions {
  sessionId: string;
  entry: ManagedSession;
  host: SessionHost;
  configuration: ConfigCoordinator;
  artifactDir: string;
  index: SessionIndex;
}

interface InternalTurn {
  kind: "prompt" | "autonomous";
  handle: TurnHandle;
  ownedTools: Set<string>;
  imageLinks: ImageLinkStream;
  approvalToken?: AbortController;
  promptState?: PromptTurnState;
  resolveSettled: () => void;
}

export function createSessionStream({
  sessionId, entry, host, configuration, artifactDir, index,
}: SessionStreamOptions): SessionStream {
  const { sessions, deleting, isClosed, sendUpdate, trace, indexSession } = host;
  const { usageUpdate, syncConfiguration } = configuration;
  let ready = false;
  let disposed = false;
  let releaseReady!: () => void;
  const readyPromise = new Promise<void>(resolve => { releaseReady = resolve; });
  // Pi listeners are synchronous; serialize all outbound updates on one per-session chain.
  let updates = Promise.resolve();
  const toolUpdates = createToolUpdates(entry.cwd, entry.fileSystem?.changes);
  // Track published open tools separately from each turn's owned tools so
  // settling one turn never aborts an overlapping out-of-turn tool or new turn.
  const publishedTools = new Set<string>();
  const outOfTurnTools = new Set<string>();
  let lastUsage: { used: number; size: number } | undefined;
  let receivingTurn: InternalTurn | undefined;

  function canDeliver() {
    return !disposed && !isClosed() && sessions.get(sessionId) === entry;
  }

  function enqueue(
    task: () => Promise<void>,
    { settleTool = false, turn }: { settleTool?: boolean; turn?: InternalTurn } = {},
  ) {
    updates = updates.then(async () => {
      if (!ready) await readyPromise;
      if (canDeliver() && (!turn?.handle.cancelled || settleTool)) await task();
    }).catch(() => {
      if (turn?.promptState) turn.promptState.deliveryFailed = true;
    });
    return updates;
  }

  function enqueueUpdate(update: SessionUpdate, turn?: InternalTurn) {
    const terminal = update.sessionUpdate === "tool_call_update" && ["completed", "failed"].includes(update.status ?? "");
    return enqueue(async () => {
      if (terminal && !publishedTools.has(update.toolCallId)) return;
      let presented = await toolImageLinks(update, artifactDir);
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "image") {
        presented = { ...update, content: await imageLink(update.content, artifactDir) };
      }
      if (!canDeliver() || (turn?.handle.cancelled && !terminal)) return;
      await sendUpdate({ sessionId, update: presented });
      if (update.sessionUpdate === "tool_call") publishedTools.add(update.toolCallId);
      if (terminal) publishedTools.delete(update.toolCallId);
    }, { settleTool: terminal, turn });
  }

  function enqueueText(
    text: string,
    sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" = "agent_message_chunk",
    turn?: InternalTurn,
  ) {
    return text ? enqueueUpdate({ sessionUpdate, content: { type: "text", text } }, turn) : updates;
  }

  async function refreshUsage(estimatedTokens?: number) {
    if (!canDeliver() || deleting.has(sessionId)) return;
    const update = usageUpdate(entry.session, estimatedTokens);
    if (!update || update.sessionUpdate !== "usage_update") return;
    if (lastUsage?.used === update.used && lastUsage.size === update.size) return;
    await sendUpdate({ sessionId, update });
    lastUsage = update;
  }

  async function flush() {
    await updates;
    if (receivingTurn?.promptState?.deliveryFailed) {
      throw new Error("Unable to deliver session updates to the ACP client");
    }
  }

  async function settleOpenTools(turn: InternalTurn) {
    // Settle only published tools owned by this turn; never disturb overlapping
    // out-of-turn tools or a back-to-back wake-up turn.
    const remaining = [...turn.ownedTools].filter(toolCallId => publishedTools.has(toolCallId));
    for (const toolCallId of remaining) {
      enqueueUpdate({
        sessionUpdate: "tool_call_update", toolCallId, status: "failed",
        content: [{ type: "content", content: { type: "text", text: turn.handle.cancelled
          ? "操作已取消；工具未报告最终结果，已发生的文件变更不会自动撤销。"
          : "本轮已结束，但工具未报告最终结果。" } }],
      }, turn);
    }
    await updates;
    for (const toolCallId of remaining) publishedTools.delete(toolCallId);
  }

  function startTurn(kind: "prompt" | "autonomous", command: boolean): InternalTurn {
    entry.fileSystem?.changes.clear();
    let resolveSettled!: () => void;
    const settled = new Promise<void>(resolve => { resolveSettled = resolve; });
    const promptState = kind === "prompt"
      ? { failed: false, stopReason: "end_turn" as StopReason, deliveryFailed: false }
      : undefined;
    const internal: InternalTurn = {
      kind,
      ownedTools: new Set(),
      imageLinks: new ImageLinkStream(entry.cwd),
      promptState,
      resolveSettled,
      handle: {
        cancelled: false,
        settling: false,
        command,
        acceptingInputs: true,
        inputs: new Set(),
        settled,
        flush,
        notify: (text) => { void enqueueText(text, "agent_message_chunk", internal); },
      },
    };
    internal.approvalToken = entry.session.bridgeApproval?.beginTurn();
    receivingTurn = internal;
    if (kind === "prompt") entry.active = internal.handle;
    else entry.autonomous = internal.handle;
    for (const notice of entry.notices?.splice(0) ?? []) enqueueText(notice, "agent_message_chunk", internal);
    if (kind === "autonomous") trace({ event: "autonomous_turn_started", sessionId });
    return internal;
  }

  async function settleTurn(turn: InternalTurn) {
    if (turn.handle.settling) return;
    // Detach live reception before awaiting teardown so a back-to-back
    // autonomous agent_start creates a fresh turn cleanly. Keep the cancelled
    // approval token active until steered inputs drain, then release it in finally.
    turn.handle.settling = true;
    turn.handle.acceptingInputs = false;
    if (receivingTurn === turn) receivingTurn = undefined;
    entry.session.bridgeApproval?.cancelTurn(turn.approvalToken);
    try {
      while (turn.handle.inputs.size) await Promise.all([...turn.handle.inputs]);
      if (turn.handle.cancelled) entry.session.clearQueue?.();
      const trailing = turn.imageLinks.finish();
      if (turn.kind === "autonomous") enqueueText(trailing, "agent_message_chunk", turn);
      if (!receivingTurn) entry.fileSystem?.changes.clear();
      await updates;
      await settleOpenTools(turn);
      // Extensions can change configuration outside the bridge's setter paths.
      // Compare only at settlement, including failed/cancelled turns, not on deltas.
      if (canDeliver() && !deleting.has(sessionId)) {
        // Do not put this wait in the content queue: model_select hooks may flush UI updates.
        try {
          await syncConfiguration(sessionId, entry, { settled: true });
          await refreshUsage();
        } catch {
          if (turn.promptState) turn.promptState.deliveryFailed = true;
        }
      }
      await updates;
      try {
        if (entry.session.sessionFile && (await index.get(sessionId))?.pending) await indexSession(sessionId, entry);
      } catch (error) {
        if (turn.kind === "prompt") throw error;
      }
    } finally {
      entry.session.bridgeApproval?.finishTurn(turn.approvalToken);
      if (turn.kind === "prompt" && entry.active === turn.handle) entry.active = undefined;
      if (turn.kind === "autonomous" && entry.autonomous === turn.handle) entry.autonomous = undefined;
      turn.resolveSettled();
      if (turn.kind === "autonomous") trace({ event: "autonomous_turn_settled", sessionId, cancelled: turn.handle.cancelled });
    }
  }

  const unsubscribe = entry.session.subscribe((event: AgentSessionEvent) => {
    if (disposed) return;
    if (event.type === "session_info_changed") {
      if (receivingTurn?.handle.cancelled) return;
      void enqueueUpdate({ sessionUpdate: "session_info_update", title: event.name ?? null }, receivingTurn);
      return;
    }
    // Metadata only: distinguish provider/tool/retry waits without logging prompts or arguments.
    if (["agent_start", "message_start", "tool_execution_start", "tool_execution_end", "auto_retry_start", "agent_settled"].includes(event.type)) {
      trace({ event: "sdk_event", sessionId, type: event.type });
    }
    if (!receivingTurn && event.type === "agent_start") {
      startTurn("autonomous", false);
    }
    const turn = receivingTurn;
    if (turn?.handle.cancelled) {
      if (event.type === "tool_execution_end") {
        turn.ownedTools.delete(event.toolCallId);
        const toolTurn = outOfTurnTools.delete(event.toolCallId) ? undefined : turn;
        for (const update of toolUpdates(event)) void enqueueUpdate(update, toolTurn);
      }
      if (event.type === "message_end" && event.message.role === "custom" && event.message.customType === SUBAGENT_SLASH_RESULT) {
        for (const update of customMessageUpdates(event.message)) void enqueueUpdate(update);
      }
      if (event.type === "agent_settled" && turn.kind === "autonomous") {
        void settleTurn(turn);
      }
      return;
    }
    const isOutOfTurnTool = "toolCallId" in event && outOfTurnTools.has(event.toolCallId);
    if (event.type === "tool_execution_start") {
      const parentId = "parentToolCallId" in event && typeof event.parentToolCallId === "string" ? event.parentToolCallId : undefined;
      const isOutOfTurnLaunch = event.toolName === "subagent_launch" && Boolean(parentId && !turn?.ownedTools.has(parentId));
      if (turn && !isOutOfTurnLaunch) turn.ownedTools.add(event.toolCallId);
      else outOfTurnTools.add(event.toolCallId);
    } else if (event.type === "tool_execution_end") {
      turn?.ownedTools.delete(event.toolCallId);
      outOfTurnTools.delete(event.toolCallId);
    }
    if (event.type === "compaction_start") {
      enqueueText(`正在压缩上下文（${event.reason === "manual" ? "手动" : event.reason === "overflow" ? "上下文超限，准备重试" : "接近上下文上限"}）……\n`, "agent_message_chunk", turn);
    } else if (event.type === "compaction_end") {
      enqueueText(event.result
        ? `压缩完成：${event.result.tokensBefore} → 约 ${event.result.estimatedTokensAfter ?? "未知"} token。${event.willRetry ? "继续处理当前请求。" : ""}\n`
        : event.aborted ? "上下文压缩已取消。\n" : "上下文压缩未完成。\n", "agent_message_chunk", turn);
      enqueue(() => refreshUsage(event.result?.estimatedTokensAfter), { turn });
    } else if (event.type === "auto_retry_start" || event.type === "summarization_retry_scheduled") {
      enqueueText(`请求暂时失败，准备重试（${event.attempt}/${event.maxAttempts}，约 ${Math.ceil(event.delayMs / 1000)} 秒后）。\n`, "agent_message_chunk", turn);
    }
    if (event.type === "message_update" && (
      event.assistantMessageEvent.type === "text_delta" || event.assistantMessageEvent.type === "thinking_delta"
    )) {
      const sessionUpdate = event.assistantMessageEvent.type === "thinking_delta"
        ? "agent_thought_chunk" as const : "agent_message_chunk" as const;
      const text = event.assistantMessageEvent.delta;
      const projected = sessionUpdate === "agent_message_chunk" && turn ? turn.imageLinks.push(text) : text;
      enqueueText(projected, sessionUpdate, turn);
    }
    const toolTurn = (isOutOfTurnTool || ("toolCallId" in event && outOfTurnTools.has(event.toolCallId))) ? undefined : turn;
    for (const update of toolUpdates(event)) void enqueueUpdate(update, toolTurn);
    if (event.type === "message_end" && event.message.role === "custom") {
      const customTurn = event.message.customType === SUBAGENT_SLASH_RESULT ? undefined : turn;
      for (const update of customMessageUpdates(event.message)) void enqueueUpdate(update, customTurn);
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      if (turn) enqueueText(turn.imageLinks.finish(), "agent_message_chunk", turn);
      // Pi persists message_end after notifying listeners; read usage from the queued task.
      if (event.message.stopReason !== "error" && event.message.stopReason !== "aborted") {
        enqueue(() => refreshUsage(), { turn });
      }
      if (turn?.promptState) {
        turn.promptState.failed = event.message.stopReason === "error";
        turn.promptState.failureDetail = turn.promptState.failed ? event.message.errorMessage : undefined;
        turn.promptState.stopReason = event.message.stopReason === "aborted" ? "cancelled"
          : event.message.stopReason === "length" ? "max_tokens" : "end_turn";
      } else if (turn?.kind === "autonomous" && event.message.stopReason === "error") {
        enqueueText(`\n\n后台唤醒回合执行失败：${errorDetail(event.message.errorMessage || "Model returned an error without details")}\n`, "agent_message_chunk", turn);
      }
    }
    if (event.type === "agent_settled" && turn?.kind === "autonomous") {
      void settleTurn(turn);
    }
  });

  entry.session.bridgeApproval?.setToolHooks(async toolCallId => {
    await flush();
    if (!publishedTools.has(toolCallId)) throw new Error("Unable to publish tool call before requesting approval");
  }, toolCallId => outOfTurnTools.has(toolCallId));

  return {
    markReady() {
      ready = true;
      releaseReady();
    },
    abortStartup() {
      if (ready) return;
      disposed = true;
      releaseReady();
    },
    beginPrompt(command: boolean): PromptTurnScope {
      const turn = startTurn("prompt", command);
      const state = turn.promptState!;
      return {
        active: turn.handle,
        state,
        enqueue: (task, settleTool = false) => enqueue(task, { settleTool, turn }),
        enqueueText: (text, sessionUpdate = "agent_message_chunk") => enqueueText(text, sessionUpdate, turn),
        flushText: () => enqueueText(turn.imageLinks.finish(), "agent_message_chunk", turn),
        finish: () => settleTurn(turn),
      };
    },
    notify(text: string) {
      const turn = currentTurn(entry);
      if (turn) turn.notify(text);
      else entry.notices!.push(text);
    },
    forceSettleAutonomous() {
      if (receivingTurn?.kind === "autonomous") void settleTurn(receivingTurn);
    },
    dispose() {
      disposed = true;
      releaseReady();
      unsubscribe();
      entry.session.bridgeApproval?.setToolHooks(undefined, undefined);
    },
  };
}
