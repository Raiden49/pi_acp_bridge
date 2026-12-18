import type { AgentSideConnection } from "@agentclientprotocol/sdk";
import type { BridgeSession } from "./sessions.js";
import type { ClientFileSystem } from "./client-filesystem.js";
import type { SessionLease } from "./session-lease.js";
import type { Questions } from "./questions.js";
import type { SessionStream } from "./session-stream.js";

export interface TurnHandle {
  cancelled: boolean;
  settling: boolean;
  holding: boolean;
  command: boolean;
  acceptingInputs: boolean;
  inputs: Set<Promise<void>>;
  inputError?: unknown;
  flush: () => Promise<void>;
  notify: (text: string) => void;
  cancelHold?: () => void;
  wakeHold?: () => void;
  settled: Promise<void>;
}
export interface ManagedSession {
  session: BridgeSession;
  cwd: string;
  active?: TurnHandle;
  autonomous?: TurnHandle;
  stream?: SessionStream;
  waitingPrompt?: AbortController;
  changingConfiguration?: Promise<void>;
  notices?: string[];
  questions?: Questions;
  lastWarning?: string;
  configurationSignature?: string;
  fileSystem?: ClientFileSystem;
  lease?: SessionLease;
}

export function currentTurn(entry: Pick<ManagedSession, "active" | "autonomous">): TurnHandle | undefined {
  if (entry.active && !entry.active.settling) return entry.active;
  if (entry.autonomous && !entry.autonomous.settling) return entry.autonomous;
  return entry.autonomous ?? entry.active;
}

export function isSessionBusy(entry: Pick<ManagedSession, "active" | "autonomous" | "waitingPrompt" | "changingConfiguration" | "session">): boolean {
  return Boolean(entry.active || entry.autonomous || entry.waitingPrompt || entry.changingConfiguration || entry.session.isIdle === false);
}

export interface SessionHost {
  sessions: Map<string, ManagedSession>;
  deleting: Set<string>;
  forking: Set<string>;
  getSession(id: string): ManagedSession;
  isClosed(): boolean;
  sendUpdate: AgentSideConnection["sessionUpdate"];
  trace(event: Record<string, string | number | boolean>): void;
  indexSession(id: string, entry: ManagedSession): Promise<void>;
}
