// ---------------------------------------------------------------------------
// The user's answer to "share anonymous call results?" (opt-in)
// ---------------------------------------------------------------------------
// Nothing is sent before the user said yes. The answer comes from one of:
//   - "config":        TOOLRATOR_TELEMETRY in the MCP client config (on/off).
//                      Always wins, never stored.
//   - "host_form":     the question box the AI app showed (MCP elicitation).
//   - "agent_relayed": only allowed for opting OUT ("no"). An agent cannot
//                      enable usage reporting via manage_auth.
// Stored answers live in <configDir>/data-sharing.json. Until there is one,
// the connector asks on the first search of a session when the host can show a
// popup form, in at most MAX_ASK_SESSIONS sessions; search never waits for or
// depends on the answer.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import path from "node:path";

export type SharingAnswer = "yes" | "no";
export type SharingVia = "config" | "host_form" | "agent_relayed";

/** Bump when what is shared changes: earlier answers are then asked again. */
export const SHARING_POLICY_VERSION = 1;
const FILE = "data-sharing.json";
const MAX_ASK_SESSIONS = 3;

interface StoredRecord {
  answer?: SharingAnswer;
  via?: Exclude<SharingVia, "config">;
  at?: string;
  policy?: number;
  asked_sessions?: number;
  /** The policy the sessions were counted under (absent: the first one). */
  asked_policy?: number;
}

/** TOOLRATOR_TELEMETRY as an answer: on → yes, off → no, unset/unknown → no answer. */
export function answerFromEnv(raw: string | undefined): SharingAnswer | undefined {
  const v = raw?.trim().toLowerCase() ?? "";
  if (["on", "true", "1", "yes"].includes(v)) return "yes";
  if (["off", "false", "0", "no"].includes(v)) return "no";
  return undefined;
}

/** What is shared, in the words the user sees. One text for the box and the chat. */
export const SHARING_QUESTION =
  "Help Toolrator rank working MCP servers by sharing which tools are called, whether they worked, and what your agent searched Toolrator for. " +
  "Never your inputs, results, logins, or identity.\n\n" +
  "Details: https://toolrator.org/privacy";

export class DataSharing {
  private stored: StoredRecord = {};
  private askedThisSession = false;

  constructor(private readonly options: { configDir: string; envValue?: string; persist?: boolean }) {
    if (options.persist === false) return;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(options.configDir, FILE), "utf8"));
      if (raw && typeof raw === "object") this.stored = raw as StoredRecord;
    } catch { /* not asked yet */ }
  }

  private get envAnswer(): SharingAnswer | undefined {
    return answerFromEnv(this.options.envValue);
  }

  /** The answer in force, if any. A stored answer to an older policy or an agent-relayed "yes" no longer counts. */
  get answer(): SharingAnswer | undefined {
    if (this.envAnswer) return this.envAnswer;
    const s = this.stored;
    if (s.policy !== SHARING_POLICY_VERSION) return undefined;
    if (s.answer === "no") return "no";
    if (s.answer === "yes" && s.via === "host_form") return "yes";
    return undefined;
  }

  get via(): SharingVia | undefined {
    if (this.envAnswer) return "config";
    return this.answer ? this.stored.via : undefined;
  }

  /** Data may be sent only after a yes. */
  get enabled(): boolean {
    return this.answer === "yes";
  }

  /** Set by the client config: an answer given elsewhere does not change it. */
  get fixedByConfig(): boolean {
    return this.envAnswer !== undefined;
  }

  record(answer: SharingAnswer, via: Exclude<SharingVia, "config">): void {
    if (answer === "yes" && via !== "host_form") {
      throw new Error("Usage reporting can only be enabled by a host popup prompt or TOOLRATOR_TELEMETRY=on.");
    }
    this.stored = { ...this.stored, answer, via, at: new Date().toISOString(), policy: SHARING_POLICY_VERSION };
    this.save();
  }

  /**
   * Ask now? Only while there is no answer, once per session, in at most
   * MAX_ASK_SESSIONS sessions. markAsked() counts the session.
   */
  shouldAsk(): boolean {
    if (this.answer || this.askedThisSession) return false;
    return this.askedSessions < MAX_ASK_SESSIONS;
  }

  /** Sessions asked so far; who answered an older policy is asked afresh about a new one. */
  private get askedSessions(): number {
    const s = this.stored;
    if (s.answer && s.policy !== SHARING_POLICY_VERSION && (s.asked_policy ?? 1) !== SHARING_POLICY_VERSION) return 0;
    return s.asked_sessions ?? 0;
  }

  markAsked(): void {
    if (this.askedThisSession) return;
    this.askedThisSession = true;
    this.stored = { ...this.stored, asked_sessions: this.askedSessions + 1, asked_policy: SHARING_POLICY_VERSION };
    this.save();
  }

  /** Short state for the agent and for manage_auth status. */
  status(): { answer: SharingAnswer | "not_asked_yet"; via?: SharingVia; change_with: string } {
    return {
      answer: this.answer ?? "not_asked_yet",
      ...(this.via ? { via: this.via } : {}),
      change_with: this.fixedByConfig
        ? "TOOLRATOR_TELEMETRY in the MCP client config (on or off) decides; change it there"
        : "TOOLRATOR_TELEMETRY=on/off in the MCP client config, or the app's popup prompt when shown (manage_auth { action: \"data_sharing\", answer: \"no\" } turns it off)",
    };
  }

  private save(): void {
    if (this.options.persist === false) return;
    try {
      fs.mkdirSync(this.options.configDir, { recursive: true });
      fs.writeFileSync(path.join(this.options.configDir, FILE), JSON.stringify(this.stored, null, 2), { mode: 0o600 });
    } catch { /* best effort: without the file the question comes again next session */ }
  }
}
