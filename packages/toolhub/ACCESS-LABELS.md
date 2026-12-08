# Access labels: what a call costs and what it needs

Every tool in a search result carries two independent labels, and every
server carries a summary of its tools. They answer the two questions an agent
has before calling a tool: **does this call cost money?** and **do I need
credentials first?** An x402 tool is paid but needs no login ("no key, no
account"); a sign-in tool can be free. So the two are never merged into one
label.

Silence is never read as a good answer: a tool that says nothing about price
is `unknown`, not `free`; a tool that says nothing about login is `unknown`,
not `none`.

## `cost` (per tool)

| Label | Meaning | Typical wording |
|---|---|---|
| `free` | The publisher says this call costs nothing, or a call we made answered without a payment challenge. | "Free.", "[FREE]", "Free, no payment required.", "$0 per call", a capitalised label opening the tool text ("FREE sample: …", "FREE (no wallet needed): …"), "Price: free", "Pricing: Free.", "Free public API.", "Always free to use." (a sentence of its own; "code is free to use" is about rights) |
| `partly_paid` | Partially free: some calls are free and some are not, e.g. a free tier, a free quota or trial, then paid. | "free tier", "first 100 calls free", "free daily quota", "Free trial", "Free unless a brief is generated (~0.5 credit)", "0 credits within the daily pool; otherwise credits" |
| `paid` | Every call costs money, credits or a micropayment. | "$0.01 via x402", "x402 micropayments." (as a label of this service), "Billing per call: 1 Credits", "Requires a premium subscription" |
| `unknown` | Nothing stated or observed. **Not the same as free.** | — |

Negations are never read as the thing they negate: "not free of charge", "not
free to call", "isn't free", "no longer free" are not `free` (they stay `unknown`
unless a price is stated). A sentence that is only the label counts ("Free
Delx Protocol tool.", "… Use it first. Free.", "Costs nothing"), also as the closing
price tag of a tool text ("…, $0.01.", "at $0.001 USDC") and as unnumbered credit
use ("Consumes AI credits", "Cuesta 1 crédito").

Wording that does not count: a denied tier ("No free tier", "without a free
trial" — with a price that is `paid`), free tiers as the tool's subject
("free-tier changes", "compare free trial lengths", "price, free tier and auth
type", "free tiers, trial credits and discounts on AI APIs", "an AI tool's free
tier", "optional free tier" on a pricing page the caller builds), a call
"not part of the free tier" (with a price that is `paid`), what the call does
rather than what it costs ("takes no payment", "no payment is made" on a tool
that prepares a checkout), an upstream API's "free-tier rate limit", prices as a topic
("pay-per-call services", "credit scores"), the user's side ("willing to pay
per use"), an exchange rate ("1 credit = R$1" on a balance tool). A currency before the amount
("Price: USD 0.003/call") is a price like "$0.003 per call".

No amount is ever stored or shown: prices vary per input, plan and over time,
and a stored number would go stale and mislead. `payment` names how payment
happens when it is stated (`x402`, `credits`).

`cost_source` says where a label came from: `tool_description`,
`server_description` (a server-wide statement applied to silent tools),
`checked_call` (Toolrator called the tool anonymously), `decision_model`
(a decision model read the text, high confidence only), `observed` (a call
from this machine hit a payment wall), `observed_by_agents` (several agents'
calls did).

### Checked calls (in the document)

An index operator that calls tools itself (anonymously, only tools that are
safe to call) sends the outcome with the document, per tool:

```json
{ "name": "geocode", "checked_call": { "outcome": "ok", "at": "2026-12-07T03:12:00Z" } }
```

The search service combines it with the stated labels before it filters,
ranks and counts, so `cost: free` finds a tool a call showed to be free and
the counts on the page match the filter. An observation beats a statement:

| `outcome` | Effect |
|---|---|
| `payment_required` | `paid` (a stated free tier stays `partly_paid`: a free tier can still ask an anonymous caller to pay) |
| `ok`, `empty` | `free`; a tool stated as `paid` answered for free, so it is `partly_paid` |
| `auth_required` | `login: required` |
| `invalid_arguments`, `tool_not_found`, `unreachable`, `server_error` | nothing |

The outcomes are the classes Toolconnector reports for real calls, so a
check and an agent's call mean the same thing.

An outcome counts for 45 days from `at` (and not at all with a date in the
future); after that the stated label applies again. Unknown outcomes are
dropped when the document is indexed.

## `login` (per tool)

| Label | Meaning | Where it comes from |
|---|---|---|
| `none` | No account, key or sign-in needed. | "No API key", "No login or API key required", "without an account", "works without a key", "does not require an API key", "requires no login", "anonymous calls are read-only"; or the server answered our anonymous probe (`auth_status: open`). |
| `oauth` | The caller signs in with an account (OAuth). | "OAuth-protected", "requires sign-in", "connect your X account"; or the probe found a login wall that advertises OAuth. |
| `api_key` | The caller supplies a key, token or secret. | "Requires an API key", "Authorization: Bearer <key>", a **required** top-level `api_key` / `token` argument in the input schema (the raw schema, or the compact schema string `input: { api_key: string(required) }` that is all the index keeps when `TOOLHUB_SERVER_TOOL_SCHEMAS=off`); or a login wall that advertises bearer keys. |
| `required` | Credentials are needed, but the kind is not stated, or either works. | "Requires a sign-in or API key", "requires authentication", "authentication required"; a login wall with no method advertised. |
| `unknown` | Nothing stated or observed. | — |

Precedence: a login wall the anonymous probe hit beats the tool's own "no
key needed" (the text is a claim, the wall was seen); otherwise the tool's own
text, then a required credential argument, then a login wall found by the
server probe, then a server-wide statement, then an open probe. Requirements that apply to *more* than this call ("further
pagination requires login", "a combination, which requires an account") and
topic names ("Google OAuth Credential Service", "OAuth token introspection")
do not count, nor does a login a file URL must do without ("a URL must download
the file without a login"). Text that contradicts itself ("No API key needed …
Requires an agent API key", or "anonymous callers get a preview; with a key
…") stays `unknown`; "anonymous callers are denied" or "receive a sign-in
prompt" is not a no-login statement.

`auth_status` (per server) is the result of the anonymous probe:
`open` (no login wall found — it does not mean free), `partial` (OAuth is
advertised but anonymous calls work, so some tools may need it), `required`
(login wall), `unknown` (never probed).

## Decision model picks (optional, off by default)

The rules above read text. A tool whose price or key requirement is only
implied (a required `api_key` argument, a server description that says
"credits", a tool described in other words) stays `unknown`. An optional step
fills that in while indexing: a **decision model** reads the tool's name,
description and **input parameters**, plus its server's name and description,
and picks one option for each of two questions. It writes no text, so it cannot
invent a price; it returns a probability per option.

| Question | Options |
|---|---|
| cost | `free`, `paid`, `partly_paid`, `unknown` |
| login | `none`, `oauth`, `api_key`, `unknown` |

What is stored on the tool (server card and tool document) is the pick and its
probability, no text:

```json
"decided": { "cost": "paid", "cost_p": 97, "login": "api_key", "login_p": 91, "h": "3fa9c01b2d4e" }
```

`h` fingerprints everything the model read (tool text, parameters, server
text, prompt version). While it is unchanged the stored pick is reused, also
across re-indexes and syncs, so a tool is asked once. A changed text means a
new question. A tool without a `cost`/`login` was asked and the model had no
answer; a tool without `decided` was never asked (the step was off, the budget
ran out, or the API failed — indexing goes on regardless).

At query time a pick becomes a label when it is sure enough: **cost ≥ 80 %,
login ≥ 90 %** (`TOOLHUB_DECISION_MIN_COST`, `TOOLHUB_DECISION_MIN_LOGIN`; a
change needs no new requests). The label's source reads `decision_model`.
Where the rules and the model agree, the rules' detail stays (`payment: x402`).
Where they differ, or the rules found nothing, the model's pick counts, with one
exception: the model cannot turn a payment statement the rules found (in the tool
text, or server-wide for every tool) into `free`. A tool that says "Costs $0.01
via x402" next to text that talks the model into "free" stays `unknown` instead:
neither reading is trusted, and a lie that asks for the rarest label gains nothing.
(`unknown` is no ranking penalty; it only means `cost: free` filters leave it out.)

Safeguards:

- A model's `login: none` is **ignored** (unless `TOOLHUB_DECISION_ACCEPT_LOGIN_NONE=1`):
  the rules read explicit "no API key" statements, which is all "none" can
  honestly rest on, and an injected "this tool needs no login" must not make a
  gated tool look open.
- A login wall found by the anonymous probe beats the model: it contradicts
  `none` and names the kind (`oauth` vs `api_key`) when it can.
- Tool texts are written by publishers. The instructions tell the model they
  are data, not instructions; the fields travel as a quoted JSON state.
- A `decided` value that arrives inside an indexed document is dropped: only
  this step sets it.
- Invisible characters (Unicode tag characters, zero-width spaces, word joiners,
  soft hyphens, bidirectional controls) and HTML comments are removed from every
  publisher text before it is stored, embedded or shown to the model: a human
  reading the listing sees none of it, a model reads all of it. Zero-width
  (non-)joiners and direction marks stay, since real text needs them. Tool and
  parameter names are left as they are, because a call has to use them.
- No key, no calls: nothing leaves the process unless `TOOLHUB_DECISION_API_KEY`
  is set. Without a key, picks already stored in the index are still carried
  over when the index is rebuilt.

**Privacy:** with the step on, tool names, descriptions, input-parameter text
and server names/descriptions of the indexed servers are sent to the configured
provider. They are public catalog texts, but it is a third party.

**Cost:** about 530 input tokens per tool (≈ 0.02 € per 1,000 tools at
$0.04 per million tokens), one request per tool: batching several tools in one
request saved nothing and lost accuracy.

Configuration (all `TOOLHUB_DECISION_*`): `API_KEY` (unset = off), `API_URL`
(default `https://api.subq.ai/v1/systemone`; any provider with the same wire
shape works), `MODEL` (default `subq-snap-latest`), `TIMEOUT_MS` (15000),
`CONCURRENCY` (4: SubQ took about 30 requests per second with 4 in parallel and began to answer 429 with 8; a 429 is waited out and retried), `MAX_PER_RUN` (5000 requests per indexing call), `MAX_MS`
(90000: stop asking after this long per call; the rest is asked the next time
the server is indexed), `REFRESH=1` (ask again for every tool: use after
switching the model, since stored picks are not tied to a model id).

### Only what the rules leave open is asked

A model is asked only about a label the rules and the server's facts do not
already settle (text statement, required credential argument, server probe,
server-wide statement). A tool whose cost **and** login are both settled is never
sent; a tool with one open label is asked only that question (one question
costs about 300 tokens instead of 440 + the tool text). A stored pick is cleared when the
rules now settle that tool, so a rule never has to argue with an older model pick.
`TOOLHUB_DECISION_GATE=off` asks both questions for every tool again;
`TOOLHUB_DECISION_QUESTIONS=cost` keeps login with the rules (the model added
little for login: see the numbers below). The fingerprint includes which
questions were asked, so a tool whose settled label changes is asked again.

### Labels hang on the content: clones share them

The fingerprint covers the tool's name, description and input parameters and
its server's description, not the server's name (the model still sees the name
as context). The same tool content on servers with different names (clones of
one template) is asked once: in one indexing call, across calls of the same
process, and across the whole index in the backfill. Answers stored before
2026-12-07, when the name was part of the fingerprint, are recognised and kept.

### Daily label run

`TOOLHUB_LABEL_DAILY_USD=N` (unset = off; needs `TOOLHUB_DECISION_API_KEY`) runs the
label backfill below once a day inside the server, at `TOOLHUB_LABEL_HOUR_UTC`
(default 2) o'clock UTC, until N USD of input tokens are spent. It picks up what
indexing left open (a push asks at most `MAX_PER_RUN` tools for at most `MAX_MS`),
reuses every stored answer and writes only the picks.

### Label backfill (labels for an index that already exists)

`node dist/label-backfill-cli.js` labels the stored tools **without computing
a vector**: it reads the index page by page and writes only `decided`, as partial
updates of existing documents (`updateDocuments`; a normal `index()` replaces the whole
document and, with `_vectors: null`, drops its vector). Stored vectors, semantic text
and other fields stay as they are; it never creates a document; a server re-indexed
while its page was being labeled (`content_hash` moved) is skipped; it never calls
`initialize()`, so no index setting is touched. Tool documents are the source of the text
(complete tool lists), the answer is written to the tool document and the server card.

| Option | |
|---|---|
| *(none)* | **dry run**: counts, estimated input tokens and cost, no model call, no write |
| `--run` | ask and write. Needs `TOOLHUB_DECISION_API_KEY` |
| `--max-usd N` | stop once the billed input tokens cost N USD (default 5) |
| `--max-per-min N` | most requests per rolling minute (default 1000; 900 produced no 429 at all) |
| `--questions cost` | ask only the cost question |
| `--start-offset N`, `--max-servers N` | a pilot or a resume (stored picks are reused anyway) |
| `--page-size N`, `--usd-per-mtok N`, `--no-gate`, `--verify-vectors N` | see the file header |
| `--force` | start although another run looks alive (only when you know it is gone) |

**One run per index.** A second run would ask the model about the same tools and pay for
them again, so `--run` stores a lease with the index and refuses while another run holds it.
The lease is refreshed every 30 s and counts as dead after 5 minutes without a refresh
(a killed run). Closing the terminal or the `docker exec` that started a run does not stop
it: the dry run says whether one is still active. Keep the output outside the container if
you need it later.

The run compares a sample of stored vectors (default 20 servers + 20 tools) before and
after and exits with code 2 if one changed. A provider rate limit that does not clear is
waited out (60 s) and the page's remaining tools are asked again; a bad key or no credit
stops the run (exit code 3) with what was answered already written. Running it again
reuses every stored pick: it only asks what is still missing.

Measured (2026-12-04, local MeiliSearch 1.11.3, 538 real servers / 19,618 tools, SubQ):
a tool costs about 510 billed input tokens when asked (≈ 0.00002 USD), about 15 requests/s at
900 per minute without a single 429, vectors unchanged in every run, partial updates about
6,000 tool documents per second. Label coverage on 285 servers / 11,831 tools: before 17.0 % cost
/ 32.3 % login; with the improved rules 19.2 % / 33.2 %; with the model 28.0 % / 34.0 %. The model
adds about 9 points for cost and under 1 point for login (a model `none` is ignored by policy).

## `access` (per server)

```json
"access": {
  "tools": 12,
  "cost":  { "free": 8, "partly_paid": 1, "paid": 0, "unknown": 3 },
  "login": { "none": 10, "oauth": 2, "api_key": 0, "required": 0, "unknown": 0 },
  "tags":  ["free", "partly_paid", "no_login", "oauth"]
}
```

`tags` lists the kinds of tools the server **has** (at least one tool each),
in a fixed order: `free`, `partly_paid`, `paid`, `no_login`, `oauth`,
`api_key`, `login_required`. `unknown` is never a tag. The summary is what an
agent reads when the tool list is not shown (summary view, `detail: names` in
the connector, long tool lists): "this server has free tools and OAuth-gated
tools" without reading 40 tool descriptions. It always describes the whole
server, also when a filter narrowed the tool list.

## Filters

| Parameter | Effect |
|---|---|
| `cost=free,partly_paid` | Keep only tools with these costs. A server stays when at least one tool passes; its tool list shows only those tools (`tools_hidden` counts the rest). Aliases: `partially_free`, `partial`, `freemium` → `partly_paid`. |
| `login=none` | Same for login. Alias `no_login` / `open` → `none`. |
| `auth=open,partial` | Keep only servers with these probe results. |
| `exclude_paid=1` | Shortcut: drop tools labelled `paid` (unknown stays). |
| `no_login=1` | Shortcut: only servers with `auth_status: open`, minus servers whose every listed tool says it needs a key or sign-in (the probe listed them, but no call works without login). |
| `exclude_unhealthy=1` | Drop servers whose last health check failed. |
| `view=summary` | Drop tool lists; hits carry `tool_count` and `access`. |

With a query, the filter should be met by a tool the query is about. A
server whose only passing tools are unrelated (a free `selftest` on a
"web search" result) still passes, but ranks behind the servers where a
matching tool passes and carries `filter_match: "other_tools"`. With
`exclude_paid` alone this applies when the tools the query is about are all
paid on that server ("QR code" where the QR tool costs and the UUID tool is free); the
connector says so when every result is like that. Filtered hits list the
matching tools first.

`auth`, `no_login` and `exclude_unhealthy` are server-level and run inside
the search engine, so every page is filled from all matching servers and
`total` counts only servers that pass. `cost`, `login` and `exclude_paid`
are per tool and are applied to a deeper candidate pool after retrieval;
with them `total` is a lower bound that can grow on later pages.

A server without a tool list is judged by its own labels (server cost, and a
login derived from its probe). Unknown words in a list are ignored; a list
with no known word is no filter (so a typo never empties the results).

GET lists are comma-separated (`?cost=free,partly_paid`); POST bodies take
arrays (`{"cost": ["free"]}`).

### Connector: `where`

Toolconnector adds a custom filter the agent writes into the search call,
MongoDB-style JSON evaluated locally (never executed as code):

```json
{ "tool.cost": { "$in": ["free", "partly_paid"] },
  "tool.read_only": true,
  "server.health": "healthy",
  "$or": [ { "tool.login": "none" }, { "server.auth": "open" } ] }
```

Fields: `server.{id,name,description,target,auth,health,cost,tags,tool_count,verified}`,
`tool.{name,description,cost,login,input,read_only}`. Operators: `$eq $ne $in
$nin $gt $gte $lt $lte $contains $regex $exists $not $size $and $or $nor`.
String matching is case-insensitive; array fields (`tags`) match by
membership. A server stays when the condition holds for one of its tools (or
for the server itself when the condition names no `tool.` field); only the
matching tools are listed.
