import { RequestError, type PromptRequest, type PromptResponse } from "@agentclientprotocol/sdk";
import { decodePrompt } from "./content.js";
import { sessionBusy, bridgeError } from "./errors.js";
import { normalizeSkillCommand, parseBridgeCommand, parseExtensionCommand } from "./commands.js";
import { executeBridgeCommand } from "./command-handlers.js";
import { availableCommands } from "./sessions.js";
import type { SessionHost } from "./managed-session.js";
import type { ConfigCoordinator } from "./config-coordinator.js";

type TurnRunnerOptions = Pick<SessionHost, "getSession" | "sendUpdate" | "trace"> & {
  configuration: ConfigCoordinator;
};

export function createTurnRunner({
  getSession, sendUpdate, trace, configuration,
}: TurnRunnerOptions) {
  const { publishUsage, syncConfiguration } = configuration;
  return async function prompt(params: PromptRequest): Promise<PromptResponse> {
    const started = Date.now();
    trace({ event: "prompt_received", sessionId: params.sessionId, blocks: params.prompt.length });
    const entry = getSession(params.sessionId);
    if (entry.active || entry.waitingPrompt) throw sessionBusy("Session is busy");
    if (entry.changingConfiguration || entry.autonomous || entry.session.isIdle === false) {
      const waiting = new AbortController();
      entry.waitingPrompt = waiting;
      const cancelled = new Promise<void>(resolve => waiting.signal.addEventListener("abort", () => resolve(), { once: true }));
      try {
        while (entry.changingConfiguration || entry.autonomous || entry.session.isIdle === false) {
          const blocker = entry.changingConfiguration ?? entry.autonomous?.settled ?? entry.session.waitForIdle?.();
          if (!blocker) throw sessionBusy("Session is busy");
          await Promise.race([blocker, cancelled]);
          if (waiting.signal.aborted) {
            trace({ event: "prompt_cancelled_before_dispatch", sessionId: params.sessionId });
            return { stopReason: "cancelled" };
          }
          if (getSession(params.sessionId) !== entry) throw sessionBusy("Session was replaced");
        }
      } finally {
        if (entry.waitingPrompt === waiting) entry.waitingPrompt = undefined;
      }
    }
    if (entry.active) throw sessionBusy("Session is busy");
    const command = parseBridgeCommand(params.prompt);
    const extensionCommand = command ? undefined : parseExtensionCommand(params.prompt, entry.session);
    let decoded: ReturnType<typeof decodePrompt>;
    // Bridge and extension commands ignore attached context, including images that need not be decoded.
    try {
      decoded = extensionCommand
        ? { text: extensionCommand, images: [] }
        : decodePrompt(command ? params.prompt.filter((block) => block.type === "text") : params.prompt);
    } catch (error) {
      trace({ event: "prompt_rejected", sessionId: params.sessionId, code: error instanceof RequestError ? error.code : -32603 });
      throw error;
    }
    const text = command || extensionCommand ? decoded.text : normalizeSkillCommand(decoded.text);
    const { images } = decoded;
    trace({ event: "prompt_decoded", sessionId: params.sessionId, textLength: text.length,
      images: images.length, imageBase64Length: images.reduce((total, image) => total + image.data.length, 0) });
    const stream = entry.stream;
    if (!stream) throw new Error("Session stream is not bound");
    const turn = stream.beginPrompt(Boolean(command));
    const { active, state } = turn;
    try {
      trace({ event: "prompt_dispatched", sessionId: params.sessionId, command: command?.name ?? (extensionCommand ? "extension" : "model") });
      if (command) {
        await executeBridgeCommand(command, {
          session: entry.session, sessionId: params.sessionId, cwd: entry.cwd,
          notify: turn.enqueueText, enqueue: turn.enqueue, trace,
          async syncConfiguration(force = false) {
            const published = await syncConfiguration(params.sessionId, entry, { force });
            if (published) await publishUsage(params.sessionId, entry.session);
            return published;
          },
          publishCommands: () => sendUpdate({ sessionId: params.sessionId, update: {
            sessionUpdate: "available_commands_update", availableCommands: availableCommands(entry.session),
          } }),
        });
      } else if (images.length) {
        await entry.session.prompt(text, { images });
      } else {
        await entry.session.prompt(text);
      }
      while (active.inputs.size) await Promise.all([...active.inputs]);
      if (!active.cancelled && !active.inputError && !state.failed && !state.deliveryFailed) {
        await turn.waitForBackgroundWork({ extensionCommand: Boolean(extensionCommand) });
      }
      while (active.inputs.size) await Promise.all([...active.inputs]);
      active.acceptingInputs = false;
      if (active.inputError) throw active.inputError;
      await turn.flushText();
      if (active.cancelled) return { stopReason: "cancelled" as const };
      if (state.failed) throw new Error(state.failureDetail || "Model returned an error without details");
      if (state.deliveryFailed) throw new Error("Unable to deliver session updates to the ACP client");
      return { stopReason: state.stopReason };
    } catch (error) {
      trace({ event: "prompt_failed", sessionId: params.sessionId,
        code: error instanceof RequestError ? error.code : -32603, cancelled: active.cancelled });
      if (active.cancelled) return { stopReason: "cancelled" as const };
      if (command?.name === "compact" && error instanceof Error) {
        if (error.message === "Compaction cancelled") return { stopReason: "cancelled" as const };
        if (["Already compacted", "Nothing to compact (session too small)"].includes(error.message)) {
          await turn.enqueueText("当前没有需要压缩的历史；可以继续对话。\n");
          if (!state.deliveryFailed) return { stopReason: "end_turn" as const };
        }
      }
      throw bridgeError(command ? `Pi /${command.name} failed` : "Pi prompt failed", error);
    } finally {
      try {
        await turn.finish();
      } finally {
        trace({ event: "prompt_settled", sessionId: params.sessionId, durationMs: Date.now() - started,
          cancelled: active.cancelled });
      }
    }
  };
}
