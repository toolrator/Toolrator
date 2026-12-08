# Search benchmark

Does an agent that uses toolconnector get real tasks done? This benchmark asks
about 50 questions an agent would otherwise answer by googling or by clicking
through websites, the way a real agent would: search the catalog, pick a tool,
call it, use the answer.

It measures the whole path, so the result mixes two things on purpose:
how well search finds and ranks servers, and how many servers out there
actually work. The answer for each question says which one it was.

## What a run does

For each question in `questions.json`:

1. **Search** through the real connector (by default the newest version on npm)
   against the live search, page by page, up to 50 results.
2. **Pick**: a language model reads each result page, as an agent would, and names
   up to 3 tools that can do the task, or none.
3. **Fill in**: the model writes the arguments for the picked tool.
4. **Call** the tool through the connector.
5. **Check** the answer with a fixed rule (below). The first correct answer ends the
   question.

Questions with `domain` skip search and use the MCP server that website announces
("use allbirds.com"). Nonsense questions pass when the model picks nothing.

## How an answer is judged

Never by the model. Each question names what a correct answer contains:

- `contains`: words or patterns that must be in the answer. A match only counts
  if the agent did not send that text itself, so an echo of the arguments never
  passes.
- `number`, `time`, `version`, `date`, `text`: the model copies one value out of the
  answer together with a short quote. Code then checks that the value is written
  in the answer (an invented value fails), and compares it with the right value:
  a fixed fact, or one fetched live from a public source for the same moment
  (Open-Meteo weather, ECB exchange rates via frankfurter.app, CoinGecko, npm, PyPI,
  GitHub). Numbers have a tolerance (for example ±4 °C, ±3 %).

There is no right server in the file. Any server that gives a correct answer
counts, so the questions keep working while the catalog changes.

## The result

Per question: **worked yes/no**, and the place in the search results of the first
server that worked. When it did not work, the reason:

| reason | means |
|---|---|
| `no_fitting_tool` | nothing in the first 50 results looked able to do it: search missed it, or no such server exists yet |
| `walls_only` | the fitting tools all needed a login, key or payment |
| `calls_failed` | the fitting tools were called but errored |
| `wrong_answer` | a tool answered, but not correctly |
| `nothing_callable` | fitting tools needed input the task cannot give (an account id, a profile) |

The summary counts them, plus: top 1 / top 3 / top 10, worked with the first call,
walls only found by calling (the listing did not say), answer size of a search page,
and how much reworded questions share their top 10.

Results go to `benchmark/results/` (ignored by git).

## Running it

Needs Node 20+, network access and an OpenAI-compatible model endpoint:

```bash
cd packages/toolconnector
export BENCH_LLM_URL=https://openrouter.ai/api/v1   # any OpenAI-compatible base URL
export BENCH_LLM_KEY=...                            # your key for it
export BENCH_LLM_MODEL=...                          # model id at that endpoint

node benchmark/run.mjs                              # all questions, connector from npm
node benchmark/run.mjs --only fx-usd-eur,isbn       # some questions
node benchmark/run.mjs --connector local            # this checkout (npm run build first)
node benchmark/run.mjs --compare results/a.json results/b.json   # same verdicts?
```

Options: `--pages 5` (pages of 10 results to search), `--max-calls 6` (tool calls per
question), `--concurrency 3`, `--label name`, `--out folder`.

## Is the top of the list any good? (`--probe-top 3`)

The normal run follows the model's own order and stops at the first answer that
works, so it cannot say whether the server at place 1 would have worked. With
`--probe-top 3` each of the first 3 results is tried on its own: the picking model
sees only that one result, may open its full tool list, and up to 2 of its tools are
called with the normal guards, call limit and checks. Each place gets one outcome:

| outcome | means |
|---|---|
| `works` | a tool of this server gave a correct answer |
| `does_not_fit` | nothing this server offers can do the task |
| `wall` | it fits, but needs a login, key or payment |
| `call_failed` | it fits, but the calls errored |
| `wrong_answer` | it answered, but not correctly |
| `needs_input` | it needs something the task does not give |
| `list_failed` | its tool list could not be read |
| `unknown_call_limit` | not tried: this server already had its 3 calls in this run |

Domain and nonsense questions are skipped. The summary says how often place 1
works and how often one of the top 3 does.

A full run takes 15–30 minutes and about 200 model requests, mostly waiting for the model. The connector
runs with a fresh config folder and data sharing off, so no saved logins are used
and nothing is reported to toolrator.org.

## Being a good guest

The benchmark calls other people's servers. It only calls tools that read, never
ones whose names say they book, buy, send, create, change or delete; it skips tools
whose listing says they need a login, key or payment; and it calls each server at
most 3 times per run. Run it when you need a number (before and after a search
change, before a release), not on a schedule.

## Numbers move on their own

The catalog and the servers change every day, so the same code can score
differently next week. Each result file records the date, the connector version
and the model. Compare runs made close together; a score that rises over months
also says the MCP world got better.

## Adding a question

Add it to `questions.json`. It must be something an agent would really be asked,
and its answer must be checkable by a rule above. `tests/benchmark-checks.test.ts`
checks the file's format.
