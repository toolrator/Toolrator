// Live right answers, fetched once per run from public keyless sources, so a
// question about today's weather or exchange rate is judged against today.

import { nowMinutesIn, parseTime } from "./checks.mjs";

const cache = new Map();

async function getJson(url) {
  if (cache.has(url)) return cache.get(url);
  const p = (async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(url, { headers: { accept: "application/json", "user-agent": "toolconnector-benchmark" }, signal: AbortSignal.timeout(20_000) });
        if (res.ok) return await res.json();
        if (res.status !== 429 && res.status < 500) throw new Error(`${url} answered ${res.status}`);
      } catch (e) {
        if (attempt === 2) throw e;
      }
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
    throw new Error(`${url} did not answer`);
  })();
  cache.set(url, p);
  p.catch(() => cache.delete(url));
  return p;
}

/**
 * The expected value for a check: a number, a list of numbers (any may match),
 * minutes after midnight (time checks) or a version string.
 */
export async function referenceFor(check) {
  const ref = check.reference;
  if (check.type === "time" && !ref) return nowMinutesIn(check.timezone);
  if (!ref) return undefined;
  if ("value" in ref) return ref.value;
  switch (ref.source) {
    case "open-meteo-now": {
      const j = await getJson(`https://api.open-meteo.com/v1/forecast?latitude=${ref.lat}&longitude=${ref.lon}&current=temperature_2m`);
      return j.current.temperature_2m;
    }
    case "open-meteo-tomorrow-max": {
      const j = await getJson(`https://api.open-meteo.com/v1/forecast?latitude=${ref.lat}&longitude=${ref.lon}&daily=temperature_2m_max&timezone=auto&forecast_days=2`);
      return j.daily.temperature_2m_max[1];
    }
    case "open-meteo-sunrise-tomorrow": {
      const j = await getJson(`https://api.open-meteo.com/v1/forecast?latitude=${ref.lat}&longitude=${ref.lon}&daily=sunrise&timezone=auto&forecast_days=2`);
      return parseTime(j.daily.sunrise[1]);
    }
    case "fx": {
      const j = await getJson(`https://api.frankfurter.app/latest?from=${ref.from}&to=${ref.to}`);
      const rate = j.rates[ref.to];
      return (ref.amounts ?? [1]).map((a) => a * rate);
    }
    case "coingecko": {
      const j = await getJson(`https://api.coingecko.com/api/v3/simple/price?ids=${ref.coin}&vs_currencies=usd`);
      return j[ref.coin].usd;
    }
    case "npm": {
      const j = await getJson(`https://registry.npmjs.org/${ref.package}/latest`);
      return j.version;
    }
    case "pypi": {
      const j = await getJson(`https://pypi.org/pypi/${ref.package}/json`);
      return j.info.version;
    }
    case "github-stars": {
      const j = await getJson(`https://api.github.com/repos/${ref.repo}`);
      return j.stargazers_count;
    }
    case "github-release": {
      const j = await getJson(`https://api.github.com/repos/${ref.repo}/releases/latest`);
      return j.tag_name;
    }
    default:
      throw new Error(`unknown reference source ${ref.source}`);
  }
}
