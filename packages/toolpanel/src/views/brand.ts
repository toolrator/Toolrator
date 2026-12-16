/**
 * Toolrator three-ring brand mark geometry (176×176 viewBox, 45° wedge channel).
 * Pure server-side SVG string generator — zero runtime dependencies.
 */

const BOX = 176;
const C = BOX / 2;
const RINGS: ReadonlyArray<readonly [outer: number, inner: number]> = [
  [54, 42],
  [36, 24],
  [18, 6],
];
const HUB = 6;
const WEDGE_T = 0.06;

function wedgeX(R: number): number {
  const a = 1 + WEDGE_T * WEDGE_T;
  const b = 2 * HUB * WEDGE_T;
  const c = HUB * HUB - R * R;
  return (-b + Math.sqrt(b * b - 4 * a * c)) / (2 * a);
}

function ringPath(R: number, r: number): string {
  const half = (dx: number) => HUB + WEDGE_T * dx;
  const xo = wedgeX(R);
  const f = (n: number) => Number(n.toFixed(3));
  const head = [
    `M${f(C + xo)} ${f(C + half(xo))}`,
    `A${R} ${R} 0 1 1 ${f(C + xo)} ${f(C - half(xo))}`,
  ];
  if (r > HUB) {
    const xi = wedgeX(r);
    return [
      ...head,
      `L${f(C + xi)} ${f(C - half(xi))}`,
      `A${r} ${r} 0 1 0 ${f(C + xi)} ${f(C + half(xi))}`,
      "Z",
    ].join(" ");
  }
  return [
    ...head,
    `L${f(C)} ${f(C - HUB)}`,
    `A${HUB} ${HUB} 0 0 0 ${f(C - HUB)} ${C}`,
    `A${HUB} ${HUB} 0 0 0 ${C} ${f(C + HUB)}`,
    `L${f(C + xo)} ${f(C + half(xo))}`,
    "Z",
  ].join(" ");
}

const RING_PATHS = RINGS.map(([R, r]) => ringPath(R, r));

export function renderBrandMark(opts: {
  className?: string;
  size?: number;
  intro?: boolean;
  title?: string;
} = {}): string {
  const classes = ["tl-mark", opts.intro ? "tl-intro" : "", opts.className ?? ""]
    .filter(Boolean)
    .join(" ");
  const styleAttr = opts.size ? ` style="--size:${opts.size}px"` : "";
  const aria = opts.title
    ? ` role="img" aria-label="${opts.title}"`
    : ` aria-hidden="true"`;
  const paths = RING_PATHS.map(
    (d, i) => `<path class="tl-ring tl-ring-${i + 1}" d="${d}" fill-rule="evenodd"/>`,
  ).join("");
  return `<svg class="${classes}" viewBox="0 0 ${BOX} ${BOX}"${styleAttr}${aria} focusable="false">${paths}</svg>`;
}

export function renderFaviconSvg(): string {
  const paths = RING_PATHS.map((d) => `<path d="${d}"/>`).join("");
  const xform = `rotate(-45 ${C} ${C}) translate(${C} ${C}) scale(1.2) translate(${-C} ${-C})`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${BOX} ${BOX}">` +
    `<rect width="${BOX}" height="${BOX}" rx="42" fill="#101215"/>` +
    `<g fill="#a9ccff" fill-rule="evenodd" transform="${xform}">${paths}</g>` +
    `</svg>`
  );
}

/** Tiny inline SVG icon set (16×16 stroke icons, zero external CDN dependency). */
export const icons = {
  home: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.5"/></svg>`,
  plug: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a6 6 0 0 1-12 0V8Z"/></svg>`,
  search: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>`,
  database: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/><path d="M4 11v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6"/></svg>`,
  refresh: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>`,
  sun: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`,
  moon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`,
  plus: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>`,
  arrowRight: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg>`,
  copy: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
  check: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`,
  radar: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2a10 10 0 1 0 10 10"/><path d="M12 6a6 6 0 1 0 6 6"/><circle cx="12" cy="12" r="2"/><path d="m12 12 7-7"/></svg>`,
  x: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>`,
} as const;
