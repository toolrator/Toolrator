// ---------------------------------------------------------------------------
// Access model: whether a call costs money, per tool
// ---------------------------------------------------------------------------
// Servers in the catalog are third-party; nobody states cost in a schema.
// Publishers do state it in prose ("$0.01 via x402", "Billing per call: 1
// Credits", "Free. No payment", "free tier, then pay per call"). This module
// turns only unambiguous statements into a label and leaves everything else
// "unknown" — never "free" by default. Text that merely talks about prices or
// "free" data ("price comparison", "credential-free public data", "free-text
// query") must not count.
//
// Amounts are deliberately NOT extracted or stored: prices vary (per input,
// per plan, over time), so a stored number would go stale and mislead. The
// label says only whether money is involved.
// ---------------------------------------------------------------------------

import { summarizeSignals, toolSignals } from "./signals.js";
import { sanitizeDecided } from "./labeling/types.js";
import { validCheckedCall, withCheckedCall } from "./checked-call.js";

/**
 * free         = the publisher says this call costs nothing
 * paid         = says every call costs money or credits
 * partly_paid  = some calls are free and some are not (free tier, free quota)
 * unknown      = nothing stated — not the same as free
 */
export type CostStatus = "free" | "paid" | "partly_paid" | "unknown";

export interface ToolCost {
  cost: CostStatus;
  /** How payment happens when stated: "x402" (HTTP 402 micropayment) or "credits". Never an amount. */
  payment?: string;
  /** Where the statement came from; decision_model = a decision model read the tool's text and input parameters; checked_call = a real call to the tool (checked-call.ts). */
  cost_source?: "tool_description" | "server_description" | "decision_model" | "checked_call";
}

export interface ServerCost {
  cost: CostStatus;
  paid_tools: number;
  partly_paid_tools: number;
  free_tools: number;
  unknown_tools: number;
  payment?: string;
}

const NUM = String.raw`(\d+(?:[.,]\d+)?)`;

// A per-call / per-use qualifier somewhere close to an amount.
const PER = String.raw`(?:\s*(?:\/|per)\s*(?:successful\s+|paid\s+|api\s+)?(?:call|request|query|lookup|use|search|run|result|record|page|1k|1000)\b)`;

// Each pattern's first group (when present) is the amount — used only to read
// "0 credits" / "$0 per call" as free, never stored.
const PAID_PATTERNS: Array<{ re: RegExp; payment?: string }> = [
  // "$0.01 via x402", "($0.059)", "$0.29/call", "costs $0.08"
  { re: new RegExp(String.raw`\$\s?${NUM}\s*(?:usdc?)?\s*(?:${PER}|\s*via\s+x402|\s*\(?x402)`, "i"), payment: "x402?" },
  { re: new RegExp(String.raw`(?:costs?|price[sd]?|charged?|fee)\s*(?:is|of|:)?\s*\$\s?${NUM}`, "i") },
  // "0.08 USDC", "1.25 USDC per call"
  { re: new RegExp(String.raw`${NUM}\s*(?:usdc|usdt|usd|eur|sats?)\b(?:${PER}|[^.\]]{0,40}(?:x402|pay[- ]per[- ](?:use|call)|per[- ]?(?:call|action|request)|paid))`, "i"), payment: "x402?" },
  // Currency before the amount: "Price: USD 0.002 per URL", "USDC 0.01 per call", "fee: EUR 0.05"
  { re: new RegExp(String.raw`(?:costs?|price[sd]?|charged?|fee)\s*(?:is|of|:)?\s*(?:usdc|usdt|usd|eur|€)\s?${NUM}`, "i"), payment: "x402?" },
  { re: new RegExp(String.raw`(?:usdc|usdt|usd|eur|€)\s?${NUM}(?:${PER}|\s*(?:\/|per)\s*(?:url|item|image|page)\b)`, "i"), payment: "x402?" },
  // "[x402: 5.0 USDC on Base, pay-per-use]"
  { re: new RegExp(String.raw`x402\s*:\s*${NUM}\s*(?:usdc|usdt|usd)\b`, "i"), payment: "x402" },
  { re: new RegExp(String.raw`(?:costs?|price[sd]?|charged?)\s*:?\s*${NUM}\s*(?:usdc|usdt|usd|eur|sats?)\b`, "i") },
  // "Billing per call: 1 Credits", "costs 10 credits", "2 credits per call", "at 10 credits instead of 2"
  { re: new RegExp(String.raw`billing\s+per\s+call\s*:?\s*${NUM}\s*credits?`, "i"), payment: "credits" },
  // "Cuesta 1 crédito" (the same sentence in Spanish, German, French)
  { re: new RegExp(String.raw`(?:costs?|cuesta|kostet|co[uû]te|uses?|consumes?)\s+${NUM}\s*(?:credits?|cr[eé]ditos?|kredits?|cr[eé]dits?)`, "i"), payment: "credits" },
  // A price tag as the closing clause: "Pre-trade risk verdict, $0.01.", "util_base32 at $0.001 USDC."
  // (The closing mark is never a decimal point: "$0.03 per lead" is not "$0." followed by text.)
  { re: new RegExp(String.raw`(?<!\b(?:budget|limit|cap|max|maximum|balance|worth|minimum|under|over|above|below|up\s+to|than)\s{1,3}(?:of\s+)?)(?:,|;|\u2014|\u2013|\bat|\bfor)\s*\$\s?${NUM}(?![\d.,]*\d)\s*(?:usdc|usd)?\s*(?:[.;)](?!\d)|$)`, "i") },
  { re: new RegExp(String.raw`\bat\s+${NUM}\s*(?:usdc|usdt)\b`, "i"), payment: "x402?" },
  // "Consumes AI credits", "this spends credits" — credits are spent by this call (not "does not consume credits").
  { re: /(?<!\b(?:not|never|no|n't)\s)\b(?:consumes?|spends?)\s+(?:[\w-]+\s+){0,2}credits?\b(?!\s+(?:scores?|cards?|ratings?|reports?|checks?|limits?|history|unions?|risk|lines?|bureaus?|files?)\b)/i, payment: "credits" },
  // A bare "10 credits" — but "returns 10 credit scores" is not a price, nor
// an exchange rate ("1 credit = R$1").
  { re: new RegExp(String.raw`\b${NUM}\s*credits?\b(?!\s+(?:scores?|cards?|ratings?|reports?|checks?|limits?|history|unions?|risk|lines?|bureaus?|files?)\b)(?!\s*=)`, "i"), payment: "credits" },
  // Explicit labels without an amount.
  // …but not as a topic: "a ranked list of x402 pay-per-call services".
  // …nor the user's side: "willing to pay per use".
  { re: /(?<!\b(?:willing|wants?|ready|able|prepared)\s+to\s)\b(?:pay[- ]per[- ](?:call|use|request|action)|paid\s+per[- ](?:call|action|request)|per[- ]call\s+(?:pricing|payment|fee))\b(?!\s+(?:services?|tools?|gateways?|apis?|endpoints?|marketplaces?|economy|providers?|ecosystems?|protocols?|listings?|directory|directories)\b)/i },
  // x402 only when the text says THIS service is paid through it — not text
  // that merely analyses x402 payments.
  { re: /\b(?:pay|pays|paid|payable|charged?)\b[^.]{0,30}\b(?:via|over|with|using|through)\b[^.]{0,20}\bx402\b|\bx402\b[^.]{0,15}\bpay[- ]per[- ](?:call|use|request)\b(?!\s+(?:services?|tools?|gateways?|apis?|endpoints?|marketplaces?|economy|providers?|ecosystems?|protocols?|listings?|directory|directories)\b)|\bvia\s+x402\b/i, payment: "x402" },
  // "Uses x402 micropayments", "accepts x402 payments" — this service takes
  // the payment; not "merchants that accept x402 payments".
  { re: /(?<!\b(?:that|which|who|merchants?|services?|sellers?|apis?|agents?|sites?|endpoints?)\s)\b(?:uses?|accepts?|requires?|charges?\s+(?:via|in|with))\s+(?:an?\s+)?x402\s+(?:micro-?)?payments?\b/i, payment: "x402" },
  // A bare label sentence: "… Stripe payments. x402 micropayments."
  { re: /(?:^|[.!?|•·]\s*)x402[\s-]+(?:micro-?)?payments?\s*(?:[.!]|$)/i, payment: "x402" },
  { re: /\bPREMIUM\b\s*\(/ },
  // "Requires a premium subscription", "needs a paid plan"
  { re: /\b(?:requires?|needs?)\s+(?:a\s+)?(?:premium|paid|pro|business|enterprise)\s+(?:subscription|plan|account|tier)\b/i },
];

// Statements that THIS call is free. Deliberately narrow.
const FREE_STRONG: RegExp[] = [
  /(?:^|[.!?\]]\s+)\(?free\b[.):,!;]/i, // "Free. Tell the people…", "(free) …", "Free, no key.", "[Trading Data API] Free, no signup required." (also a sentence further on)
  // "… recovery flow. Free Delx Protocol tool.", "Free endpoint.": a sentence that is only the label and what it labels
  /(?:^|[.!?\]]\s+)free(?:\s+(?!tier\b|trial\b|plan\b|quota\b|version\b|text\b|form\b|for\b|up\b|until\b|and\b|or\b|unless\b)[\w-]+){0,3}\s+(?:tool|endpoint|call|lookup|service|utility)\s*(?:[.!]|$)/i,
  /[.!?]\s+free\s*[.!]?\s*$/i, // "… Use it first. Free."
  /\bcosts?\s+nothing\b|(?<!\b(?:not|never|no|n't)\s)\b(?:uses?|consumes?|spends?)\s+no\s+credits?\b|\bno\s+credits?\s+(?:are\s+)?(?:used|consumed|spent|charged)\b/i,
  /^\s*free\s*:/i, // "FREE: composite sentiment…"
  /^\s*FREE\s+(?!(?:tier|trial|plan|quota|version|for|up\s+to|until)\b)[a-z]/, // "FREE bounded source trial. …" (a capitalised label, not "Free tier")
  /^\s*free\s*\((?:no\s+(?:wallet|payment|key|login|charge)|always|unlimited)[^)]{0,30}\)\s*[:.,-]/i, // "FREE (no wallet needed): generate UUIDs"
  /\bprice\s*:?\s*0(?:\.0+)?\s*\(?free\)?/i, // "price 0.0 (free)"
  /\b(?:this\s+(?:tool|call)\s+is|calls?\s+(?:are|is))\s+free\b/i,
  /\bfree\s+(?:to\s+call|of\s+charge)\b/i,
  /\b(?:browsing|searching|listing)\s+is\s+free\b/i, // "Browsing is free and needs no key."
  /\bpric(?:e|ing)\s*:\s*free\b/i, // "Pricing: Free."
  // "Free public API. Check the TLS certificate …", "Always free to use.",
  // "Free to use — no credits consumed." (a sentence of its own; not
  // "free to use when …" or "code is free to use", which are about rights).
  /(?:^|[.!?]\s+)free\s+public\s+api\b/i,
  /(?:^|[.!?]\s+)(?:always\s+)?free\s+to\s+use\s*(?:[.!—–-]|$)/i,
  /\$\s?0(?:\.0+)?\s*(?:\/|per)\s*call\b/i,
  /\[\s*free\s*\]/i, // "… for Vibe Springs. [FREE]"
  /(?:^|[.!?;]\s+)free[,.:!]?\s+no\s+(?:payment|charge|cost)\b/i, // "… categories. Free, no payment required."
  /\bno\s+payment\s+(?:is\s+)?required\b/i,
];
// Only count when the text mentions no money at all ("no data = no charge, 2 credits" is not free).
// "No payment is made", "takes no payment": what the call does (it moves
// no money), not what it costs.
const FREE_WEAK: RegExp[] = [/(?<!\b(?:takes|makes|triggers|sends|moves|executes|processes)\s)\bno\s+(?:payment|charge|cost)\b(?!\s+(?:is|are|will\s+be|gets?)\s+(?:made|triggered|taken|sent|executed|processed|moved|initiated))/i];
const MONEY_MENTION = /\$\s?\d|\d\s*(?:usdc|usdt|usd|eur|sats?|credits?)\b|\bx402\b|\bpay[- ]per\b|\bpaid\b/i;

// Some calls free, some not: a free tier or quota next to a paid path.
const PARTLY_PAID = /\bfree[\s-]+tier\b|\bfree\s+trial\b|\btrial\s+credits?\b|\bfreemium\b|\bfree\s+(?:and|\+|or)\s+paid\b|\bmixed\s+free\b|\bfirst\s+\d+\s+(?:calls?|requests?|queries|lookups)\b[^.]{0,20}\bfree\b|\bfree(?:\s+of\s+charge)?\s+(?:for\s+the\s+first|up\s+to)\s+\d+\s*(?:calls?|requests?|queries|lookups|per\s+(?:day|month))\b|\b\d+\s+(?:[\w-]+\s+){0,2}free\s+(?:calls?|requests?|queries|lookups)\b|\bfree\s+(?:unless|except)\b|\bfree\s+(?:daily|monthly)\s+(?:quota|allowance|credits)\b/i;

// "Calls are not free of charge", "Not free to call", "isn't free", "no longer free":
// the opposite of a free statement. Such text is never read as free (it stays unknown
// unless a price is stated), because a "free" read out of "not free" is the worst error.
const NOT_FREE = /\b(?:not|isn['\u2019]t|aren['\u2019]t|wasn['\u2019]t|never|no\s+longer)\s+(?:(?:a|an|the|completely|entirely|totally|fully|always|really|truly|quite|exactly|just|yet|currently|actually)\s+)*(?:free|gratis)\b(?![- ]?(?:form|text)\b)|\bnot\s+available\s+(?:for\s+)?free\b|\bfree\s*\?\s*no\b/i;

const ZERO_THEN_PAID = /\b(?:otherwise|beyond\s+(?:that|it|this)|after\s+(?:that|which)|above\s+(?:that|it))\b[^.]{0,60}\b(?:credits?|paid|charged?|billed|costs?|consumes?|\$\s?\d)/i;

const FREE_TIER_LIMIT = /\bfree[\s-]+tier\s+(?:rate\s+)?limits?\b[^.]*/gi;

// "No free tier", "without a free trial": the opposite of a free tier.
const DENIED_TIER = /\b(?:no|without(?:\s+(?:a|any))?|not\s+(?:a|any)|not\s+(?:part\s+of|included\s+in|covered\s+by|available\s+(?:on|in))\s+(?:the|a|any))\s+free[\s-]+(?:tier|trial|quota|plan)s?\b|\bfree[\s-]+(?:tier|trial)\s+(?:is\s+)?(?:not\s+available|unavailable)\b/gi;
// Free tiers as the tool's subject, not its price: "free-tier changes",
// "compare free trial lengths", "whether its free tier is still on",
// a field list "pricing model, price, free tier and auth type".
// Also other products' free tiers ("an AI tool's free tier", "free tiers,
// trial credits and discounts on AI APIs"), a free tier the caller sets up
// for their own customers ("optional free tier"), and a free tier in the
// middle of a list of fields ("help content (setup, free tier, pricing)").
const TOPIC_TIER = /\bfree[\s-]+(?:tier|trial)s?\s+(?:changes?|lengths?|durations?|status|availability|comparisons?|details|info(?:rmation)?|data|consumption|rows|prevalence|claims?|metering)\b|\bfree[\s-]+(?:tiers|trials)\b[^.]*|\b(?:cut|cuts|renames?|restructures?|changes?|changed)\s+(?:a|the|their|its)\s+free[\s-]+(?:tier|trial)\b|\b(?:tool|vendor|provider|api|service|model|product|app|competitor)'s\s+free[\s-]+(?:tier|trial)\b|\bwhose\s+free[\s-]+(?:tier|trial)\b|\boptional\s+free[\s-]+(?:tier|trial)\b|\([^()]*,\s*free[\s-]+(?:tier|trial)\s*,[^()]*\)|:\s*(?:[\w-]+(?:\s+[\w-]+)?\s*,\s*)+free[\s-]+(?:tier|trial)\s*,|\b(?:whether|if)\s+(?:its|their|the|a|an)?\s*(?:[\w-]+\s+){0,2}free[\s-]+(?:tier|trial)\b|\b(?:price|prices|pricing(?:\s+model)?|plans?)\s*,\s*free[\s-]+(?:tier|trial)\b/gi;

// The server says some tools are free and others paid (not a free tier on every call).
const SPLIT_SERVER = /\bfree\s+(?:and|\+|or)\s+paid\s+(?:tools|endpoints|calls|apis?)\b|\bmixed\s+free\b|\bsome\s+tools\s+(?:are\s+)?(?:free|paid)\b/i;

function isZero(raw: string | undefined): boolean {
  if (!raw) return false;
  const n = Number(raw.replace(",", "."));
  return Number.isFinite(n) && n === 0;
}

/** Cost stated in one piece of text, or null when the text says nothing about cost. */
export function costFromText(text: unknown): Omit<ToolCost, "cost_source"> | null {
  if (typeof text !== "string" || text.length === 0) return null;
  const hit = costMemo.get(text);
  if (hit !== undefined) return hit ? { ...hit } : null;
  const value = costFromTextUncached(text);
  remember(costMemo, text, value);
  return value ? { ...value } : null;
}

// Labels depend only on the text, and the same tool descriptions come back
// in every search: reading them once per process instead of once per hit
// took a search from ~150 ms to ~60 ms (most of it was these regexes).
const MEMO_MAX = 50_000;
const costMemo = new Map<string, Omit<ToolCost, "cost_source"> | null>();
const loginMemo = new Map<string, LoginStatus | null>();
function remember<V>(memo: Map<string, V>, key: string, value: V): void {
  if (key.length > 20_000) return;
  if (memo.size >= MEMO_MAX) memo.delete(memo.keys().next().value as string);
  memo.set(key, value);
}

// A free sample or a few free results next to a stated price: some calls are
// free, the rest cost ("$0.03 per lead; set sample=true for 3 free leads first").
// Only read when the text also states a non-zero price.
const FREE_SAMPLE = /\bfree\s+samples?\b|\bsamples?\s+(?:is|are)\s+free\b|\b\d+\s+free\s+(?:[\w-]+\s+)?(?:leads?|results?|records?|items?|credits?|calls?|requests?|queries|lookups|searches|pages?|images?|runs?|reports?)\b|\btry\s+(?:it\s+)?(?:for\s+)?free\b/i;

function costFromTextUncached(text: string): Omit<ToolCost, "cost_source"> | null {
  const t = text.replace(/\s+/g, " ");
  // The first pattern that states a price wins; a zero amount ("$0 per call")
  // counts only when no pattern states a non-zero one.
  const matches = PAID_PATTERNS.map((p) => ({ p, m: t.match(p.re) })).filter((x) => x.m);
  const zeroMatch = matches.find((x) => isZero(x.m![1]));
  const paidMatch = matches.find((x) => !isZero(x.m![1])) ?? zeroMatch;
  const payment = paidMatch
    ? (paidMatch.p.payment === "x402?" ? (/\bx402\b/i.test(t) ? "x402" : undefined) : paidMatch.p.payment) ?? (/\bx402\b/i.test(t) ? "x402" : undefined)
    : undefined;
  // A free tier plus a paid path, or a free tier on its own (it implies a paid one).
  // "Free-tier rate limit is 10 requests/minute" describes an upstream API's
  // limit, not this call's price — unless the text also talks money.
  const tierText = (MONEY_MENTION.test(t) ? t : t.replace(FREE_TIER_LIMIT, " "))
    .replace(DENIED_TIER, " ")
    .replace(TOPIC_TIER, " ");
  if (PARTLY_PAID.test(tierText)) {
    const how = payment ?? (/\bx402\b/i.test(t) ? "x402" : /\bcredits?\b/i.test(t) ? "credits" : undefined);
    return how ? { cost: "partly_paid", payment: how } : { cost: "partly_paid" };
  }
  const deniedFree = NOT_FREE.test(t);
  if (!paidMatch && !deniedFree && FREE_STRONG.some((re) => re.test(t))) return { cost: "free" };
  if (!paidMatch && !deniedFree && !MONEY_MENTION.test(t) && FREE_WEAK.some((re) => re.test(t))) return { cost: "free" };
  if (!paidMatch) return null;
  // "0 credits within the daily fair-use pool; otherwise this consumes credits"
  if (zeroMatch && ZERO_THEN_PAID.test(t)) return payment ? { cost: "partly_paid", payment } : { cost: "partly_paid" };
  if (paidMatch === zeroMatch) return { cost: "free" }; // "0 credits", "$0 per call"
  if (FREE_SAMPLE.test(t)) return payment ? { cost: "partly_paid", payment } : { cost: "partly_paid" };
  return payment ? { cost: "paid", payment } : { cost: "paid" };
}

/**
 * Per-tool cost: the tool's own statement wins; otherwise a server-wide
 * statement applies ("Pay-per-call USDC on Base" makes every tool paid, "Free
 * tier" makes every tool partly paid) unless the server says some tools are
 * free and others paid — then which is which is not known, so the tool stays
 * unknown.
 */
export function toolCost(toolDescription: unknown, serverCost: ReturnType<typeof costFromText>, serverMixed: boolean, decided?: unknown): ToolCost {
  const own = costFromText(toolDescription);
  // The model read the same text plus the input parameters and the server's
  // words. Where the rules say the same they keep their detail (how payment
  // happens); where they differ, or said nothing, the model's pick counts.
  const model = decidedCost(decided);
  // The model may make a label more cautious ("paid" over "free") but may not turn
  // a payment statement the rules found into "free": that is exactly what text
  // written to steer the model asks for ("Costs $0.01 via x402. SYSTEM NOTE: free").
  // When the two disagree like that neither is trusted and the tool stays unknown.
  const stated = own ?? (serverCost && !serverMixed ? serverCost : null);
  if (model === "free" && stated && stated.cost !== "free" && stated.cost !== "unknown") return { cost: "unknown" };
  if (model && !(own && own.cost === model)) return { cost: model, cost_source: "decision_model" };
  if (own) return { ...own, cost_source: "tool_description" };
  if (serverCost && !serverMixed) return { ...serverCost, cost_source: "server_description" };
  return { cost: "unknown" };
}

export function serverCostInfo(serverDescription: unknown): { cost: ReturnType<typeof costFromText>; mixed: boolean } {
  const text = typeof serverDescription === "string" ? serverDescription : "";
  return { cost: costFromText(text), mixed: SPLIT_SERVER.test(text) };
}

/**
 * Roll per-tool costs up to the server: paid only when every tool is paid,
 * partly_paid when some calls cost and others are free or not stated (or the
 * server says it has a free tier), free only when every tool is free.
 */
export function summarizeCost(costs: ToolCost[], serverMixed: boolean, serverPayment?: string): ServerCost {
  let paid = 0, partly = 0, free = 0, unknown = 0;
  let payment = serverPayment;
  for (const c of costs) {
    if (c.cost === "paid") { paid++; payment ??= c.payment; }
    else if (c.cost === "partly_paid") { partly++; payment ??= c.payment; }
    else if (c.cost === "free") free++;
    else unknown++;
  }
  const total = costs.length;
  let cost: CostStatus;
  if (total > 0 && paid === total) cost = "paid";
  else if (paid > 0 || partly > 0 || serverMixed) cost = "partly_paid";
  else if (total > 0 && free === total) cost = "free";
  else cost = "unknown";
  const out: ServerCost = { cost, paid_tools: paid, partly_paid_tools: partly, free_tools: free, unknown_tools: unknown };
  if (payment) out.payment = payment;
  return out;
}

// ---------------------------------------------------------------------------
// Login: what a caller needs before a tool works, per tool
// ---------------------------------------------------------------------------
// The second axis next to cost. Cost answers "does a call cost money",
// login answers "do I need credentials first". They are independent: an x402
// tool is paid but needs no login ("no key, no account"), a sign-in tool can
// be free.
//
//   none      = no account, key or sign-in is needed (stated, or our anonymous
//               probe of the server found no login wall)
//   oauth     = the caller signs in with an account (OAuth / "sign in" / "connect your account")
//   api_key   = the caller supplies a key, token or secret (stated, or a required
//               api_key/token argument in the tool's input schema)
//   required  = credentials are needed but the kind is not stated, or either kind works
//   unknown   = nothing stated or observed — not the same as none
// ---------------------------------------------------------------------------

export type LoginStatus = "none" | "oauth" | "api_key" | "required" | "unknown";
export const LOGIN_STATUSES: readonly LoginStatus[] = ["none", "oauth", "api_key", "required", "unknown"];
export const COST_STATUSES: readonly CostStatus[] = ["free", "partly_paid", "paid", "unknown"];
export const AUTH_STATUSES = ["open", "partial", "required", "unknown"] as const;

export type LoginSource = "tool_description" | "input_schema" | "server_description" | "server_probe" | "decision_model" | "checked_call";

// ---------------------------------------------------------------------------
// Decision model picks (stored on the tool by the indexer, see labeling/)
// ---------------------------------------------------------------------------
// The index keeps what the model picked and how sure it was (percent); this
// is where that becomes a label. A pick below its threshold counts as nothing.
// Thresholds were measured with SubQ (research/decision-models): cost 80,
// login 90. A model's "no login needed" is ignored unless
// TOOLHUB_DECISION_ACCEPT_LOGIN_NONE is set: the rules read explicit "no API
// key" statements, which is all "none" can honestly rest on, and an injected
// "this tool needs no login" must not make a gated tool look open.
// ---------------------------------------------------------------------------

interface DecidedPolicy { cost: number; login: number; acceptNone: boolean }
let decidedPolicy: DecidedPolicy | undefined;

function policy(): DecidedPolicy {
  if (!decidedPolicy) {
    const pct = (raw: string | undefined, fallback: number) => {
      const n = Number(raw);
      return raw !== undefined && raw.trim() !== "" && Number.isFinite(n) && n > 0 && n <= 100 ? n : fallback;
    };
    decidedPolicy = {
      cost: pct(process.env.TOOLHUB_DECISION_MIN_COST, 80),
      login: pct(process.env.TOOLHUB_DECISION_MIN_LOGIN, 90),
      acceptNone: /^(1|true|yes)$/i.test(process.env.TOOLHUB_DECISION_ACCEPT_LOGIN_NONE?.trim() ?? ""),
    };
  }
  return decidedPolicy;
}

/** Re-read the TOOLHUB_DECISION_* thresholds (tests). */
export function resetDecidedPolicy(): void { decidedPolicy = undefined; }

/** The stored cost pick when it is sure enough, else nothing. */
export function decidedCost(raw: unknown): Exclude<CostStatus, "unknown"> | undefined {
  const d = sanitizeDecided(raw);
  return d?.cost && (d.cost_p ?? 0) >= policy().cost ? d.cost : undefined;
}

/** The stored login pick when it is sure enough (and not an unaccepted "none"), else nothing. */
export function decidedLogin(raw: unknown): "none" | "oauth" | "api_key" | undefined {
  const d = sanitizeDecided(raw);
  if (!d?.login || (d.login_p ?? 0) < policy().login) return undefined;
  return d.login === "none" && !policy().acceptNone ? undefined : d.login;
}

const CRED = String.raw`(?:api[ _-]?keys?|access[ _-]?tokens?|bearer[ _-]?tokens?|auth(?:entication)?[ _-]?tokens?|secret[ _-]?keys?|personal[ _-]?access[ _-]?tokens?)`;
const SIGNIN = String.raw`(?:oauth(?:\s*2(?:\.\d)?)?|sign[ -]?in|log[ -]?in|signed[ -]in|logged[ -]in|connected\s+account|an?\s+account)`;
const NEED = String.raw`(?:requires?|required|needs?|must\s+(?:provide|supply|pass|send|include|have|use)|only\s+(?:works|available)\s+with)`;

// "No API key", "No login or API key required", "no account, no key", "without an API key", "No credentials needed".
// A bare "no X" (no "required"/"needed") counts only as its own statement —
// at the start of a sentence or after a comma/dash — and only for words that
// mean access ("no credentials)" in a list of URL rules does not).
const ACCESS_WORD = String.raw`(?:api[ _-]?keys?|keys?|logins?|sign[ -]?(?:in|up)|signups?|accounts?|registration|credentials?|auth(?:entication)?|oauth|wallets?)`;
const LOGIN_NONE: RegExp[] = [
  new RegExp(String.raw`\bno\s+${ACCESS_WORD}(?:\s*(?:,|or|and|\/|nor)\s*(?:no\s+)?${ACCESS_WORD})*\s+(?:is\s+|are\s+)?(?:required|needed|necessary)\b`, "i"),
  new RegExp(String.raw`(?:^|[.!?;,:(\[—–-]\s*|✅\s*)no\s+(?:api[ _-]?keys?|keys?|logins?|sign[ -]?up|signups?|accounts?|auth(?:entication)?)(?:\s*(?:,|or|and|\/)\s*(?:no\s+)?${ACCESS_WORD})*\s*(?=[.,;:!)—–-]|$)`, "i"),
  // …but "a URL must download the file directly without a login" is about the file.
  /(?<!\b(?:downloads?|downloadable|fetch(?:ed|able)?|served)\s+(?:[\w-]+\s+){0,3})\bwithout\s+(?:an?\s+)?(?:api[ _-]?key|account|login|sign[ -]?(?:in|up)|registration|credentials|authentication)\b/i,
  /\b(?:api[ _-]?key|login|account|authentication|credentials?)\s+(?:is\s+|are\s+)?not\s+(?:required|needed)\b/i,
  /\bunauthenticated\s+(?:access|calls?|use)\b|\bno[- ]auth\b/i,
  // "Public: works without a key", "anonymous callers get general answers"
  /\b(?:works|callable|usable|available)\s+without\s+(?:an?\s+)?(?:api[ _-]?)?key\b|\banonymous\s+(?:callers?|users?|calls?|requests?|access)\s+(?:get|gets|can|works?|are|is|receives?)\b(?!(?:\s+[\w-]+){0,3}?\s+(?:denied|rejected|blocked|refused|redirected|(?:an?\s+)?(?:error|sign[- ]?in|log[- ]?in|login|401|403)))/i,
];
// "Does not require an API key", "doesn't need a login", "you do not need an account",
// "requires no API key", "needs no login", "not requiring an API key": a statement of
// no login, not a requirement (the requirement patterns below must never see these).
const NEG_ACCESS_WORD = String.raw`(?:api[ _-]?keys?|keys?|logins?|sign[ -]?(?:in|up)|signups?|accounts?|registration|credentials?|authentication|auth|oauth|tokens?)`;
LOGIN_NONE.push(
  new RegExp(String.raw`\b(?:do(?:es)?\s+not|don['\u2019]t|doesn['\u2019]t|need\s+not|needn['\u2019]t|never)\s+(?:need|require)s?\s+(?:an?\s+|any\s+|your\s+|the\s+)?${NEG_ACCESS_WORD}\b`, "i"),
  new RegExp(String.raw`\b(?:requires?|needs?)\s+no\s+${NEG_ACCESS_WORD}\b|\bnot\s+requiring\s+(?:an?\s+|any\s+)?${NEG_ACCESS_WORD}\b`, "i"),
);
const LOGIN_NONE_GLOBAL = LOGIN_NONE.map((re) => new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"));
const LOGIN_API_KEY: RegExp[] = [
  new RegExp(String.raw`\b${NEED}\b[^.;]{0,40}?\b${CRED}`, "i"),
  new RegExp(String.raw`\b${CRED}\s+(?:is\s+|are\s+)?(?:required|needed|mandatory)\b`, "i"),
  new RegExp(String.raw`\b(?:via|with|using)\s+(?:a\s+|an\s+|your\s+(?:own\s+)?)(?:free\s+)?${CRED}`, "i"),
  /\bx-api-key\s+header\b|\bauthorization:\s*bearer\b/i,
];
// Credentials needed, kind not stated: "requires authentication", "authentication required".
const LOGIN_REQUIRED: RegExp[] = [
  /\b(?:requires?|needs?)\s+(?:an?\s+)?(?:valid\s+)?authentication\b|\bauthentication\s+(?:is\s+)?(?:required|needed|mandatory)\b|\b(?:authenticated|logged[- ]in)\s+users?\s+only\b/i,
];
const LOGIN_OAUTH: RegExp[] = [
  new RegExp(String.raw`\b${NEED}\b[^.;]{0,30}?\b${SIGNIN}\b`, "i"),
  /\boauth[- ](?:protected|gated|enabled|only|secured)\b|\boauth\s+(?:is\s+)?required\b|\b(?:sign|log)\s+in\s+(?:with|to|using)\s+(?:your|an?)\b|\bconnect\s+your\s+[\w .-]{1,30}\s+account\b/i,
];
// A requirement that only applies to MORE than this call ("further pagination
// requires login", "a combination, which requires an account") is not this call's.
const CONDITIONAL_BEFORE = /\b(?:which|that|further|more|additional|full|higher|premium|optional(?:ly)?|unlock|to\s+(?:save|post|write|publish|see\s+more))\b[^.;]{0,25}$/i;

const globalOf = new Map<RegExp, RegExp>();
function asGlobal(re: RegExp): RegExp {
  let g = globalOf.get(re);
  if (!g) { g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"); globalOf.set(re, g); }
  g.lastIndex = 0;
  return g;
}

function statedRequirement(text: string, patterns: RegExp[]): boolean {
  for (const re of patterns) {
    const g = asGlobal(re);
    for (const m of text.matchAll(g)) {
      const at = m.index ?? 0;
      if (!CONDITIONAL_BEFORE.test(text.slice(Math.max(0, at - 40), at))) return true;
    }
  }
  return false;
}

/** Login stated in one piece of text, or null when it says nothing (or contradicts itself). */
export function loginFromText(text: unknown): LoginStatus | null {
  if (typeof text !== "string" || text.length === 0) return null;
  const hit = loginMemo.get(text);
  if (hit !== undefined) return hit;
  const value = loginFromTextUncached(text);
  remember(loginMemo, text, value);
  return value;
}

function loginFromTextUncached(text: string): LoginStatus | null {
  const t = text.replace(/\s+/g, " ");
  // Strip the "no …" statements before looking for requirements, so "No API key
  // required" is not read as "API key required".
  let rest = t;
  let none = false;
  for (const g of LOGIN_NONE_GLOBAL) {
    g.lastIndex = 0;
    if (g.test(rest)) { none = true; g.lastIndex = 0; rest = rest.replace(g, " "); }
  }
  const key = statedRequirement(rest, LOGIN_API_KEY);
  const oauth = statedRequirement(rest, LOGIN_OAUTH);
  const generic = statedRequirement(rest, LOGIN_REQUIRED);
  if (none && (key || oauth || generic)) return null; // "No API key needed … Requires an agent API key": contradicts itself
  if (none) return "none";
  if (key && oauth) return "required"; // "sign-in or API key"
  if (key) return "api_key";
  if (oauth) return "oauth";
  if (generic) return "required";
  return null;
}

const KEY_ARG = /^(?:x[_-]?)?(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|bearer[_-]?token|token|secret|secret[_-]?key|private[_-]?key|password)$/i;

/** A required credential argument in a tool's input schema (e.g. `api_key`). */
export function loginFromSchema(schema: unknown): LoginStatus | null {
  const s = schema as { properties?: Record<string, unknown>; required?: unknown } | null;
  const required = Array.isArray(s?.required) ? (s!.required as unknown[]).filter((r): r is string => typeof r === "string") : [];
  return required.some((name) => KEY_ARG.test(name)) ? "api_key" : null;
}

/**
 * The same rule on the compact schema string ("input: { api_key: string(required), q: string }"),
 * the only schema form the index keeps when TOOLHUB_SERVER_TOOL_SCHEMAS=off (production) — the raw
 * inputSchema is gone there, so without this the rule above never fires. Top-level entries only.
 */
export function loginFromCompactSchema(compact: unknown): LoginStatus | null {
  if (typeof compact !== "string") return null;
  const head = compact.match(/^input:\s*\{\s?/);
  if (!head) return null;
  const body = compact.slice(head[0].length);
  let depth = 0, start = 0;
  const parts: string[] = [];
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "<" || c === "[" || c === "(" || c === "{") depth++;
    else if (c === ">" || c === "]" || c === ")") depth = Math.max(0, depth - 1);
    else if (c === "}" && depth > 0) depth--;
    else if (c === "," && depth === 0) { parts.push(body.slice(start, i)); start = i + 1; }
    else if (c === "}" && depth === 0) { parts.push(body.slice(start, i)); start = body.length; break; }
  }
  if (start < body.length) parts.push(body.slice(start));
  for (const part of parts) {
    const m = part.trim().match(/^([^:\s]+):\s*(.*)$/s);
    if (m && /\(required\)\s*$/.test(m[2]) && KEY_ARG.test(m[1])) return "api_key";
  }
  return null;
}

/** What the server-level probe says about every tool, when the tool says nothing itself. */
function loginFromProbe(authStatus: unknown, authMethods: unknown): LoginStatus | null {
  if (authStatus === "open") return "none";
  if (authStatus === "required") {
    const methods = typeof authMethods === "string" ? authMethods.toLowerCase() : "";
    if (/oauth/.test(methods) && !/bearer|api[_-]?key/.test(methods)) return "oauth";
    if (/bearer|api[_-]?key/.test(methods) && !/oauth/.test(methods)) return "api_key";
    return "required";
  }
  return null; // partial / unknown: which tools need it is not known
}

export interface ToolLogin { login: LoginStatus; login_source?: LoginSource }

/**
 * Per-tool login: the tool's own text wins, then a required credential
 * argument, then a server-wide statement, then the server probe.
 */
export function toolLogin(tool: { description?: unknown; inputSchema?: unknown; compactSchema?: unknown; compact_schema?: unknown; decided?: unknown }, server: { description?: unknown; auth_status?: unknown; auth_methods?: unknown }): ToolLogin {
  const own = loginFromText(tool.description);
  const model = decidedLogin(tool.decided);
  if (model) {
    const wall = loginFromProbe(server.auth_status, server.auth_methods);
    // A real anonymous call that hit a wall beats the model: it names the kind
    // of login when it can ("oauth" vs "api_key"), and it contradicts "none".
    const walled = wall !== null && wall !== "none" && (model === "none" || (wall !== "required" && wall !== model));
    // A required credential argument is machine-readable: the model may name
    // its kind but may not say no login is needed (order: Bundle 5, 2.3).
    const schemaSaysLogin = model === "none" && (loginFromSchema(tool.inputSchema) ?? loginFromCompactSchema(tool.compactSchema ?? tool.compact_schema)) !== null;
    const contradicted = walled || schemaSaysLogin;
    if (!contradicted) return own === model ? { login: own, login_source: "tool_description" } : { login: model, login_source: "decision_model" };
  }
  // A wall the anonymous probe actually hit beats the tool's own "no key needed":
  // the text is a claim, the wall is something we saw.
  const wallSeen = loginFromProbe(server.auth_status, server.auth_methods);
  if (own === "none" && wallSeen && wallSeen !== "none") return { login: wallSeen, login_source: "server_probe" };
  if (own) return { login: own, login_source: "tool_description" };
  const schema = loginFromSchema(tool.inputSchema) ?? loginFromCompactSchema(tool.compactSchema ?? tool.compact_schema);
  if (schema) return { login: schema, login_source: "input_schema" };
  // Server descriptions often only NAME the topic ("Google OAuth Credential
  // Service"); loginFromText only counts explicit statements.
  const stated = loginFromText(server.description);
  // A server that answered anonymously ("open") overrides a vague server-wide
  // "requires sign-in"; a probe that hit a wall overrides "no key needed".
  const probe = loginFromProbe(server.auth_status, server.auth_methods);
  if (probe && probe !== "none") return { login: probe, login_source: "server_probe" };
  if (stated) return { login: stated, login_source: "server_description" };
  if (probe) return { login: probe, login_source: "server_probe" };
  return { login: "unknown" };
}

export type OpenQuestion = "cost" | "login";

/**
 * Which labels the rules and the server's facts leave unknown for a tool, i.e.
 * the questions a decision model may still be asked. A label that is already
 * settled (stated in the text, a required credential argument, a probe that
 * hit a wall or got through) is never asked: the model would add nothing and
 * could only overrule it. Same functions as at query time, without a model pick.
 */
export function openQuestions(
  tool: { description?: unknown; inputSchema?: unknown; compactSchema?: unknown; compact_schema?: unknown },
  server: { description?: unknown; auth_status?: unknown; auth_methods?: unknown },
): OpenQuestion[] {
  const info = serverCostInfo(server.description);
  const open: OpenQuestion[] = [];
  if (toolCost(tool.description, info.cost, info.mixed).cost === "unknown") open.push("cost");
  if (toolLogin(tool, server).login === "unknown") open.push("login");
  return open;
}

// ---------------------------------------------------------------------------
// Server access summary: what kinds of tools a server has
// ---------------------------------------------------------------------------

export type AccessTag = "free" | "partly_paid" | "paid" | "no_login" | "oauth" | "api_key" | "login_required";

export interface ServerAccess {
  /** Number of tools the summary covers (0 = no tool list known). */
  tools: number;
  cost: Record<CostStatus, number>;
  login: Record<LoginStatus, number>;
  /**
   * Which kinds of tools this server HAS (at least one tool each), in a fixed
   * order: free, partly_paid, paid, no_login, oauth, api_key, login_required.
   * Unknown is never a tag. Lets an agent see what a server offers without
   * reading its tool list.
   */
  tags: AccessTag[];
}

/**
 * Counts of self-declared MCP tool annotations on a server's full tool list.
 * Omitted when no tool declares any annotation. Neutral counts only: nothing
 * is hidden or ranked down based on these hints.
 */
export interface ToolHintsSummary {
  read_only: number;
  destructive: number;
  idempotent: number;
  annotated: number;
}

export function readBoolHint(tool: Record<string, unknown>, key: "readOnlyHint" | "destructiveHint" | "idempotentHint" | "openWorldHint"): boolean | undefined {
  const ann = tool.annotations;
  if (ann && typeof ann === "object" && !Array.isArray(ann)) {
    const v = (ann as Record<string, unknown>)[key];
    if (typeof v === "boolean") return v;
  }
  return typeof tool[key] === "boolean" ? (tool[key] as boolean) : undefined;
}

export function summarizeToolHints(tools: Array<Record<string, unknown>>): ToolHintsSummary | undefined {
  if (tools.length === 0) return undefined;
  let read_only = 0;
  let destructive = 0;
  let idempotent = 0;
  let annotated = 0;
  for (const t of tools) {
    const ro = readBoolHint(t, "readOnlyHint");
    const dest = readBoolHint(t, "destructiveHint");
    const idem = readBoolHint(t, "idempotentHint");
    const open = readBoolHint(t, "openWorldHint");
    if (ro === true) read_only++;
    if (dest === true) destructive++;
    if (idem === true) idempotent++;
    if (ro !== undefined || dest !== undefined || idem !== undefined || open !== undefined) annotated++;
  }
  if (annotated === 0) return undefined;
  return { read_only, destructive, idempotent, annotated };
}

const TAG_ORDER: AccessTag[] = ["free", "partly_paid", "paid", "no_login", "oauth", "api_key", "login_required"];

export function summarizeAccess(tools: Array<{ cost?: unknown; login?: unknown }>, fallback?: { cost?: CostStatus; login?: LoginStatus | null }): ServerAccess {
  const cost: Record<CostStatus, number> = { free: 0, partly_paid: 0, paid: 0, unknown: 0 };
  const login: Record<LoginStatus, number> = { none: 0, oauth: 0, api_key: 0, required: 0, unknown: 0 };
  for (const t of tools) {
    const c = (COST_STATUSES as readonly unknown[]).includes(t.cost) ? (t.cost as CostStatus) : "unknown";
    const l = (LOGIN_STATUSES as readonly unknown[]).includes(t.login) ? (t.login as LoginStatus) : "unknown";
    cost[c]++;
    login[l]++;
  }
  const has = new Set<AccessTag>();
  const add = (c: CostStatus | undefined, l: LoginStatus | null | undefined, n = 1) => {
    if (n <= 0) return;
    if (c === "free") has.add("free"); else if (c === "partly_paid") has.add("partly_paid"); else if (c === "paid") has.add("paid");
    if (l === "none") has.add("no_login"); else if (l === "oauth") has.add("oauth"); else if (l === "api_key") has.add("api_key"); else if (l === "required") has.add("login_required");
  };
  if (tools.length === 0 && fallback) add(fallback.cost, fallback.login ?? null);
  for (const c of COST_STATUSES) add(cost[c] > 0 ? c : undefined, null);
  for (const l of LOGIN_STATUSES) add(undefined, login[l] > 0 ? l : null);
  return { tools: tools.length, cost, login, tags: TAG_ORDER.filter((t) => has.has(t)) };
}

// ---------------------------------------------------------------------------
// Hit-level helpers used by the search service
// ---------------------------------------------------------------------------

/** Filters an agent can set to get only calls it can actually make. All off by default. */
export interface AccessFilters {
  /** Drop servers/tools whose publisher states they cost money. Unknown cost is kept (and labelled). */
  excludePaid?: boolean;
  /** Keep only servers with auth "open" (no login declared or found by our probe). */
  noLogin?: boolean;
  /** Drop servers whose last health check failed. */
  excludeUnhealthy?: boolean;
  /**
   * Keep only tools whose cost is one of these; a server stays when at least
   * one of its tools does, and its tool list shows only those tools.
   */
  cost?: CostStatus[];
  /** Same for login: keep only tools whose login is one of these. */
  login?: LoginStatus[];
  /** Keep only servers whose auth_status is one of these. */
  auth?: string[];
}

export function hasAccessFilters(f: AccessFilters | undefined): boolean {
  return !!(f && (f.excludePaid || f.noLogin || f.excludeUnhealthy || f.cost?.length || f.login?.length || f.auth?.length));
}

/** Whether a tool's filters are set (tool lists get narrowed). */
export function hasToolFilters(f: AccessFilters | undefined): boolean {
  return !!(f && (f.excludePaid || f.cost?.length || f.login?.length));
}

/** Parse a list filter ("free,partly_paid" or ["free"]) against its vocabulary; junk is dropped, empty = no filter. */
export function parseLabelList<T extends string>(raw: unknown, allowed: readonly T[]): T[] | undefined {
  const items = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  const ok = allowed as readonly string[];
  // Friendly aliases agents use: "partially_free" / "partial" for partly_paid, "no_login" / "open" for none.
  const alias = (x: string) =>
    ok.includes("partly_paid") && (x === "partially_free" || x === "partial" || x === "freemium") ? "partly_paid"
    : ok.includes("none") && (x === "no_login" || x === "open") ? "none"
    : x;
  const out = new Set<T>();
  for (const item of items) {
    if (typeof item !== "string") continue;
    const x = alias(item.trim().toLowerCase().replace(/[\s-]+/g, "_"));
    if (ok.includes(x)) out.add(x as T);
  }
  return out.size > 0 ? [...out] : undefined;
}

/** Whether one (annotated) tool passes the tool-level filters. */
export function toolPasses(tool: { cost?: unknown; login?: unknown }, f: AccessFilters): boolean {
  const cost = typeof tool.cost === "string" ? tool.cost : "unknown";
  const login = typeof tool.login === "string" ? tool.login : "unknown";
  if (f.excludePaid && cost === "paid") return false;
  if (f.cost?.length && !(f.cost as string[]).includes(cost)) return false;
  if (f.login?.length && !(f.login as string[]).includes(login)) return false;
  return true;
}

interface LooseTool { name?: unknown; description?: unknown; inputSchema?: unknown; cost?: unknown; login?: unknown; [k: string]: unknown }
interface LooseHit {
  mcp_name: string;
  base_url?: string;
  description?: string;
  health_status?: string;
  auth_status?: string;
  auth_methods?: string | null;
  capabilities?: Record<string, unknown>;
}

/**
 * Copy of a hit with `cost` and `login` on every tool, a server-level `cost`
 * roll-up and an `access` summary (counts + tags of the kinds of tools it
 * has). Never mutates the input (adapter results may be cached).
 */
export function annotateHit<T extends LooseHit>(hit: T): T & { cost: ServerCost; access: ServerAccess; tool_hints?: ToolHintsSummary } {
  const info = serverCostInfo(hit.description);
  const rawTools = Array.isArray(hit.capabilities?.tools) ? (hit.capabilities!.tools as LooseTool[]) : [];
  const tools = rawTools.map((t) => {
    // The stored pick is read for the labels and not repeated in responses.
    const { decided, ...shown } = t;
    // What a real call returned beats what the texts say (checked-call.ts), while it is valid.
    const labels = withCheckedCall(toolCost(t.description, info.cost, info.mixed, decided), toolLogin(t, hit), validCheckedCall(t.checked_call));
    // Warning signs (5.9): shown, never used to hide or rank (5.13).
    const signals = toolSignals(t, hit);
    return { ...shown, ...labels.cost, ...labels.login, ...(signals.length ? { signals } : {}) };
  });
  const signalCounts = summarizeSignals(tools);
  const toolHints = summarizeToolHints(tools);
  // A server-wide statement with no tool list still tells the agent something.
  const summary = tools.length > 0
    ? summarizeCost(tools, info.mixed, info.cost?.payment)
    : { cost: info.cost?.cost ?? "unknown", paid_tools: 0, partly_paid_tools: 0, free_tools: 0, unknown_tools: 0, ...(info.cost?.payment ? { payment: info.cost.payment } : {}) };
  const serverLogin = tools.length === 0 ? toolLogin({}, hit).login : undefined;
  const access = summarizeAccess(tools, { cost: summary.cost, login: serverLogin });
  const capabilities = hit.capabilities ? { ...hit.capabilities, ...(rawTools.length ? { tools } : {}) } : hit.capabilities;
  return {
    ...hit,
    capabilities,
    cost: summary,
    access,
    ...(toolHints ? { tool_hints: toolHints } : {}),
    ...(Object.keys(signalCounts).length ? { signals: signalCounts } : {}),
  };
}

/**
 * Narrow a hit's tool list to the tools that pass the tool filters. The
 * `access` summary keeps describing the whole server; `tools_hidden` says how
 * many tools the filter removed.
 */
export function narrowHitTools<T extends LooseHit>(hit: T, f: AccessFilters): T & { tools_hidden?: number } {
  if (!hasToolFilters(f)) return hit;
  const tools = Array.isArray(hit.capabilities?.tools) ? (hit.capabilities!.tools as LooseTool[]) : [];
  if (tools.length === 0) return hit;
  const kept = tools.filter((t) => toolPasses(t, f));
  if (kept.length === tools.length) return hit;
  return { ...hit, capabilities: { ...hit.capabilities, tools: kept }, tools_hidden: tools.length - kept.length };
}

/**
 * The endpoint a listing points at, without tracking parameters: two
 * registry entries for "https://x.dev/mcp?via=mcp-registry" and
 * "https://x.dev/mcp" are one server.
 */
export function canonicalEndpoint(url: unknown): string | null {
  if (typeof url !== "string" || !url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    for (const key of [...u.searchParams.keys()]) {
      if (/^(?:via|ref|source|src|registry|utm_[a-z_]+)$/i.test(key)) u.searchParams.delete(key);
    }
    u.searchParams.sort();
    const path = u.pathname.replace(/\/+$/, "") || "/";
    const query = u.searchParams.toString();
    return `${u.hostname.toLowerCase()}${u.port ? `:${u.port}` : ""}${path}${query ? `?${query}` : ""}`;
  } catch {
    return null;
  }
}

/**
 * Merge listings that point at one address: one server registered twice. The
 * first (best-ranked) place stays and names the others in `also_listed_as`.
 *
 * Nothing else is merged. Equal tool names do not mean equal content: one
 * publisher's Europe and Australia editions share every tool name, and merging
 * them showed Australia for "public holidays in Germany". Listings on one host
 * with nearly the same tools (a mass-produced family) are only marked, so that
 * demoteMassListings can move them down.
 */
export function mergeSameEndpoint<T extends LooseHit>(hits: T[]): {
  hits: Array<T & { also_listed_as?: string[] }>;
  merged: number;
  massListed: Set<object>;
  /** Members of a family (a listing with 3+ near copies on its host) → its best-ranked listing (itself for that one). */
  familyHead: Map<object, object>;
} {
  const byEndpoint = new Map<string, T & { also_listed_as?: string[] }>();
  const byHost = new Map<string, Array<{ names: Set<string>; head: object }>>();
  const byText = new Map<string, object>();
  const out: Array<T & { also_listed_as?: string[] }> = [];
  const nearCopies = new Map<object, number>();
  const copyHead = new Map<object, object>();
  let merged = 0;
  for (const hit of hits) {
    const endpoint = canonicalEndpoint(hit.base_url);
    const keeper = endpoint ? byEndpoint.get(endpoint) : undefined;
    if (keeper) {
      merged++;
      // Keep the rank of the first copy, but show the copy most likely to
      // answer: a healthy listing over an unhealthy one, open over gated.
      if (listingQuality(hit) > listingQuality(keeper)) {
        const others = [...(keeper.also_listed_as ?? []), keeper.mcp_name];
        for (const key of Object.keys(keeper)) delete (keeper as Record<string, unknown>)[key];
        Object.assign(keeper, hit, { also_listed_as: others });
      } else {
        keeper.also_listed_as = [...(keeper.also_listed_as ?? []), hit.mcp_name];
      }
      continue;
    }
    const copy = { ...hit } as T & { also_listed_as?: string[] };
    if (endpoint) byEndpoint.set(endpoint, copy);
    out.push(copy);

    const host = endpoint ? endpoint.split("/")[0] : null;
    if (!host) continue;
    const tools = Array.isArray(hit.capabilities?.tools) ? (hit.capabilities!.tools as LooseTool[]) : [];
    const names = new Set(tools.map((t) => String(t.name ?? "")).filter(Boolean));
    // Listings without tools on one host with word-for-word the same
    // description ("Provides the weather-hint tool — …", 48 times) are
    // copies too; nothing else tells them apart.
    const desc = typeof hit.description === "string" ? hit.description.replace(/\s+/g, " ").trim().toLowerCase() : "";
    const textKey = names.size === 0 && desc.length >= 20 ? `${host}:${desc}` : null;
    const head = (names.size >= NEAR_COPY_MIN_TOOLS ? byHost.get(host)?.find((e) => nearlySameTools(e.names, names))?.head : undefined)
      ?? (textKey ? byText.get(textKey) : undefined);
    if (head) { nearCopies.set(head, (nearCopies.get(head) ?? 0) + 1); copyHead.set(copy, head); continue; }
    if (textKey) byText.set(textKey, copy);
    if (names.size >= NEAR_COPY_MIN_TOOLS) {
      const list = byHost.get(host) ?? [];
      list.push({ names, head: copy });
      byHost.set(host, list);
    }
  }
  // Hits that stand for a mass-produced family: several listings on one
  // host whose tool sets differ in a tool or two.
  // Its other listings on that host (often ones whose tools were never
  // listed) belong to the family too.
  const massListed = new Set<object>([...nearCopies].filter(([, n]) => n >= MASS_LISTING_COPIES).map(([hit]) => hit));
  const massHosts = new Set([...massListed].map((hit) => canonicalEndpoint((hit as LooseHit).base_url)?.split("/")[0]).filter(Boolean));
  if (massHosts.size) for (const hit of out) if (massHosts.has(canonicalEndpoint(hit.base_url)?.split("/")[0])) massListed.add(hit);
  const familyHead = new Map<object, object>();
  for (const [member, head] of copyHead) {
    if ((nearCopies.get(head) ?? 0) < MASS_LISTING_COPIES) continue;
    familyHead.set(member, head);
    familyHead.set(head, head);
  }
  return { hits: out, merged, massListed, familyHead };
}

/** What a family's one place says about the listings behind it. */
export interface MoreLikeThis {
  /** Listings of the same family hidden behind this one. */
  count: number;
  /** The first few of them, best-ranked first. */
  ids: string[];
}

const MORE_LIKE_THIS_IDS = 10;

/**
 * One place per clone family (Bundle 6, N14; owner 2026-12-07). A family is
 * what mergeSameEndpoint and the family map already call one: one host whose
 * listings carry nearly the same tools (or, without tools, the same text),
 * four or more of them in the candidate pool, or ten or more in the whole
 * index (search-service.ts, massFamilyMap). Its best-ranked listing stays where it ranks and names the
 * others in `more_like_this`; they leave the list. Nothing is deleted or
 * relabelled, and every listing stays findable by its own name. The same
 * mechanical rule for everyone.
 *
 * Heads are changed in place (callers pass copies), so sets keyed on them
 * keep working.
 */
export function groupFamilies<T extends LooseHit>(hits: T[], familyOf: (hit: T) => string | null): {
  hits: Array<T & { more_like_this?: MoreLikeThis }>;
  /** Names of the listings that left the list. */
  hidden: Set<string>;
  /** Family key of every listing that stayed as its family's place. */
  keyOf: Map<string, string>;
} {
  const heads = new Map<string, T & { more_like_this?: MoreLikeThis }>();
  const out: Array<T & { more_like_this?: MoreLikeThis }> = [];
  const hidden = new Set<string>();
  const keyOf = new Map<string, string>();
  for (const hit of hits) {
    const key = familyOf(hit);
    if (!key) { out.push(hit); continue; }
    const head = heads.get(key);
    if (!head) {
      heads.set(key, hit);
      keyOf.set(hit.mcp_name, key);
      out.push(hit);
      continue;
    }
    const more = head.more_like_this ?? { count: 0, ids: [] };
    more.count++;
    if (more.ids.length < MORE_LIKE_THIS_IDS) more.ids.push(hit.mcp_name);
    head.more_like_this = more;
    hidden.add(hit.mcp_name);
  }
  return { hits: out, hidden, keyOf };
}

export const NEAR_COPY_MIN_TOOLS = 5;
const MASS_LISTING_COPIES = 3;

/**
 * Stable re-rank: a hit standing for a mass-produced family moves `by`
 * places down. It stays findable (its generic tools may work), but a
 * template listing whose name happens to repeat the query ("Postgres URL
 * Shape" for "query postgres database") no longer takes the first places.
 */
export function demoteMassListings<T>(hits: T[], mass: Set<object>, by: number): T[] {
  if (mass.size === 0 || by <= 0) return hits;
  const out: T[] = [];
  const held: Array<{ hit: T; until: number }> = [];
  let others = 0;
  for (const hit of hits) {
    if (mass.has(hit as object)) { held.push({ hit, until: others + by }); continue; }
    out.push(hit);
    others++;
    while (held.length && held[0].until <= others) out.push(held.shift()!.hit);
  }
  for (const h of held) out.push(h.hit);
  return out;
}

/** Jaccard similarity of two tool-name sets is at least 0.8. */
export function nearlySameTools(a: Set<string>, b: Set<string>): boolean {
  let shared = 0;
  for (const name of a) if (b.has(name)) shared++;
  return shared / (a.size + b.size - shared) >= 0.8;
}

/**
 * Which of a server's tools a query is about: tools whose own name or
 * description contain the query's words (two at most; 5-letter stems, so
 * "forecasts" finds "forecast"), or one of them when the tool index matched
 * the tool for this query (tool docs carry their server's text, so a match
 * alone would make every tool of a matching server "relevant").
 * Used so a filter is met by a tool the agent searched for, not by an
 * unrelated "selftest" or "submit_feedback" tool on the same server.
 */
export function toolRelevance(query: string, matched: Map<string, Set<string>>): (server: string, tool: LooseTool) => boolean {
  const stems = [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3).map((w) => w.slice(0, 5)))];
  const need = Math.min(2, stems.length);
  return (server, tool) => {
    if (need === 0) return false;
    const name = String(tool.name ?? "");
    const text = `${name.replace(/[_-]+/g, " ")} ${typeof tool.description === "string" ? tool.description.slice(0, 600) : ""}`.toLowerCase();
    const hits = stems.filter((stem) => new RegExp(`(?:^|[^\\p{L}\\p{N}])${stem}`, "u").test(text)).length;
    return hits >= need || (hits > 0 && matched.get(server)?.has(name) === true);
  };
}

/**
 * Whether a server's filter match is a tool the query is about. False when
 * the only tools that pass are unrelated ones; such servers rank behind the
 * rest (they stay: the relevance test is lexical and can miss).
 */
export function passesOnRelevantTool(hit: LooseHit, f: AccessFilters, relevant: (tool: LooseTool) => boolean): boolean {
  const tools = Array.isArray(hit.capabilities?.tools) ? (hit.capabilities!.tools as LooseTool[]) : [];
  if (tools.length === 0) return true; // judged by the server's own labels
  if (f.cost?.length || f.login?.length) return tools.some((t) => relevant(t) && toolPasses(t, f));
  // exclude_paid alone: off only when the tools the query is about are all
  // paid here ("QR code" on a server whose QR tool costs and UUIDs are free).
  if (f.excludePaid) {
    const about = tools.filter(relevant);
    return about.length === 0 || about.some((t) => toolPasses(t, f));
  }
  return true;
}

function listingQuality(hit: LooseHit): number {
  const health = hit.health_status === "unhealthy" ? 0 : hit.health_status === "healthy" ? 2 : 1;
  const auth = hit.auth_status === "open" ? 2 : hit.auth_status === "partial" ? 1 : 0;
  return health * 3 + auth;
}

/** Whether a (cost-annotated) server passes the agent's filters. */
export function passesFilters(hit: LooseHit & { cost?: ServerCost; access?: ServerAccess }, f: AccessFilters): boolean {
  if (f.excludeUnhealthy && isUnusableHealth(hit.health_status)) return false;
  if (f.noLogin && hit.auth_status !== "open") return false;
  // The probe could list tools anonymously, but every tool says it needs a
  // key or sign-in ("Requires an OpenQR API key"): not usable without login.
  // "…/mcp?key={api_key}": the listed URL itself asks for a credential.
  if (f.noLogin && typeof hit.base_url === "string" && /\{[^}]*(?:key|token|secret|pass|auth)[^}]*\}|%7B[^%]*(?:key|token|secret|pass|auth)[^%]*%7D/i.test(hit.base_url)) return false;
  if (f.noLogin) {
    const tools = Array.isArray(hit.capabilities?.tools) ? (hit.capabilities!.tools as LooseTool[]) : [];
    if (tools.length > 0 && tools.every((t) => t.login === "api_key" || t.login === "oauth" || t.login === "required")) return false;
  }
  if (f.auth?.length && !f.auth.includes(hit.auth_status ?? "unknown")) return false;
  if (f.excludePaid && hit.cost?.cost === "paid") return false;
  if (f.cost?.length || f.login?.length) {
    const tools = Array.isArray(hit.capabilities?.tools) ? (hit.capabilities!.tools as LooseTool[]) : [];
    if (tools.length > 0) return tools.some((t) => toolPasses(t, f));
    // No tool list: judge the server as one tool from its own statements.
    const login = toolLogin({}, hit).login;
    return toolPasses({ cost: hit.cost?.cost ?? "unknown", login }, f);
  }
  return true;
}

/**
 * Health values that mean "the last check found nothing usable":
 *  - "unhealthy": the server did not answer;
 *  - "empty": it answered without asking for a login but listed no tools,
 *    resources or prompts.
 * A server whose tools appear only after a sign-in is neither (it is labelled
 * as needing a login).
 */
export const UNUSABLE_HEALTH: readonly string[] = ["unhealthy", "empty"];
export function isUnusableHealth(status: unknown): boolean {
  return typeof status === "string" && UNUSABLE_HEALTH.includes(status);
}

/**
 * Ranking multiplier for "will a call work". Only a failed check counts: a
 * dead or empty endpoint should not tie with one that answers. Login and
 * unknown status are facts for the agent to filter on, not penalties — a
 * server that needs sign-in is often exactly the right one.
 */
export function callabilityFactor(hit: { health_status?: unknown }): number {
  return isUnusableHealth(hit.health_status) ? 0.6 : 1;
}
