import { useId } from "react";

import "./planet.css";

/** One period of the pattern, in SVG units; the strip holds two and moves by exactly one. */
const PERIOD = 40;

type Band = { top: number; color: string; wave: number };

/** Jupiter's belts and zones, from the north pole down; the planet spans y 2–38. */
const BANDS: readonly Band[] = [
  { top: 0, color: "#b39675", wave: 0.4 },
  { top: 8.5, color: "#d9b98f", wave: 0.5 },
  { top: 12.5, color: "#f3e6cf", wave: 0.6 },
  { top: 16.5, color: "#a96f45", wave: 0.8 },
  { top: 20.5, color: "#f1e1c4", wave: 0.6 },
  { top: 24, color: "#bf8759", wave: 0.8 },
  { top: 29, color: "#eadabd", wave: 0.5 },
  { top: 33, color: "#ac8c6b", wave: 0.4 },
];

/** Small eddies in the light zones, kept inside x 3–37 so the repeat has no seam. */
const SWIRLS: readonly { x: number; y: number; size: number }[] = [
  { x: 7, y: 14.5, size: 1 },
  { x: 27, y: 22.2, size: 0.8 },
  { x: 33, y: 31, size: 0.9 },
  { x: 19, y: 10.5, size: 0.7 },
];

/**
 * One band across both periods, its top edge undulating with a period dividing PERIOD. It
 * reaches the bottom and the next band paints over it, so bands meet without a gap, and a
 * single path has no vertical edge inside the visible window to show as a seam.
 */
function bandPath({ top, wave }: Band): string {
  const step = PERIOD / 4;
  let d = `M0 ${String(top)} Q${String(step / 2)} ${String(top - wave)} ${String(step)} ${String(top)}`;
  for (let x = step * 2; x <= PERIOD * 2; x += step) d += ` T${String(x)} ${String(top)}`;
  return `${d} V40 H0 Z`;
}

/** Swirls and the spot for one period; drawn once per period. */
function Features({ offset }: { offset: number }) {
  return (
    <g transform={`translate(${String(offset)} 0)`}>
      {SWIRLS.map(({ x, y, size }) => (
        <g
          key={`${String(x)}-${String(y)}`}
          // The animation sets the inner transform, so placement lives on this outer group.
          transform={`translate(${String(x)} ${String(y)}) scale(${String(size)})`}
        >
          <g className="planet-swirl">
            <ellipse rx="2.2" ry="0.9" fill="#fff8ec" opacity="0.75" />
            <path d="M-1.6 0.2 Q0 -1.4 1.6 -0.2" fill="none" stroke="#c99a6c" strokeWidth="0.45" />
          </g>
        </g>
      ))}
      <g transform="translate(14 26.6)">
        <ellipse rx="3.4" ry="1.9" fill="#e9c3a0" />
        <ellipse rx="2.6" ry="1.3" fill="#c4533a" />
      </g>
    </g>
  );
}

/**
 * Jupiter's mark: banded, with the Great Red Spot, drifting slowly at rest and turning
 * quickly with a sweeping night side while acting. Decorative; callers carry the label.
 */
export function Planet({
  mode,
  still,
  size,
}: {
  mode: "rest" | "acting";
  still: boolean;
  size: number;
}) {
  const id = useId();
  const clip = `${id}-clip`;
  const shade = `${id}-shade`;
  const night = `${id}-night`;
  return (
    <svg
      className={`planet is-${mode} ${still ? "is-still" : ""}`}
      viewBox="0 0 40 40"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <clipPath id={clip}>
          <circle cx="20" cy="20" r="18" />
        </clipPath>
        <radialGradient id={shade} cx="36%" cy="30%" r="72%">
          <stop offset="0" stopColor="#fff" stopOpacity="0.32" />
          <stop offset="0.5" stopColor="#fff" stopOpacity="0" />
          <stop offset="1" stopColor="#2a1606" stopOpacity="0.55" />
        </radialGradient>
        <linearGradient id={night} x1="0" x2="1">
          <stop offset="0.78" stopColor="#05070c" stopOpacity="0.78" />
          <stop offset="1" stopColor="#05070c" stopOpacity="0" />
        </linearGradient>
      </defs>
      <g clipPath={`url(#${clip})`}>
        <g className="planet-strip">
          {BANDS.map((band) => (
            <path key={band.top} d={bandPath(band)} fill={band.color} />
          ))}
          <Features offset={0} />
          <Features offset={PERIOD} />
        </g>
        <circle cx="20" cy="20" r="18" fill={`url(#${shade})`} />
        {mode === "acting" && (
          <g className="planet-night">
            <rect x="-4" y="-6" width="27" height="52" fill={`url(#${night})`} />
          </g>
        )}
      </g>
      <circle
        cx="20"
        cy="20"
        r="17.8"
        fill="none"
        stroke="#3b2412"
        strokeOpacity="0.18"
        strokeWidth="0.5"
      />
    </svg>
  );
}
