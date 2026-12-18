import type { SessionUpdate, StopReason } from "@agentclientprotocol/sdk";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { imageLink, toolImageLinks } from "./content.js";
import { errorDetail } from "./errors.js";
import { customMessageUpdates, SUBAGENT_SLASH_RESULT, subagentSlashRequestId } from "./history.js";
import { ImageLinkStream } from "./image-links.js";
import { hasLiveSessionWork } from "./session-liveness.js";
import { createToolUpdates } from "./tool-updates.js";
import type { ConfigCoordinator } from "./config-coordinator.js";
import { currentTurn, type ManagedSession, type SessionHost, type TurnHandle } from "./managed-session.js";
import type { SessionIndex } from "./session-index.js";

const SUBAGENT_ASYNC_STARTED_EVENT = "subagent:async-started";
const SUBAGENT_ASYNC_COMPLETE_EVENT = "subagent:async-complete";
const SUBAGENT_PROCESS_TERMINAL_EVENT = "subagent:process-terminal";
const SUBAGENT_JOBS_CHANGED_EVENT = "subagent:jobs-changed";
const SUBAGENT_SLASH_RESPONSE_EVENT = "subagent:slash:response";
const SUBAGENT_SLASH_CANCEL_EVENT = "subagent:slash:cancel";
const BACKGROUND_POLL_MS = 250;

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
  waitForBackgroundWork(options: { extensionCommand: boolean }): Promise<void>;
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
  background: {
    wasLiveAtStart: boolean;
    subagentStarted: boolean;
    pendingSlashRequests: Set<string>;
    sawAgentSettled: boolean;
    inFollowupRun: boolean;
  };
  paragraph: {
    emitted: boolean;
    tailNewlines: number;
    pendingBreak: boolean;
  };
  cancelWait?: () => void;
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
      if (turn?.promptState) {
        turn.promptState.deliveryFailed = true;
        turn.handle.wakeHold?.();
      }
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
    if (!text) return updates;
    if (sessionUpdate === "agent_message_chunk" && turn) {
      if (turn.paragraph.pendingBreak) {
        turn.paragraph.pendingBreak = false;
        const leading = text.startsWith("\n\n") ? 2 : text.startsWith("\n") ? 1 : 0;
        const gap = Math.max(0, 2 - turn.paragraph.tailNewlines - leading);
        if (gap > 0) text = "\n".repeat(gap) + text;
      }
      turn.paragraph.emitted = true;
      if (text.endsWith("\n\n")) turn.paragraph.tailNewlines = 2;
      else if (text.endsWith("\n")) turn.paragraph.tailNewlines = text === "\n" ? Math.min(2, turn.paragraph.tailNewlines + 1) : 1;
      else turn.paragraph.tailNewlines = 0;
    }
    return enqueueUpdate({ sessionUpdate, content: { type: "text", text } }, turn);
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
      background: {
        wasLiveAtStart: hasLiveSessionWork(entry.session),
        subagentStarted: false,
        pendingSlashRequests: new Set(),
        sawAgentSettled: false,
        inFollowupRun: false,
      },
      paragraph: {
        emitted: false,
        tailNewlines: 0,
        pendingBreak: false,
      },
      resolveSettled,
      handle: {
        cancelled: false,
        settling: false,
        holding: false,
        command,
        acceptingInputs: true,
        inputs: new Set(),
        settled,
        flush,
        notify: (text) => { void enqueueText(text, "agent_message_chunk", internal); },
        cancelHold: () => {
          if (entry.session.bridgeEventBus && internal.background.pendingSlashRequests.size > 0) {
            for (const requestId of [...internal.background.pendingSlashRequests]) {
              entry.session.bridgeEventBus.emit(SUBAGENT_SLASH_CANCEL_EVENT, { requestId });
            }
            internal.background.pendingSlashRequests.clear();
          }
          internal.cancelWait?.();
        },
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

  async function waitForBackgroundWork(turn: InternalTurn, { extensionCommand }: { extensionCommand: boolean }) {
    const state = turn.promptState;
    let cancelled = false;
    const holdStopped = () => cancelled || turn.handle.cancelled || Boolean(state?.deliveryFailed) || !canDeliver();
    if (!state || turn.handle.command || state.failed || holdStopped()) return;

    const { background } = turn;
    const launchedAsync = (live: boolean) => !extensionCommand && (background.subagentStarted || (!background.wasLiveAtStart && live));
    const initialLive = hasLiveSessionWork(entry.session);
    let holdingAsync = launchedAsync(initialLive);
    const stillPending = () => {
      if (turn.handle.inputs.size > 0 || entry.session.isIdle === false) return true;
      if (background.pendingSlashRequests.size > 0) return true;
      if (!extensionCommand) {
        const live = hasLiveSessionWork(entry.session);
        if (launchedAsync(live)) holdingAsync = true;
        if (holdingAsync && live) return true;
      }
      return false;
    };
    if (!stillPending()) return;

    let wake: (() => void) | undefined;
    const signalWake = () => {
      const resolve = wake;
      wake = undefined;
      resolve?.();
    };
    const cancelWait = () => {
      cancelled = true;
      signalWake();
    };

    // ACP v1 clients stop rendering session/update once session/prompt settles.
    // Hold this prompt turn open while background subagents launched here remain
    // live so completion wake-up turns, tool calls, and approvals stay in-turn.
    turn.handle.holding = true;
    turn.handle.wakeHold = signalWake;
    turn.cancelWait = cancelWait;
    trace({ event: "prompt_holding_background", sessionId });
    const timer = setInterval(signalWake, BACKGROUND_POLL_MS);
    timer.unref?.();
    try {
      for (;;) {
        if (holdStopped()) return;
        if (!stillPending()) {
          await new Promise<void>(resolve => setImmediate(resolve));
          if (holdStopped() || !stillPending()) return;
        }
        await new Promise<void>(resolve => { wake = resolve; });
      }
    } finally {
      clearInterval(timer);
      turn.handle.holding = false;
      if (turn.handle.wakeHold === signalWake) turn.handle.wakeHold = undefined;
      if (turn.cancelWait === cancelWait) turn.cancelWait = undefined;
      trace({ event: "prompt_hold_released", sessionId, cancelled: cancelled || turn.handle.cancelled });
    }
  }

  async function settleTurn(turn: InternalTurn) {
    if (turn.handle.settling) return;
    // Detach live reception before awaiting teardown so a back-to-back
    // autonomous agent_start creates a fresh turn cleanly. Keep the cancelled
    // approval token active until steered inputs drain, then release it in finally.
    turn.handle.settling = true;
    turn.handle.acceptingInputs = false;
    turn.handle.cancelHold?.();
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

  const eventBusCleanups: Array<() => void> = [];
  const bus = entry.session.bridgeEventBus;
  if (bus) {
    eventBusCleanups.push(
      bus.on(SUBAGENT_ASYNC_STARTED_EVENT, () => {
        if (receivingTurn?.kind === "prompt" && !receivingTurn.handle.cancelled) {
          receivingTurn.background.subagentStarted = true;
          receivingTurn.handle.wakeHold?.();
        }
      }),
      bus.on(SUBAGENT_ASYNC_COMPLETE_EVENT, () => { receivingTurn?.handle.wakeHold?.(); }),
      bus.on(SUBAGENT_PROCESS_TERMINAL_EVENT, () => { receivingTurn?.handle.wakeHold?.(); }),
      bus.on(SUBAGENT_JOBS_CHANGED_EVENT, () => { receivingTurn?.handle.wakeHold?.(); }),
      bus.on(SUBAGENT_SLASH_RESPONSE_EVENT, (payload) => {
        const requestId = (payload as { requestId?: unknown } | undefined)?.requestId;
        const target = receivingTurn;
        if (typeof requestId !== "string" || target?.kind !== "prompt" || !target.background.pendingSlashRequests.has(requestId)) return;
        // Let the synchronous final subagent-slash-result message_end run first;
        // if pi-subagents exits early on abort/stale context, release the hold here.
        setImmediate(() => {
          if (target.background.pendingSlashRequests.delete(requestId)) target.handle.wakeHold?.();
        });
      }),
    );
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
    } else if (receivingTurn?.kind === "prompt" && event.type === "agent_start" && (receivingTurn.background.sawAgentSettled || receivingTurn.handle.holding) && !receivingTurn.handle.cancelled) {
      receivingTurn.background.inFollowupRun = true;
      if (receivingTurn.paragraph.emitted) receivingTurn.paragraph.pendingBreak = true;
      receivingTurn.handle.wakeHold?.();
    }
    const turn = receivingTurn;
    if (turn?.handle.cancelled) {
      if (event.type === "tool_execution_end") {
        turn.ownedTools.delete(event.toolCallId);
        const toolTurn = outOfTurnTools.delete(event.toolCallId) ? undefined : turn;
        for (const update of toolUpdates(event)) void enqueueUpdate(update, toolTurn);
      }
      if (event.type === "message_end" && event.message.role === "custom" && event.message.customType === SUBAGENT_SLASH_RESULT) {
        const requestId = subagentSlashRequestId(event.message);
        if (requestId) turn.background.pendingSlashRequests.delete(requestId);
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
      if (event.message.customType === SUBAGENT_SLASH_RESULT && turn?.kind === "prompt") {
        const requestId = subagentSlashRequestId(event.message);
        if (requestId) {
          if (event.message.display) turn.background.pendingSlashRequests.add(requestId);
          else {
            turn.background.pendingSlashRequests.delete(requestId);
            turn.handle.wakeHold?.();
          }
        }
      }
      const customTurn = event.message.customType === SUBAGENT_SLASH_RESULT ? undefined : turn;
      for (const update of customMessageUpdates(event.message)) void enqueueUpdate(update, customTurn);
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      if (turn) enqueueText(turn.imageLinks.finish(), "agent_message_chunk", turn);
      // Pi persists message_end after notifying listeners; read usage from the queued task.
      if (event.message.stopReason !== "error" && event.message.stopReason !== "aborted") {
        enqueue(() => refreshUsage(), { turn });
      }
      if (turn?.promptState && !turn.background.inFollowupRun) {
        turn.promptState.failed = event.message.stopReason === "error";
        turn.promptState.failureDetail = turn.promptState.failed ? event.message.errorMessage : undefined;
        turn.promptState.stopReason = event.message.stopReason === "aborted" ? "cancelled"
          : event.message.stopReason === "length" ? "max_tokens" : "end_turn";
      } else if ((turn?.background.inFollowupRun || turn?.kind === "autonomous") && event.message.stopReason === "error") {
        enqueueText(`\n\n后台唤醒回合执行失败：${errorDetail(event.message.errorMessage || "Model returned an error without details")}\n`, "agent_message_chunk", turn);
      }
    }
    if (event.type === "agent_settled") {
      if (turn?.kind === "autonomous") {
        void settleTurn(turn);
      } else if (turn?.kind === "prompt") {
        turn.background.sawAgentSettled = true;
        turn.handle.wakeHold?.();
      }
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
        waitForBackgroundWork: (options) => waitForBackgroundWork(turn, options),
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
      receivingTurn?.handle.cancelHold?.();
      for (const cleanup of eventBusCleanups) cleanup();
      unsubscribe();
      entry.session.bridgeApproval?.setToolHooks(undefined, undefined);
    },
  };
}
