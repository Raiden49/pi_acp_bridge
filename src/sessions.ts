import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createAgentSessionServices, createAgentSessionFromServices, createEventBus, getAgentDir, SessionManager, SettingsManager, VERSION as piVersion, type AgentSession, type EventBus } from "@earendil-works/pi-coding-agent";
import { RequestError, type McpServer } from "@agentclientprotocol/sdk";
import { bridgeBuiltinExtensions } from "./client-mcp.js";
import { applyInitialModelScope } from "./models.js";
import { bridgeCommands } from "./commands.js";
import { ensureSessionLivenessRegistry } from "./session-liveness.js";
import type { ClientFileSystem } from "./client-filesystem.js";
import type { ApprovalGate } from "./approvals.js";

export interface BridgeDiagnostics {
  agentDir: string;
  startupNotices: string[];
  modelRefresh?: { at: string; status: "success" | "failed"; detail?: string };
}

export type BridgeSession = Pick<AgentSession,
  "prompt" | "subscribe" | "abort" | "dispose" | "setModel" | "setThinkingLevel" |
  "getAvailableThinkingLevels" | "setSessionName" | "getSessionStats" | "getContextUsage" | "reload" | "compact" | "bindExtensions"
> & Partial<Pick<AgentSession,
  "sessionFile" | "sessionManager" | "messages" | "resourceLoader" | "promptTemplates" |
  "settingsManager" | "extensionRunner" | "model" | "thinkingLevel" | "sessionName" | "modelRuntime" | "isIdle" | "waitForIdle" | "clearQueue"
>> & { bridgeDiagnostics?: BridgeDiagnostics; bridgeApproval?: ApprovalGate; bridgeEventBus?: EventBus };

const hiddenExtensionCommands = new Set(["subagents-inspect-rpc"]);

export function availableCommands(session: BridgeSession) {
  const commands = new Map<string, { name: string; description: string }>();
  const add = (name: string, description = "") => {
    if (!commands.has(name)) commands.set(name, { name, description });
  };
  for (const { name, description } of bridgeCommands) add(name, description);
  for (const command of session.extensionRunner?.getRegisteredCommands() ?? []) {
    if (!hiddenExtensionCommands.has(command.invocationName)) add(command.invocationName, command.description);
  }
  for (const template of session.promptTemplates ?? []) add(template.name, template.description);
  if (session.settingsManager?.getEnableSkillCommands()) {
    for (const skill of session.resourceLoader?.getSkills().skills ?? []) add(`skill:${skill.name}`, skill.description);
  }
  return [...commands.values()];
}

const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const SUBAGENTS_PACKAGE_ROOT_ENV = "PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT";

async function hasAncestorPiPackage(entryPoint?: string): Promise<boolean> {
  if (!entryPoint) return false;
  let dir: string;
  try { dir = dirname(await realpath(entryPoint)); }
  catch { return false; }
  for (;;) {
    try {
      const manifest = JSON.parse(await readFile(join(dir, "node_modules", PI_PACKAGE, "package.json"), "utf8")) as { name?: unknown };
      if (manifest.name === PI_PACKAGE) return true;
    } catch {}
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

export async function resolveSubagentsHostPackageRoot(
  agentDir: string,
  entryPoint = process.argv[1],
  sdkVersion = piVersion,
): Promise<string | undefined> {
  if (await hasAncestorPiPackage(entryPoint)) return undefined;
  const candidate = join(agentDir, "install", "releases", sdkVersion, "node_modules", PI_PACKAGE);
  try {
    const manifest = JSON.parse(await readFile(join(candidate, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
    if (manifest.name === PI_PACKAGE && manifest.version === sdkVersion) return candidate;
  } catch {}
  return undefined;
}

export function formatStartupDiagnostics(diagnostics: ReadonlyArray<{ type: string; message: string }>): string[] {
  return diagnostics.map(({ type, message }) => `${type}: ${message.startsWith("models.json error:")
    // Pi 1.7+ forwards models.json parse/schema errors here; never expose raw config contents.
    ? "Invalid Pi model configuration; check models.json (details omitted to avoid exposing configuration contents)"
    : message}`);
}

export async function createWorkspaceSession(cwd: string, sessionFile?: string, mcpServers: McpServer[] = [], sessionId?: string, fileSystem?: ClientFileSystem, approval?: ApprovalGate): Promise<BridgeSession> {
  if (!isAbsolute(cwd) || !(await stat(cwd).catch(() => undefined))?.isDirectory()) {
    throw RequestError.invalidParams("cwd must be an existing absolute directory");
  }
  let sessionManager: SessionManager;
  if (sessionFile) {
    if (!(await stat(sessionFile)).isFile()) throw RequestError.invalidParams("Session file is missing");
    // Pi 1.8 defaults open() without sessionDir to cwd's default directory; keep custom folders attached.
    sessionManager = SessionManager.open(sessionFile, dirname(sessionFile));
    if (sessionManager.getCwd() !== resolve(cwd)) throw RequestError.invalidParams("Session workspace mismatch");
  } else {
    // Keep setup-only sessions off disk, as Pi does. Pending ACP IDs live in the index.
    sessionManager = SessionManager.create(cwd, undefined, sessionId ? { id: sessionId } : undefined);
  }
  const agentDir = getAgentDir();
  if (!process.env[SUBAGENTS_PACKAGE_ROOT_ENV]?.trim()) {
    const fallbackRoot = await resolveSubagentsHostPackageRoot(agentDir);
    if (fallbackRoot) process.env[SUBAGENTS_PACKAGE_ROOT_ENV] = fallbackRoot;
  }
  ensureSessionLivenessRegistry();
  const eventBus = createEventBus();
  const settingsManager = SettingsManager.create(cwd, agentDir);
  // Match the CLI: register extension providers before resolving historical selection.
  const services = await createAgentSessionServices({ cwd, agentDir, settingsManager, resourceLoaderOptions: {
    eventBus,
    extensionFactories: [...bridgeBuiltinExtensions(mcpServers), ...(fileSystem?.extensions() ?? []), ...(approval?.extensions() ?? [])],
  } });
  const { session, modelFallbackMessage } = await createAgentSessionFromServices({ services, sessionManager });
  const bridge: BridgeSession = session;
  bridge.bridgeEventBus = eventBus;
  const diagnostics = formatStartupDiagnostics(services.diagnostics);
  bridge.bridgeDiagnostics = { agentDir, startupNotices: [...diagnostics, ...(modelFallbackMessage ? [modelFallbackMessage] : [])] };
  try {
    // Preserve a successfully restored selection, not an SDK fallback that ignored scope.
    if (!sessionManager.buildSessionContext().messages.length || modelFallbackMessage) {
      await applyInitialModelScope(session);
    }
    if (modelFallbackMessage && session.model) {
      bridge.bridgeDiagnostics.startupNotices = [
        ...diagnostics,
        `SDK 启动恢复记录（历史事件）：${modelFallbackMessage}`,
        `Bridge 启动选择：${session.model.provider}/${session.model.id}；模型范围未扩大。`,
      ];
    }
    return bridge;
  } catch (error) {
    session.dispose();
    await session.modelRuntime?.settleCredentialWrites?.().catch(() => {});
    throw error;
  }
}
