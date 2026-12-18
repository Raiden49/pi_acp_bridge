import assert from "node:assert/strict";
import { test } from "node:test";
import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CLIENT_METHODS, RequestError, type AgentSideConnection, type SessionNotification } from "@agentclientprotocol/sdk";
import { createEventBus, type AgentSessionEvent, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ApprovalGate } from "../src/approvals.js";
import { normalizeSkillCommand, parseExtensionCommand } from "../src/commands.js";
import { customMessageUpdates, replayHistory } from "../src/history.js";
import { SessionIndex } from "../src/session-index.js";
import { createSessionLifecycle } from "../src/session-lifecycle.js";
import { ensureSessionLivenessRegistry } from "../src/session-liveness.js";
import { availableCommands, resolveSubagentsHostPackageRoot, type BridgeSession } from "../src/sessions.js";
import { createSteeringHandler } from "../src/steering.js";
import { createTurnRunner } from "../src/turn-runner.js";

const errorCode = (code: number) => (error: unknown) => error instanceof RequestError && error.code === code;

test("subagent slash results surface despite display:false and replay omits settled placeholders", () => {
  const placeholder = {
    role: "custom" as const, customType: "subagent-slash-result", display: true, timestamp: 1,
    content: "Running subagent...", details: { requestId: "req-1" },
  };
  const final = {
    role: "custom" as const, customType: "subagent-slash-result", display: false, timestamp: 2,
    content: "## Subagent result\n\nAll checks passed", details: { requestId: "req-1" },
  };
  const orphaned = {
    role: "custom" as const, customType: "subagent-slash-result", display: true, timestamp: 3,
    content: "Running subagent...", details: { requestId: "req-2" },
  };
  const hiddenNotify = {
    role: "custom" as const, customType: "subagent-notify", display: false, timestamp: 4,
    content: "Background task completed", details: { runs: [] },
  };
  const noIdSlash = {
    role: "custom" as const, customType: "subagent-slash-result", display: false, timestamp: 5,
    content: "## Subagent result\n\nNo request id", details: {},
  };
  assert.deepEqual(customMessageUpdates(hiddenNotify), []);
  const liveFinal = customMessageUpdates(final);
  assert.equal(liveFinal.length, 1);
  assert.ok(liveFinal[0].sessionUpdate === "agent_message_chunk" && liveFinal[0].content.type === "text");
  assert.equal(liveFinal[0].content.text, "## Subagent result\n\nAll checks passed\n\n");
  assert.equal(customMessageUpdates(noIdSlash).length, 1);

  const replayed = [...replayHistory({ messages: [placeholder, final, orphaned, hiddenNotify] } as BridgeSession)];
  assert.equal(replayed.length, 2);
  assert.ok(replayed[0].sessionUpdate === "agent_message_chunk" && replayed[0].content.type === "text");
  assert.match(replayed[0].content.text, /^## Subagent result/);
  assert.ok(replayed[1].sessionUpdate === "agent_message_chunk" && replayed[1].content.type === "text");
  assert.equal(replayed[1].content.text, "Running subagent...\n\n");
});

test("extension and skill commands tolerate Air editor context blocks", () => {
  const session = {
    extensionRunner: {
      getCommand: (name: string) => name === "subagents-doctor" || name === "subagents-guide" ? { invocationName: name } : undefined,
      getRegisteredCommands: () => [
        { invocationName: "subagents-doctor", description: "doctor" },
        { invocationName: "subagents-inspect-rpc", description: "internal" },
      ],
    },
  } as unknown as BridgeSession;

  assert.equal(parseExtensionCommand([
    { type: "text", text: "/subagents-doctor\n\ncontext: renderer=ide\nfile=src/index.ts" },
    { type: "resource", resource: { uri: "file:///a.ts", text: "ignored" } },
  ], session), "/subagents-doctor");
  assert.equal(parseExtensionCommand([
    { type: "text", text: "/subagents-guide workflows\n\ncontext: renderer=ide" },
  ], session), "/subagents-guide workflows");
  assert.equal(parseExtensionCommand([{ type: "text", text: "/unknown\n\ncontext: renderer=ide" }], session), undefined);
  assert.equal(normalizeSkillCommand("/skill:tdd\n\ncontext: renderer=ide"), "/skill:tdd \n\ncontext: renderer=ide");
  assert.equal(normalizeSkillCommand("plain text"), "plain text");

  const advertised = availableCommands(session).map(command => command.name);
  assert.ok(advertised.includes("subagents-doctor"));
  assert.ok(!advertised.includes("subagents-inspect-rpc"));
});

test("autonomous turns stream, coordinate with prompt/steering/cancel/close, and forward idle slash results", async t => {
  await mkdir(".scratch", { recursive: true });
  const root = await mkdtemp(resolve(".scratch/acp-subagent-stream-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const emit = (event: AgentSessionEvent) => { for (const listener of listeners) listener(event); };
  const updates: SessionNotification[] = [];
  let idle = true;
  let steered: string | undefined;
  let prompted: string | undefined;
  let aborted = false;
  const sessionFile = join(root, "2026-01-01T00-00-00-000Z_live-auto.jsonl");
  await writeFile(sessionFile, [
    { type: "session", version: 3, id: "live-auto", cwd: root, timestamp: "2026-01-01T00:00:00Z" },
    { type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01Z", message: { role: "user", content: "hi", timestamp: 1 } },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
  const session = {
    sessionFile,
    get isIdle() { return idle; },
    subscribe(listener: (event: AgentSessionEvent) => void) { listeners.add(listener); return () => listeners.delete(listener); },
    getContextUsage() { return undefined; },
    async prompt(text: string, options?: { streamingBehavior?: string; preflightResult?: (result: string) => void }) {
      if (options?.streamingBehavior === "steer") {
        steered = text;
        options.preflightResult?.("queued");
        return;
      }
      prompted = text;
    },
    async abort() {
      aborted = true;
      idle = true;
      emit({ type: "agent_settled", aborted: true } as AgentSessionEvent);
    },
    dispose() {},
  } as unknown as BridgeSession;

  const client = { async sessionUpdate(update: SessionNotification) { updates.push(update); } } as AgentSideConnection;
  const lifecycle = createSessionLifecycle({
    client, trace() {}, artifactDir: root, sessionIndexPath: join(root, "index.json"), sessionDir: root,
    async createSession() { return session; },
  });
  t.after(() => lifecycle.shutdown());
  const { methods, host, configuration } = lifecycle;
  const prompt = createTurnRunner({ ...host, configuration });
  const extMethod = createSteeringHandler(host, prompt);
  const { sessionId } = await methods.newSession({ cwd: root, mcpServers: [] });

  // Autonomous wake-up starts while idle.
  idle = false;
  emit({ type: "agent_start" });
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Wake reply" } } as AgentSessionEvent);
  emit({ type: "tool_execution_start", toolCallId: "auto-1", toolName: "read", args: { path: "README.md" } });
  // Steering injects cleanly into the active autonomous turn.
  assert.deepEqual(await extMethod("_session/steering", { sessionId, prompt: [{ type: "text", text: "steer auto" }] }), { outcome: "injected" });
  assert.equal(steered, "steer auto");
  // Fork and non-live config changes reject as busy while autonomous turn runs.
  await assert.rejects(async () => methods.unstable_forkSession!({ sessionId, cwd: root }), errorCode(-32900));
  await assert.rejects(configuration.setSessionConfigOption({ sessionId, configId: "custom", value: "v" }), errorCode(-32900));
  // Incoming user prompt queues behind the autonomous turn instead of colliding.
  const queuedPrompt = prompt({ sessionId, prompt: [{ type: "text", text: "after wake" }] });
  assert.equal(prompted, undefined);

  // Settle autonomous turn with an unfinished tool, verifying cleanup and prompt dispatch.
  idle = true;
  emit({ type: "agent_settled", aborted: false } as AgentSessionEvent);
  assert.deepEqual(await queuedPrompt, { stopReason: "end_turn" });
  assert.equal(prompted, "after wake");
  assert.ok(updates.some(({ update }) => update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" && update.content.text === "Wake reply"));
  assert.ok(updates.some(({ update }) => update.sessionUpdate === "tool_call_update" && update.toolCallId === "auto-1" && update.status === "failed"));

  // Out-of-turn /run completion delivers final subagent-slash-result while idle.
  updates.length = 0;
  emit({
    type: "message_end",
    message: { role: "custom", customType: "subagent-slash-result", display: false, content: "## Subagent result\n\ndone", details: { requestId: "run-1" }, timestamp: 1 },
  } as AgentSessionEvent);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(updates.some(({ update }) => update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" && update.content.text.includes("done")));

  // Cancel aborts a running autonomous turn.
  idle = false;
  emit({ type: "agent_start" });
  await methods.cancel({ sessionId });
  assert.equal(aborted, true);
});

test("session/load gates early autonomous wake-ups behind readiness and avoids deadlock on load failure", async t => {
  await mkdir(".scratch", { recursive: true });
  const root = await mkdtemp(resolve(".scratch/acp-load-gate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionFile = join(root, "2026-01-01T00-00-00-000Z_s1.jsonl");
  await writeFile(sessionFile, [
    { type: "session", version: 3, id: "s1", cwd: root, timestamp: "2026-01-01T00:00:00Z" },
    { type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01Z", message: { role: "user", content: "hi", timestamp: 1 } },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n");

  const order: string[] = [];
  let failReplay = false;
  const client = {
    async sessionUpdate({ update }: SessionNotification) {
      if (failReplay && update.sessionUpdate === "user_message_chunk") throw new Error("replay failed");
      if (update.sessionUpdate === "user_message_chunk") order.push("replay");
      else if (update.sessionUpdate === "available_commands_update") order.push("commands");
      else if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") order.push(`live:${update.content.text}`);
    },
  } as AgentSideConnection;

  const lifecycle = createSessionLifecycle({
    client, trace() {}, artifactDir: root, sessionIndexPath: join(root, "index.json"), sessionDir: root,
    async createSession(_cwd, file) {
      const listeners = new Set<(event: AgentSessionEvent) => void>();
      return {
        sessionFile: file,
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
        resourceLoader: { getSkills: () => ({ skills: [] }) },
        subscribe(listener: (event: AgentSessionEvent) => void) {
          listeners.add(listener);
          // Emit an autonomous wake-up immediately during bind, before replay finishes.
          queueMicrotask(() => {
            for (const fn of listeners) {
              fn({ type: "agent_start" });
              fn({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "early" } } as AgentSessionEvent);
            }
          });
          return () => listeners.delete(listener);
        },
        getContextUsage() { return undefined; },
        async bindExtensions() {},
        async abort() { for (const fn of listeners) fn({ type: "agent_settled", aborted: true } as AgentSessionEvent); },
        dispose() {},
      } as unknown as BridgeSession;
    },
  });
  t.after(() => lifecycle.shutdown());

  // First attempt fails during replay: must reject cleanly without deadlocking on ready gate.
  failReplay = true;
  await assert.rejects(async () => lifecycle.methods.loadSession!({ sessionId: "s1", cwd: root, mcpServers: [] }));
  assert.deepEqual(order, []);

  // Second attempt succeeds: live wake-up flushes strictly after replay and commands advertisement.
  failReplay = false;
  await lifecycle.methods.loadSession!({ sessionId: "s1", cwd: root, mcpServers: [] });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(order, ["replay", "commands", "live:early"]);
});

test("approval gate treats subagents_enable/bg_wait as read-only and supports out-of-turn subagent_launch", async () => {
  let permissionCalls = 0;
  let releasePermission!: () => void;
  let seenSignal: AbortSignal | undefined;
  const gate = new ApprovalGate({
    async request(method: string, _params: unknown, options?: { cancellationSignal?: AbortSignal }) {
      assert.equal(method, CLIENT_METHODS.session_request_permission);
      permissionCalls++;
      seenSignal = options?.cancellationSignal;
      await new Promise<void>(resolve => { releasePermission = resolve; });
      return { outcome: { outcome: "selected", optionId: "allow" } };
    },
  } as unknown as Pick<AgentSideConnection, "request">);
  let toolCallHandler!: (event: { toolName: string; toolCallId: string; input: Record<string, unknown> }, ctx: { signal?: AbortSignal }) => Promise<unknown>;
  const extension = gate.extensions()[0];
  const factory = typeof extension === "function" ? extension : extension.factory;
  await factory({
    on(event: string, handler: typeof toolCallHandler) { if (event === "tool_call") toolCallHandler = handler; },
    getAllTools: () => [],
  } as unknown as ExtensionAPI);
  gate.bind("s1");

  gate.setMode("plan");
  assert.equal(await toolCallHandler({ toolName: "subagents_enable", toolCallId: "1", input: {} }, {}), undefined);
  assert.equal(await toolCallHandler({ toolName: "bg_wait", toolCallId: "2", input: {} }, {}), undefined);
  assert.equal((await toolCallHandler({ toolName: "subagent", toolCallId: "3", input: { agent: "worker" } }, {}) as { block?: boolean })?.block, true);
  assert.equal((await toolCallHandler({ toolName: "subagent_launch", toolCallId: "4", input: { key: "w" } }, {}) as { block?: boolean })?.block, true);
  assert.equal((await toolCallHandler({ toolName: "subagent_supervisor", toolCallId: "5", input: { action: "reply" } }, {}) as { block?: boolean })?.block, true);

  // Normal turn completion must not abort an overlapping out-of-turn subagent_launch; cancelAll() does.
  let checkedToolId: string | undefined;
  gate.setToolHooks(async id => { checkedToolId = id; }, id => id === "wf/1");
  gate.setMode("ask");
  const token = gate.beginTurn();
  const pending = toolCallHandler({ toolName: "subagent_launch", toolCallId: "wf/1", input: { key: "step2" } }, {});
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(checkedToolId, "wf/1");
  assert.equal(permissionCalls, 1);
  gate.finishTurn(token);
  assert.equal(seenSignal?.aborted, false);
  gate.cancelAll();
  assert.equal(seenSignal?.aborted, true);
  assert.equal((await pending as { block?: boolean })?.block, true);
  releasePermission?.();
});

test("autonomous turns support native questions, end-to-end idle subagent_launch cancel, and per-turn image stream isolation", async t => {
  await mkdir(".scratch", { recursive: true });
  const root = await mkdtemp(resolve(".scratch/acp-subagent-ui-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const emit = (event: AgentSessionEvent) => { for (const listener of listeners) listener(event); };
  const updates: SessionNotification[] = [];
  let permissionSignal: AbortSignal | undefined;
  let permissionRequested!: () => void;
  const onPermission = new Promise<void>(resolve => { permissionRequested = resolve; });
  let releasePermission: (() => void) | undefined;
  t.after(() => releasePermission?.());

  const client = {
    async sessionUpdate(notification: SessionNotification) { updates.push(notification); },
    async request(method: string, _params: unknown, options?: { cancellationSignal?: AbortSignal }) {
      if (method === "elicitation/create") return { action: "accept", content: { answer: "yes" } };
      if (method === CLIENT_METHODS.session_request_permission) {
        permissionSignal = options?.cancellationSignal;
        permissionRequested();
        await new Promise<void>(resolve => { releasePermission = resolve; });
        return { outcome: { outcome: "selected", optionId: "allow" } };
      }
      throw new Error(`Unexpected method ${method}`);
    },
  } as unknown as AgentSideConnection;

  let toolCallHandler!: (event: { toolName: string; toolCallId: string; input: Record<string, unknown> }, ctx: { signal?: AbortSignal }) => Promise<unknown>;
  let shouldThrow = false;
  const lifecycle = createSessionLifecycle({
    client, trace() {}, artifactDir: root, sessionIndexPath: join(root, "index.json"), sessionDir: root,
    async createSession(_cwd, _file, _mcp, _id, _fs, approval) {
      const ext = approval!.extensions()[0];
      const factory = typeof ext === "function" ? ext : ext.factory;
      await factory({
        on(event: string, handler: typeof toolCallHandler) { if (event === "tool_call") toolCallHandler = handler; },
        getAllTools: () => [],
      } as unknown as ExtensionAPI);
      return {
        subscribe(listener: (event: AgentSessionEvent) => void) { listeners.add(listener); return () => listeners.delete(listener); },
        getContextUsage() { return undefined; },
        async prompt() {
          if (shouldThrow) {
            // Leave an unclosed backtick in the prompt's ImageLinkStream before throwing.
            emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "`unclosed" } } as AgentSessionEvent);
            throw new Error("boom");
          }
          emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "![pic](a.png)" } } as AgentSessionEvent);
        },
        async abort() { emit({ type: "agent_settled", aborted: true } as AgentSessionEvent); },
        dispose() {},
      } as unknown as BridgeSession;
    },
  });
  t.after(() => lifecycle.shutdown());
  lifecycle.configureClient({ elicitation: { form: {} } });
  const { methods, host, configuration } = lifecycle;
  const prompt = createTurnRunner({ ...host, configuration });
  const { sessionId } = await methods.newSession({ cwd: root, mcpServers: [] });
  await configuration.setSessionConfigOption({ sessionId, configId: "approval", value: "ask" });

  // Questions (elicitation/create) work during an autonomous turn.
  emit({ type: "agent_start" });
  const answer = await host.getSession(sessionId).questions!.ask({ kind: "text", message: "Approve?" });
  assert.equal(answer, "yes");
  emit({ type: "agent_settled", aborted: false } as AgentSessionEvent);
  await new Promise(resolve => setTimeout(resolve, 10));

  // Idle out-of-turn subagent_launch publishes tool_call, asks permission, and cancels via session/cancel.
  emit({ type: "tool_execution_start", toolCallId: "wf-idle/1", toolName: "subagent_launch", args: { key: "k" }, parentToolCallId: "wf-idle" } as AgentSessionEvent);
  const approvalPromise = toolCallHandler({ toolName: "subagent_launch", toolCallId: "wf-idle/1", input: { key: "k" } }, {});
  await onPermission;
  await methods.cancel({ sessionId });
  assert.equal(permissionSignal?.aborted, true);
  assert.equal((await approvalPromise as { block?: boolean })?.block, true);
  releasePermission?.();
  emit({ type: "tool_execution_end", toolCallId: "wf-idle/1", toolName: "subagent_launch", result: { content: [{ type: "text", text: "blocked" }] }, isError: true } as AgentSessionEvent);

  // Failed prompt with unclosed backtick must not corrupt next turn's ImageLinkStream.
  shouldThrow = true;
  await assert.rejects(prompt({ sessionId, prompt: [{ type: "text", text: "fail" }] }));
  updates.length = 0;
  shouldThrow = false;
  await prompt({ sessionId, prompt: [{ type: "text", text: "ok" }] });
  const text = updates.filter(u => u.update.sessionUpdate === "agent_message_chunk" && u.update.content.type === "text")
    .map(u => u.update.sessionUpdate === "agent_message_chunk" && u.update.content.type === "text" ? u.update.content.text : "").join("");
  assert.match(text, /\[pic\]\(file:\/\//);
});

test("back-to-back autonomous wake-up during settlement and overlapping out-of-turn tools stay intact", async t => {
  await mkdir(".scratch", { recursive: true });
  const root = await mkdtemp(resolve(".scratch/acp-subagent-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const emit = (event: AgentSessionEvent) => { for (const listener of listeners) listener(event); };
  const updates: SessionNotification[] = [];
  let firstUpdateEntered!: () => void;
  const firstUpdateHeld = new Promise<void>(resolve => { firstUpdateEntered = resolve; });
  let releaseFirstUpdate: (() => void) | undefined;
  let holdFirstUpdate = false;
  t.after(() => releaseFirstUpdate?.());
  const client = {
    async sessionUpdate(notification: SessionNotification) {
      if (holdFirstUpdate && notification.update.sessionUpdate === "agent_message_chunk") {
        holdFirstUpdate = false;
        await new Promise<void>(resolve => {
          releaseFirstUpdate = resolve;
          firstUpdateEntered();
        });
      }
      updates.push(notification);
    },
  } as AgentSideConnection;
  const session = {
    subscribe(listener: (event: AgentSessionEvent) => void) { listeners.add(listener); return () => listeners.delete(listener); },
    getContextUsage() { return undefined; },
    async prompt() {},
    async abort() { emit({ type: "agent_settled", aborted: true } as AgentSessionEvent); },
    dispose() {},
  } as unknown as BridgeSession;

  const lifecycle = createSessionLifecycle({
    client, trace() {}, artifactDir: root, sessionIndexPath: join(root, "index.json"), sessionDir: root,
    async createSession() { return session; },
  });
  t.after(() => lifecycle.shutdown());
  const { methods, host, configuration } = lifecycle;
  const prompt = createTurnRunner({ ...host, configuration });
  const { sessionId } = await methods.newSession({ cwd: root, mcpServers: [] });

  // Overlapping out-of-turn subagent_launch survives normal prompt completion.
  emit({ type: "tool_execution_start", toolCallId: "old-wf/1", toolName: "subagent_launch", args: { key: "child" }, parentToolCallId: "old-wf" } as AgentSessionEvent);
  await prompt({ sessionId, prompt: [{ type: "text", text: "unrelated turn" }] });
  assert.ok(!updates.some(({ update }) => update.sessionUpdate === "tool_call_update" && update.toolCallId === "old-wf/1" && update.status === "failed"));
  emit({ type: "tool_execution_end", toolCallId: "old-wf/1", toolName: "subagent_launch", result: { content: [{ type: "text", text: "ok" }] }, isError: false } as AgentSessionEvent);

  // Back-to-back autonomous wake-up fires while first autonomous turn is awaiting teardown.
  holdFirstUpdate = true;
  emit({ type: "agent_start" });
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "first" } } as AgentSessionEvent);
  await firstUpdateHeld;
  emit({ type: "agent_settled", aborted: false } as AgentSessionEvent);
  // First turn is now mid-teardown (blocked on releaseFirstUpdate); start second wake-up immediately.
  emit({ type: "agent_start" });
  emit({ type: "tool_execution_start", toolCallId: "second-tool", toolName: "read", args: { path: "a" } });
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "second" } } as AgentSessionEvent);
  releaseFirstUpdate?.();
  await new Promise(resolve => setTimeout(resolve, 15));
  // First turn's settlement must not fail second-tool or clear entry.autonomous.
  assert.ok(!updates.some(({ update }) => update.sessionUpdate === "tool_call_update" && update.toolCallId === "second-tool" && update.status === "failed"));
  assert.ok(host.getSession(sessionId).autonomous);
  emit({ type: "tool_execution_end", toolCallId: "second-tool", toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false } as AgentSessionEvent);
  emit({ type: "agent_settled", aborted: false } as AgentSessionEvent);
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(host.getSession(sessionId).autonomous, undefined);
  assert.ok(updates.some(({ update }) => update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" && update.content.text === "second"));
  assert.ok(updates.some(({ update }) => update.sessionUpdate === "tool_call_update" && update.toolCallId === "second-tool" && update.status === "completed"));
});

test("standalone host SDK fallback and session deletion child-dir cleanup enforce strict boundaries", async t => {
  await mkdir(".scratch", { recursive: true });
  const root = await mkdtemp(resolve(".scratch/acp-subagent-fs-"));
  const standaloneRoot = await mkdtemp(join(tmpdir(), "pi-acp-standalone-"));
  t.after(() => Promise.all([
    rm(root, { recursive: true, force: true }),
    rm(standaloneRoot, { recursive: true, force: true }),
  ]));

  // Standalone fallback matches exact version and ignores mismatch when no ancestor node_modules exists.
  const entry = join(standaloneRoot, "dist", "index.js");
  await mkdir(join(standaloneRoot, "dist"), { recursive: true });
  await writeFile(entry, "");
  const releasePkg = join(standaloneRoot, "agent", "install", "releases", "1.9.0", "node_modules", "@earendil-works", "pi-coding-agent");
  await mkdir(releasePkg, { recursive: true });
  await writeFile(join(releasePkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.9.0" }));
  assert.equal(await resolveSubagentsHostPackageRoot(join(standaloneRoot, "agent"), entry, "1.9.0"), releasePkg);
  assert.equal(await resolveSubagentsHostPackageRoot(join(standaloneRoot, "agent"), entry, "1.8.0"), undefined);
  // Ancestor node_modules suppresses the standalone fallback.
  assert.equal(await resolveSubagentsHostPackageRoot(join(standaloneRoot, "agent"), resolve("dist/index.js"), "1.9.0"), undefined);

  // SessionIndex.delete removes standard timestamped sibling child dir, but never symlinks or non-standard dirs.
  const sessionsDir = join(root, "sessions");
  const keepTarget = join(root, "keep-target");
  await Promise.all([mkdir(sessionsDir), mkdir(keepTarget)]);
  const index = new SessionIndex(join(root, "index.json"));

  const standardFile = join(sessionsDir, "2026-01-01T00-00-00-000Z_s1.jsonl");
  const standardChildDir = join(sessionsDir, "2026-01-01T00-00-00-000Z_s1");
  await writeFile(standardFile, "{}\n");
  await mkdir(join(standardChildDir, "run-1"), { recursive: true });
  await writeFile(join(standardChildDir, "run-1", "child.jsonl"), "{}\n");
  await index.set("s1", { cwd: root, sessionFile: standardFile, nativeId: "s1" });
  await index.delete("s1");
  await assert.rejects(lstat(standardChildDir), { code: "ENOENT" });

  const symlinkFile = join(sessionsDir, "2026-01-01T00-00-00-000Z_s2.jsonl");
  const symlinkDir = join(sessionsDir, "2026-01-01T00-00-00-000Z_s2");
  await writeFile(symlinkFile, "{}\n");
  await symlink(keepTarget, symlinkDir);
  await index.set("s2", { cwd: root, sessionFile: symlinkFile, nativeId: "s2" });
  await index.delete("s2");
  assert.ok((await lstat(symlinkDir)).isSymbolicLink());
  assert.ok((await lstat(keepTarget)).isDirectory());

  const customFile = join(sessionsDir, "imported.jsonl");
  const customDir = join(sessionsDir, "imported");
  await writeFile(customFile, "{}\n");
  await mkdir(customDir);
  await index.set("s3", { cwd: root, sessionFile: customFile, nativeId: "s3" });
  await index.delete("s3");
  assert.ok((await lstat(customDir)).isDirectory());
});

test("prompt holds open for turn-launched async subagents, streams wake-up in-turn, and allows mid-hold steering", async t => {
  await mkdir(".scratch", { recursive: true });
  const root = await mkdtemp(resolve(".scratch/acp-subagent-hold-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const emit = (event: AgentSessionEvent) => { for (const listener of listeners) listener(event); };
  const eventBus = createEventBus();
  const updates: SessionNotification[] = [];
  let idle = true;
  let subagentLive = false;
  let steeredText: string | undefined;
  const nativeId = "native-hold-1";
  const releaseLiveness = ensureSessionLivenessRegistry().register({
    name: "pi-subagents", sessionId: nativeId, isActive: () => subagentLive,
  });
  t.after(releaseLiveness);

  const session = {
    bridgeEventBus: eventBus,
    sessionManager: { getSessionId: () => nativeId },
    get isIdle() { return idle; },
    subscribe(listener: (event: AgentSessionEvent) => void) { listeners.add(listener); return () => listeners.delete(listener); },
    getContextUsage() { return undefined; },
    async prompt(text: string, options?: { streamingBehavior?: string; preflightResult?: (result: string) => void }) {
      if (options?.streamingBehavior === "steer") {
        steeredText = text;
        idle = false;
        options.preflightResult?.("started");
        emit({ type: "agent_start" });
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Steered ack." } } as AgentSessionEvent);
        emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Steered ack." }], stopReason: "stop" } } as unknown as AgentSessionEvent);
        idle = true;
        emit({ type: "agent_settled", aborted: false } as AgentSessionEvent);
        return;
      }
      idle = false;
      emit({ type: "agent_start" });
      subagentLive = true;
      eventBus.emit("subagent:async-started", { id: "run-1" });
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Launched subagent." } } as AgentSessionEvent);
      emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Launched subagent." }], stopReason: "stop" } } as unknown as AgentSessionEvent);
      idle = true;
      emit({ type: "agent_settled", aborted: false } as AgentSessionEvent);
    },
    async abort() { idle = true; emit({ type: "agent_settled", aborted: true } as AgentSessionEvent); },
    dispose() {},
  } as unknown as BridgeSession;

  const client = { async sessionUpdate(update: SessionNotification) { updates.push(update); } } as AgentSideConnection;
  const lifecycle = createSessionLifecycle({
    client, trace() {}, artifactDir: root, sessionIndexPath: join(root, "index.json"), sessionDir: root,
    async createSession() { return session; },
  });
  t.after(() => lifecycle.shutdown());
  const { methods, host, configuration } = lifecycle;
  const prompt = createTurnRunner({ ...host, configuration });
  const extMethod = createSteeringHandler(host, prompt);
  const { sessionId } = await methods.newSession({ cwd: root, mcpServers: [] });

  let settled = false;
  const turn = prompt({ sessionId, prompt: [{ type: "text", text: "delegate task" }] }).then(result => {
    settled = true;
    return result;
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(settled, false, "prompt must remain open while launched async subagent is live");

  // Mid-hold steering works even while Pi is idle between initial turn and wake-up.
  assert.deepEqual(await extMethod("_session/steering", { sessionId, prompt: [{ type: "text", text: "focus on tests" }] }), { outcome: "injected" });
  assert.equal(steeredText, "focus on tests");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(settled, false, "prompt stays held after steering while subagent is still live");

  // First wake-up turn fails; must surface notice without rejecting the user turn while another run stays live.
  idle = false;
  emit({ type: "agent_start" });
  emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "rate limit" } } as unknown as AgentSessionEvent);
  idle = true;
  emit({ type: "agent_settled", aborted: false } as AgentSessionEvent);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(settled, false);

  // Final wake-up turn completes and subagent liveness clears.
  idle = false;
  emit({ type: "agent_start" });
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "All checks passed." } } as AgentSessionEvent);
  emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "All checks passed." }], stopReason: "stop" } } as unknown as AgentSessionEvent);
  subagentLive = false;
  idle = true;
  emit({ type: "agent_settled", aborted: false } as AgentSessionEvent);

  assert.deepEqual(await turn, { stopReason: "end_turn" });
  const fullText = updates
    .filter(({ update }) => update.sessionUpdate === "agent_message_chunk" && update.content.type === "text")
    .map(({ update }) => update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? update.content.text : "")
    .join("");
  assert.match(fullText, /Launched subagent\.\n\nSteered ack\./);
  assert.match(fullText, /后台唤醒回合执行失败：rate limit/);
  assert.match(fullText, /All checks passed\./);
});

test("held prompt cancels immediately, next unrelated prompt is not held hostage, and /run holds until final result", async t => {
  await mkdir(".scratch", { recursive: true });
  const root = await mkdtemp(resolve(".scratch/acp-subagent-hold-cancel-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const emit = (event: AgentSessionEvent) => { for (const listener of listeners) listener(event); };
  const eventBus = createEventBus();
  const updates: SessionNotification[] = [];
  const cancelledSlashIds: string[] = [];
  eventBus.on("subagent:slash:cancel", payload => {
    const id = (payload as { requestId?: unknown } | undefined)?.requestId;
    if (typeof id === "string") cancelledSlashIds.push(id);
  });

  let subagentLive = false;
  let idle = true;
  const nativeId = "native-hold-cancel-1";
  const releaseLiveness = ensureSessionLivenessRegistry().register({
    name: "pi-subagents", sessionId: nativeId, isActive: () => subagentLive,
  });
  t.after(releaseLiveness);

  const session = {
    bridgeEventBus: eventBus,
    sessionManager: { getSessionId: () => nativeId },
    extensionRunner: {
      getCommand: (name: string) => name === "run" || name === "subagents-status" ? { invocationName: name } : undefined,
      getRegisteredCommands: () => [
        { invocationName: "run", description: "run" },
        { invocationName: "subagents-status", description: "status" },
      ],
      getUIContext: () => ({}),
      async emit() {},
    },
    async bindExtensions() {},
    get isIdle() { return idle; },
    subscribe(listener: (event: AgentSessionEvent) => void) { listeners.add(listener); return () => listeners.delete(listener); },
    getContextUsage() { return undefined; },
    getSessionStats() {
      return {
        sessionId: nativeId, totalMessages: 0, userMessages: 0, assistantMessages: 0, toolResults: 0,
        tokens: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0,
      };
    },
    async prompt(text: string) {
      if (text === "launch") {
        subagentLive = true;
        eventBus.emit("subagent:async-started", { id: "run-cancel" });
        emit({ type: "agent_settled", aborted: false } as AgentSessionEvent);
      } else if (text === "brief-busy") {
        idle = false;
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "busy-ok" } } as AgentSessionEvent);
        setTimeout(() => { idle = true; emit({ type: "agent_settled", aborted: false } as AgentSessionEvent); }, 10);
      } else if (text.startsWith("/run ")) {
        const requestId = text.includes("cancel-me") ? "slash-cancel" : text.includes("stale") ? "slash-stale" : "slash-ok";
        emit({
          type: "message_end",
          message: { role: "custom", customType: "subagent-slash-result", display: true, content: "Running subagent...", details: { requestId }, timestamp: 1 },
        } as AgentSessionEvent);
      } else {
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `reply:${text}` } } as AgentSessionEvent);
        emit({ type: "agent_settled", aborted: false } as AgentSessionEvent);
      }
    },
    async abort() {},
    dispose() {},
  } as unknown as BridgeSession;

  const client = { async sessionUpdate(update: SessionNotification) { updates.push(update); } } as AgentSideConnection;
  const lifecycle = createSessionLifecycle({
    client, trace() {}, artifactDir: root, sessionIndexPath: join(root, "index.json"), sessionDir: root,
    async createSession() { return session; },
  });
  t.after(() => lifecycle.shutdown());
  const { methods, host, configuration } = lifecycle;
  const prompt = createTurnRunner({ ...host, configuration });
  const { sessionId } = await methods.newSession({ cwd: root, mcpServers: [] });

  // Turn 1 launches a live async subagent, then user cancels: must resolve immediately.
  const first = prompt({ sessionId, prompt: [{ type: "text", text: "launch" }] });
  await new Promise(resolve => setTimeout(resolve, 20));
  await methods.cancel({ sessionId });
  assert.deepEqual(await first, { stopReason: "cancelled" });

  // While Turn 1's subagent is still live, unrelated prompts (even briefly non-idle) and commands must not be held hostage.
  assert.equal(subagentLive, true);
  assert.deepEqual(await prompt({ sessionId, prompt: [{ type: "text", text: "hello" }] }), { stopReason: "end_turn" });
  assert.deepEqual(await prompt({ sessionId, prompt: [{ type: "text", text: "brief-busy" }] }), { stopReason: "end_turn" });
  assert.deepEqual(await prompt({ sessionId, prompt: [{ type: "text", text: "/session" }] }), { stopReason: "end_turn" });
  assert.deepEqual(await prompt({ sessionId, prompt: [{ type: "text", text: "/subagents-status" }] }), { stopReason: "end_turn" });

  // /run holds open until its final display:false subagent-slash-result arrives,
  // and releases on subagent:slash:response even if no final message_end is emitted.
  subagentLive = false;
  let slashSettled = false;
  const slashRun = prompt({ sessionId, prompt: [{ type: "text", text: "/run reviewer check" }] }).then(result => {
    slashSettled = true;
    return result;
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(slashSettled, false);
  emit({
    type: "message_end",
    message: { role: "custom", customType: "subagent-slash-result", display: false, content: "## Subagent result\n\nComplete", details: { requestId: "slash-ok" }, timestamp: 2 },
  } as AgentSessionEvent);
  assert.deepEqual(await slashRun, { stopReason: "end_turn" });
  assert.ok(updates.some(({ update }) => update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" && update.content.text.includes("Complete")));

  const slashStale = prompt({ sessionId, prompt: [{ type: "text", text: "/run reviewer stale" }] });
  await new Promise(resolve => setTimeout(resolve, 20));
  eventBus.emit("subagent:slash:response", { requestId: "slash-stale" });
  assert.deepEqual(await slashStale, { stopReason: "end_turn" });

  // Cancelling a held /run releases immediately and emits subagent:slash:cancel.
  const slashCancel = prompt({ sessionId, prompt: [{ type: "text", text: "/run reviewer cancel-me" }] });
  await new Promise(resolve => setTimeout(resolve, 20));
  await methods.cancel({ sessionId });
  assert.deepEqual(await slashCancel, { stopReason: "cancelled" });
  assert.deepEqual(cancelledSlashIds, ["slash-cancel"]);
});
