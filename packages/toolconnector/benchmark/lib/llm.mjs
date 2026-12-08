// A minimal client for any OpenAI-compatible chat endpoint (OpenRouter, vLLM,
// LiteLLM gateways ...). The model only picks tools, writes arguments and
// copies values out of answers; it never grades. Temperature 0 throughout.

export function llmFromEnv(env = process.env) {
  const url = env.BENCH_LLM_URL;
  const key = env.BENCH_LLM_KEY;
  const model = env.BENCH_LLM_MODEL;
  if (!url || !model) throw new Error("Set BENCH_LLM_URL (OpenAI-compatible base URL, e.g. https://openrouter.ai/api/v1), BENCH_LLM_MODEL and usually BENCH_LLM_KEY.");
  return createLlm({ url, key, model });
}

export function createLlm({ url, key, model, maxTokens = 6000 }) {
  const endpoint = url.replace(/\/+$/, "") + "/chat/completions";
  const stats = { requests: 0, retries: 0, failures: 0, promptTokens: 0, completionTokens: 0, ms: 0 };

  /** One request; returns the parsed JSON object the model answered with. */
  async function json(system, user, { attempts = 5 } = {}) {
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) stats.retries++;
      const started = Date.now();
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
          body: JSON.stringify({
            model,
            temperature: 0,
            max_tokens: maxTokens,
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
          }),
          signal: AbortSignal.timeout(180_000),
        });
        stats.ms += Date.now() - started;
        const text = await res.text();
        if (!res.ok) {
          lastError = new Error(`model endpoint ${res.status}: ${text.slice(0, 300)}`);
          if (res.status === 429 || res.status >= 500) {
            const wait = Number(res.headers.get("retry-after")) || 0;
            await sleep(Math.max(wait * 1000, 3000 * 2 ** attempt));
            continue;
          }
          throw lastError;
        }
        stats.requests++;
        const body = JSON.parse(text);
        stats.promptTokens += body.usage?.prompt_tokens ?? 0;
        stats.completionTokens += body.usage?.completion_tokens ?? 0;
        const content = body.choices?.[0]?.message?.content ?? "";
        const parsed = parseJsonObject(content);
        if (parsed) return parsed;
        lastError = new Error(`no JSON object in the model's answer: ${String(content).slice(0, 200)}`);
      } catch (e) {
        lastError = e;
        if (e?.message?.startsWith("model endpoint 4")) break;
        await sleep(2000 * (attempt + 1));
      }
    }
    stats.failures++;
    throw lastError;
  }

  return { model, host: new URL(url).host, json, stats };
}

/** The first complete {...} in a text (code fences and chatter around it are ignored). */
export function parseJsonObject(text) {
  const s = String(text ?? "").replace(/<think>[\s\S]*?<\/think>/g, "");
  for (let start = s.indexOf("{"); start >= 0; start = s.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inString) {
        if (ch === "\\") i++;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) {
        try {
          const v = JSON.parse(s.slice(start, i + 1));
          if (v && typeof v === "object" && !Array.isArray(v)) return v;
        } catch { /* try the next opening brace */ }
        break;
      }
    }
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
