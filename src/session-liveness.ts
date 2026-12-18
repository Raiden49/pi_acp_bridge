import type { BridgeSession } from "./sessions.js";

// Versioned host liveness contract consumed by pi-subagents to report active
// background subagents, pending completion deliveries, and idle wakes.
export const SESSION_LIVENESS_REGISTRY_KEY = "@agegr/pi-web/session-liveness/v1";
const SESSION_LIVENESS_PROTOCOL_VERSION = 1;

export interface SessionLivenessRegistration {
  name: string;
  sessionId: string;
  sessionFile?: string;
  isActive: () => boolean;
}

export interface SessionLivenessRegistry {
  version: 1;
  register(registration: SessionLivenessRegistration): () => void;
}

const PROVIDERS_KEY = Symbol.for("pi-acp-bridge/session-liveness-providers");

type GlobalWithLiveness = typeof globalThis & {
  [key: symbol]: unknown;
};

function getProviders(): Set<SessionLivenessRegistration> {
  const store = globalThis as GlobalWithLiveness;
  let providers = store[PROVIDERS_KEY] as Set<SessionLivenessRegistration> | undefined;
  if (!providers) {
    providers = new Set();
    store[PROVIDERS_KEY] = providers;
  }
  return providers;
}

export function ensureSessionLivenessRegistry(): SessionLivenessRegistry {
  const key = Symbol.for(SESSION_LIVENESS_REGISTRY_KEY);
  const store = globalThis as GlobalWithLiveness;
  const existing = store[key] as SessionLivenessRegistry | undefined;
  if (existing && existing.version === SESSION_LIVENESS_PROTOCOL_VERSION && typeof existing.register === "function") {
    return existing;
  }
  const providers = getProviders();
  const registry: SessionLivenessRegistry = {
    version: SESSION_LIVENESS_PROTOCOL_VERSION,
    register(registration) {
      if (!registration || typeof registration.sessionId !== "string" || typeof registration.isActive !== "function") {
        return () => {};
      }
      providers.add(registration);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        providers.delete(registration);
      };
    },
  };
  store[key] = registry;
  return registry;
}

export function hasLiveSessionWork(session: Pick<BridgeSession, "sessionManager" | "sessionFile">): boolean {
  const providers = (globalThis as GlobalWithLiveness)[PROVIDERS_KEY] as Set<SessionLivenessRegistration> | undefined;
  if (!providers?.size) return false;
  const nativeId = session.sessionManager?.getSessionId?.();
  const sessionFile = session.sessionFile ?? session.sessionManager?.getSessionFile?.();
  if (!nativeId && !sessionFile) return false;
  for (const provider of providers) {
    const matches = (nativeId !== undefined && provider.sessionId === nativeId)
      || (sessionFile !== undefined && provider.sessionFile === sessionFile);
    if (!matches) continue;
    try {
      if (provider.isActive()) return true;
    } catch {
      // Never let a faulty extension liveness callback crash or wedge turn settlement.
    }
  }
  return false;
}
