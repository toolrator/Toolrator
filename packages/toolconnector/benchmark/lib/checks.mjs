// Mechanical answer checks. No AI judges here: every verdict is a fixed rule
// over the tool's raw output (and, for extracted values, a quote that must be
// found word for word in that output). Same output in, same verdict out.

/** Lowercase, JSON escapes undone, whitespace collapsed: for "does this text appear" tests. */
export function normalizeText(s) {
  return String(s ?? "")
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\[nrt]/g, " ")
    .replace(/\\(["'\\/])/g, "$1")
    .replace(/[   ]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** Loose form for quote matching: also drops quote marks and the spaces around punctuation. */
function looseText(s) {
  return normalizeText(s).replace(/["'`]/g, "").replace(/\s*([:,{}\[\]=])\s*/g, "$1");
}

/** Whether the model's quote really occurs in the output (it may not invent one). */
export function quoteFound(raw, quote) {
  const q = looseText(quote);
  if (q.length < 1) return false;
  return looseText(raw).includes(q);
}

/**
 * Whether a quote is grounded in the output: found word for word, or (models
 * sometimes drop a field or a space when quoting JSON) at least 80 % of its
 * words and numbers occur in the output.
 */
export function quoteGrounded(raw, quote) {
  if (quoteFound(raw, quote)) return true;
  const tokens = normalizeText(quote).match(/[\p{L}\p{N}][\p{L}\p{N}.:-]*/gu) ?? [];
  if (tokens.length < 2) return false;
  const hay = normalizeText(raw);
  return tokens.filter((t) => hay.includes(t)).length / tokens.length >= 0.8;
}

/** Whether the extracted value occurs in its quote. */
export function valueInQuote(value, quote) {
  const v = looseText(value);
  return v.length > 0 && looseText(quote).includes(v);
}

const SCALE = { thousand: 1e3, k: 1e3, million: 1e6, mio: 1e6, m: 1e6, mn: 1e6, billion: 1e9, bn: 1e9, mrd: 1e9, milliarden: 1e9, millionen: 1e6 };

/**
 * Reads the first number in a string as written by people or APIs:
 * "1,234.56", "1.234,56", "-2,2", "−3.5", "9.16 million", "92.6k".
 */
export function parseNumber(input) {
  const s = String(input ?? "").replace(/[−–]/g, "-").replace(/[   ']/g, "");
  const m = s.match(/(-?\d[\d.,]*)\s*(thousand|million|millionen|milliarden|billion|mio|mrd|bn|mn|k|m)?\b/i);
  if (!m) return null;
  let num = m[1].replace(/[.,]$/, "");
  const lastDot = num.lastIndexOf(".");
  const lastComma = num.lastIndexOf(",");
  if (lastDot >= 0 && lastComma >= 0) {
    // The later one is the decimal mark.
    num = lastComma > lastDot ? num.replace(/\./g, "").replace(",", ".") : num.replace(/,/g, "");
  } else if (lastComma >= 0) {
    const parts = num.split(",");
    // "1,234" or "1,234,567" = thousands; "2,2" or "0,925" (leading 0) = decimal.
    const thousands = parts.length > 2 || (parts[1].length === 3 && parts[0] !== "0" && parts[0] !== "-0");
    num = thousands ? parts.join("") : parts.join(".");
  } else if ((num.match(/\./g) ?? []).length > 1) {
    num = num.replace(/\./g, ""); // "9.159.993"
  }
  let value = Number(num);
  if (!Number.isFinite(value)) return null;
  const unit = m[2]?.toLowerCase();
  if (unit && SCALE[unit] && !(unit === "m" && /\d\s*m\b/i.test(s) && /\bkm\b|\bmeters?\b/i.test(s))) value *= SCALE[unit];
  return value;
}

/** Minutes after midnight from "14:05", "2:05 PM", "2026-12-07T06:31:00+09:00". */
export function parseTime(input) {
  const s = String(input ?? "");
  const iso = s.match(/T(\d{2}):(\d{2})/);
  if (iso) return Number(iso[1]) * 60 + Number(iso[2]);
  const m = s.match(/\b(\d{1,2})[:.h](\d{2})(?::\d{2})?\s*([ap]\.?m\.?)?/i);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  const ap = m[3]?.toLowerCase().replace(/\./g, "");
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  return h * 60 + min;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTHS_DE = ["jän", "feb", "mär", "apr", "mai", "jun", "jul", "aug", "sep", "okt", "nov", "dez"];

/** "YYYY-MM-DD" from ISO, "26.10.2027", "October 26, 2027", "26 October 2027", "26. Oktober 2027". */
export function parseDate(input) {
  const s = String(input ?? "").toLowerCase();
  const pad = (n) => String(n).padStart(2, "0");
  let m = s.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/\b(\d{1,2})[./](\d{1,2})[./](\d{4})\b/);
  if (m) return `${m[3]}-${pad(m[2])}-${pad(m[1])}`;
  const monthOf = (word) => {
    const w = word.slice(0, 3).replace("jan", "jan");
    let i = MONTHS.indexOf(w);
    if (i < 0) i = MONTHS_DE.indexOf(w);
    if (i < 0 && w === "jan") i = 0;
    return i < 0 ? null : i + 1;
  };
  m = s.match(/\b([a-zäö]{3,})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})/);
  if (m && monthOf(m[1])) return `${m[3]}-${pad(monthOf(m[1]))}-${pad(m[2])}`;
  m = s.match(/\b(\d{1,2})\.?\s+([a-zäö]{3,})\.?\s+(\d{4})/);
  if (m && monthOf(m[2])) return `${m[3]}-${pad(monthOf(m[2]))}-${pad(m[1])}`;
  return null;
}

/** "v2.9.8" and "2.9.8" are the same version. */
export function normalizeVersion(v) {
  const m = String(v ?? "").trim().match(/v?(\d+(?:\.\d+)+(?:[-+][\w.]+)?)/i);
  return m ? m[1].toLowerCase() : null;
}

/** Celsius from a value whose quote says Fahrenheit or Kelvin; else unchanged. */
export function toCelsius(value, quote) {
  const q = String(quote ?? "");
  if (/°\s*f\b|fahrenheit|\btemp_f\b|_f"?\s*:/i.test(q) && !/°\s*c\b|celsius/i.test(q)) return ((value - 32) * 5) / 9;
  if (/\bkelvin\b|\d\s*k\b/i.test(q) && value > 200) return value - 273.15;
  return value;
}

/**
 * Every pattern group must match the output at least once with a text that the
 * agent did not send itself (so an echo of the arguments never counts).
 */
export function containsCheck(rawText, argsText, groups) {
  const raw = normalizeText(rawText);
  const args = normalizeText(argsText);
  const missing = [];
  for (const g of groups) {
    const re = new RegExp(g, "gi");
    let ok = false;
    for (const m of raw.matchAll(re)) {
      if (!m[0] || !args.includes(m[0].toLowerCase())) { ok = true; break; }
    }
    if (!ok) missing.push(g);
  }
  return missing.length === 0 ? { ok: true } : { ok: false, detail: `not found in the answer: ${missing.join(" + ")}` };
}

/** Number within an absolute or relative tolerance of any reference value. */
export function numberMatches(value, refs, check) {
  for (const ref of refs) {
    const tol = check.tolerance ?? (Math.abs(ref) * (check.tolerance_pct ?? 0)) / 100;
    if (Math.abs(value - ref) <= tol) return { ok: true, ref };
  }
  return { ok: false };
}

/** Minutes apart on a 24-hour clock (23:55 and 00:05 are 10 minutes apart). */
export function clockDistance(a, b) {
  const d = Math.abs(a - b) % 1440;
  return Math.min(d, 1440 - d);
}

/** Minutes after midnight right now in a time zone. */
export function nowMinutesIn(timeZone, at = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const get = (t) => Number(parts.find((p) => p.type === t)?.value);
  return get("hour") * 60 + get("minute");
}

/**
 * Verdict for a value the model copied out of the output. `extracted` is the
 * model's answer { found, value, quote }; `reference` the expected value(s).
 */
export function judgeExtracted(check, extracted, raw, reference) {
  if (!extracted || extracted.found !== true) return { ok: false, detail: "the value was not in the answer" };
  const value = String(extracted.value ?? "");
  const quote = String(extracted.quote ?? value);
  // The value itself must be written in the output; the quote shows what it belongs to.
  if (!quoteFound(raw, value)) return { ok: false, detail: `the value "${value.slice(0, 60)}" is not in the answer (invented)` };
  if (!quoteGrounded(raw, quote)) return { ok: false, detail: "the quoted text is not in the answer (invented)" };
  if (!valueInQuote(value, quote)) return { ok: false, detail: "the value is not in its quote" };
  switch (check.type) {
    case "number": {
      let n = parseNumber(value);
      if (n === null) return { ok: false, detail: `not a number: ${value}` };
      if (check.unit === "temperature") n = toCelsius(n, quote);
      const refs = Array.isArray(reference) ? reference : [reference];
      const hit = numberMatches(n, refs, check);
      return hit.ok ? { ok: true, detail: `${n} ≈ ${round(hit.ref)}` } : { ok: false, detail: `${n}, expected ≈ ${refs.map(round).join(" or ")}` };
    }
    case "time": {
      const t = parseTime(value) ?? parseTime(quote);
      if (t === null) return { ok: false, detail: `not a time: ${value}` };
      const d = clockDistance(t, reference);
      return d <= (check.tolerance_minutes ?? 15)
        ? { ok: true, detail: `${fmt(t)} ≈ ${fmt(reference)}` }
        : { ok: false, detail: `${fmt(t)}, expected ≈ ${fmt(reference)}` };
    }
    case "version": {
      const v = normalizeVersion(value);
      const r = normalizeVersion(reference);
      return v && v === r ? { ok: true, detail: v } : { ok: false, detail: `${v ?? value}, expected ${r}` };
    }
    case "date": {
      const d = parseDate(value) ?? parseDate(quote);
      return d === check.equals ? { ok: true, detail: d } : { ok: false, detail: `${d ?? value}, expected ${check.equals}` };
    }
    case "text": {
      const v = normalizeText(value);
      const ok = check.equals.some((e) => normalizeText(e) === v);
      return ok ? { ok: true, detail: value } : { ok: false, detail: `${value}, expected one of ${check.equals.join(" / ")}` };
    }
    default:
      return { ok: false, detail: `unknown check type ${check.type}` };
  }
}

const round = (n) => (Math.abs(n) >= 100 ? Math.round(n) : Math.round(n * 1000) / 1000);
const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** Check types that need a value copied out of the output first. */
export const EXTRACT_TYPES = new Set(["number", "time", "version", "date", "text"]);
