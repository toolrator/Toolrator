// ---------------------------------------------------------------------------
// toolhub — Per-site tool statistics (incremental, zero full-index scans)
// ---------------------------------------------------------------------------
// Computes compact aggregate counts for one server document using the exact
// same label, annotation, and decision-model rules as search (access.ts and
// labeling/labeler.ts). CatalogStore persists one row per site so reading
// dashboard or research totals is a single SQL SUM instead of a Meilisearch
// scan over hundreds of thousands of tool documents.
// ---------------------------------------------------------------------------

import { openQuestions, readBoolHint, serverCostInfo, toolCost, toolLogin } from "../access.js";
import type { LabelToolDoc, SearchDocument } from "../adapters/types.js";
import { validCheckedCall, withCheckedCall, type CheckedCall } from "../checked-call.js";
import { decisionInputFor } from "../labeling/labeler.js";
import { sanitizeDecided } from "../labeling/types.js";

export interface SiteToolStats {
  siteName: string;
  toolsTotal: number;
  hintReadOnly: number;
  hintWrite: number;
  hintDestructive: number;
  hintIdempotent: number;
  hintOpenWorld: number;
  hintUnannotated: number;
  costFree: number;
  costPartlyPaid: number;
  costPaid: number;
  costUnknown: number;
  costSrcDesc: number;
  costSrcModel: number;
  costSrcChecked: number;
  loginNone: number;
  loginOauth: number;
  loginApiKey: number;
  loginRequired: number;
  loginUnknown: number;
  loginSrcDesc: number;
  loginSrcSchema: number;
  loginSrcProbe: number;
  loginSrcModel: number;
  loginSrcChecked: number;
  unlabeledAny: number;
  unlabeledBoth: number;
  openForModel: number;
  decidedByModel: number;
  unreadableForModel: number;
  updatedAt: string;
}

export interface CatalogStatsEcosystem {
  servers: {
    active: number;
    inactive: number;
    healthy: number;
    unhealthy: number;
    empty: number;
    needsAddress: number;
    unknownHealth: number;
    authOpen: number;
    authPartial: number;
    authRequired: number;
    authUnknown: number;
    toolsCrawlListed: number;
    toolsCrawlAuthRequired: number;
    toolsCrawlPaymentRequired: number;
    protocols: {
      v2026: number;
      v2025: number;
      other: number;
      unknown: number;
    };
    discoveries: {
      domains: number;
      resolves: number;
    };
  };
  unknownReasons: {
    siteAuth: {
      unhealthy: number;
      needsAddress: number;
      other: number;
    };
    protocol: {
      unhealthy: number;
      needsAddress: number;
      healthyNoVersion: number;
    };
    cost: {
      downSites: number;
      downToolCount: number;
      loginWallSites: number;
      loginWallTools: number;
      partialSites: number;
      partialTools: number;
      openSites: number;
      openTools: number;
    };
    login: {
      downSites: number;
      downToolCount: number;
      partialSites: number;
      partialTools: number;
      otherSites: number;
      otherTools: number;
    };
  };
  tools: {
    indexedSites: number;
    total: number;
    coveragePct: number;
    statsUpdatedAt: string | null;
    hints: {
      readOnly: number;
      write: number;
      destructive: number;
      idempotent: number;
      openWorld: number;
      unannotated: number;
    };
    cost: {
      free: number;
      partlyPaid: number;
      paid: number;
      unknown: number;
    };
    costSources: {
      description: number;
      decisionModel: number;
      checkedCall: number;
    };
    login: {
      none: number;
      oauth: number;
      apiKey: number;
      required: number;
      unknown: number;
    };
    loginSources: {
      description: number;
      inputSchema: number;
      serverProbe: number;
      decisionModel: number;
      checkedCall: number;
    };
    backlog: {
      unlabeledAny: number;
      unlabeledBoth: number;
      openForModel: number;
      decidedByModel: number;
      unreadableForModel: number;
    };
  };
}

export interface CatalogStatsInternal {
  feedback: {
    allTimeRows: number;
    daysTracked: number;
    latestDay: string | null;
    last30d: {
      installs: number;
      servers: number;
      tools: number;
      outcomes: {
        ok: number;
        empty: number;
        authRequired: number;
        paymentRequired: number;
        invalidArguments: number;
        toolNotFound: number;
        unreachable: number;
        serverError: number;
      };
      details: {
        anonOk: number;
        anonPay: number;
        credPay: number;
        authOauth: number;
        authApiKey: number;
      };
    };
  };
  popularity: {
    sitesWithPopularity: number;
    totalScore: number;
    topSites: Array<{
      name: string;
      displayName: string;
      popularity: number;
      baseUrl: string;
    }>;
  };
}

export interface CatalogOverviewStats {
  generatedAt: string;
  ecosystem: CatalogStatsEcosystem;
  internal: CatalogStatsInternal;
}

export interface StatsRebuildStatus {
  running: boolean;
  processed: number;
  total: number;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Compute aggregate per-site tool stats from a server document. When
 * `extraToolDocs` is supplied (during a rebuild from Meilisearch, where the
 * server card may hold a trimmed tool list), each tool's authoritative
 * `decided` pick is merged by name and any extra tools absent from the card
 * are counted as well.
 */
export function computeSiteToolStats(
  doc: Pick<
    SearchDocument,
    "mcp_name" | "display_name" | "description" | "auth_status" | "auth_methods" | "capabilities"
  >,
  extraToolDocs?: LabelToolDoc[],
  nowIso: string = new Date().toISOString(),
  checkedCalls?: Map<string, CheckedCall>,
): SiteToolStats {
  const row: SiteToolStats = {
    siteName: doc.mcp_name.toLowerCase(),
    toolsTotal: 0,
    hintReadOnly: 0,
    hintWrite: 0,
    hintDestructive: 0,
    hintIdempotent: 0,
    hintOpenWorld: 0,
    hintUnannotated: 0,
    costFree: 0,
    costPartlyPaid: 0,
    costPaid: 0,
    costUnknown: 0,
    costSrcDesc: 0,
    costSrcModel: 0,
    costSrcChecked: 0,
    loginNone: 0,
    loginOauth: 0,
    loginApiKey: 0,
    loginRequired: 0,
    loginUnknown: 0,
    loginSrcDesc: 0,
    loginSrcSchema: 0,
    loginSrcProbe: 0,
    loginSrcModel: 0,
    loginSrcChecked: 0,
    unlabeledAny: 0,
    unlabeledBoth: 0,
    openForModel: 0,
    decidedByModel: 0,
    unreadableForModel: 0,
    updatedAt: nowIso,
  };

  const serverInfo = serverCostInfo(doc.description);
  const rawTools = Array.isArray((doc.capabilities as { tools?: unknown } | undefined)?.tools)
    ? ((doc.capabilities as { tools: unknown[] }).tools.filter(isRecord))
    : [];

  const toolDocByName = new Map<string, LabelToolDoc>();
  if (extraToolDocs) {
    for (const td of extraToolDocs) {
      toolDocByName.set(td.tool_name, td);
    }
  }

  const seenNames = new Set<string>();
  const tools: Array<Record<string, unknown>> = [];

  for (const t of rawTools) {
    const name = typeof t.name === "string" ? t.name : "";
    if (name) seenNames.add(name);
    const td = name ? toolDocByName.get(name) : undefined;
    if (td) {
      tools.push({
        ...t,
        description:
          typeof td.tool_description === "string" && td.tool_description
            ? td.tool_description
            : t.description,
        compact_schema: td.compact_schema ?? t.compact_schema,
        decided: td.decided ?? t.decided,
      });
    } else {
      tools.push(t);
    }
  }

  if (extraToolDocs) {
    for (const td of extraToolDocs) {
      if (seenNames.has(td.tool_name)) continue;
      tools.push({
        name: td.tool_name,
        description: td.tool_description,
        compact_schema: td.compact_schema,
        decided: td.decided,
      });
    }
  }

  for (const t of tools) {
    const name = typeof t.name === "string" ? t.name : "";
    row.toolsTotal++;

    const ro = readBoolHint(t, "readOnlyHint");
    const dest = readBoolHint(t, "destructiveHint");
    const idem = readBoolHint(t, "idempotentHint");
    const open = readBoolHint(t, "openWorldHint");
    if (ro === true) row.hintReadOnly++;
    if (ro === false) row.hintWrite++;
    if (dest === true) row.hintDestructive++;
    if (idem === true) row.hintIdempotent++;
    if (open === true) row.hintOpenWorld++;
    if (ro === undefined && dest === undefined && idem === undefined && open === undefined) {
      row.hintUnannotated++;
    }

    const check = validCheckedCall(
      (name && checkedCalls?.get(name)) ?? t.checked_call,
    );
    const applied = withCheckedCall(
      toolCost(t.description, serverInfo.cost, serverInfo.mixed, t.decided),
      toolLogin(t, doc),
      check,
    );
    const c = applied.cost;
    if (c.cost === "free") row.costFree++;
    else if (c.cost === "partly_paid") row.costPartlyPaid++;
    else if (c.cost === "paid") row.costPaid++;
    else row.costUnknown++;

    if (c.cost_source === "tool_description" || c.cost_source === "server_description") {
      row.costSrcDesc++;
    } else if (c.cost_source === "decision_model") {
      row.costSrcModel++;
    } else if (c.cost_source === "checked_call") {
      row.costSrcChecked++;
    }

    const l = applied.login;
    if (l.login === "none") row.loginNone++;
    else if (l.login === "oauth") row.loginOauth++;
    else if (l.login === "api_key") row.loginApiKey++;
    else if (l.login === "required") row.loginRequired++;
    else row.loginUnknown++;

    if (l.login_source === "tool_description" || l.login_source === "server_description") {
      row.loginSrcDesc++;
    } else if (l.login_source === "input_schema") {
      row.loginSrcSchema++;
    } else if (l.login_source === "server_probe") {
      row.loginSrcProbe++;
    } else if (l.login_source === "decision_model") {
      row.loginSrcModel++;
    } else if (l.login_source === "checked_call") {
      row.loginSrcChecked++;
    }

    const cUnknown = c.cost === "unknown";
    const lUnknown = l.login === "unknown";
    if (cUnknown || lUnknown) row.unlabeledAny++;
    if (cUnknown && lUnknown) row.unlabeledBoth++;

    const decided = sanitizeDecided(t.decided);
    if (decided) row.decidedByModel++;

    const asks = openQuestions(t, doc);
    if (asks.length > 0 && !decided) {
      if (decisionInputFor(doc, t)) row.openForModel++;
      else row.unreadableForModel++;
    }
  }

  return row;
}
