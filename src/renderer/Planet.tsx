import { useEffect, useId, useRef, useState } from "react";

import "./planet.css";

/** The planet's centre and radius in the 40 × 40 view box. */
const CX = 20;
const CY = 20;
const R = 18;
const TAU = Math.PI * 2;

type Mode = "rest" | "acting";

/** Seconds per rotation of the planet about its vertical axis. */
const TURN_SECONDS: Record<Mode, number> = { rest: 22, acting: 3 };
/** Seconds per turn of each swirl in place. */
const SPIN_SECONDS: Record<Mode, number> = { rest: 4, acting: 1.2 };
/** Time for the speed to settle after a mode change, so switching never jumps. */
const SPEED_EASE_SECONDS = 0.6;
/** A frame after a pause (a hidden window) advances by at most this much. */
const MAX_FRAME_SECONDS = 0.1;
/** Points along each band edge, spaced evenly in longitude so the limbs get more. */
const EDGE_SAMPLES = 24;
/** Features fade over the last part of their way to the limb instead of popping out. */
const LIMB_FADE = 4;

/** A band's top edge undulates `waves` times round the planet. */
type Band = { top: number; color: string; wave: number; waves: number; phase: number };

/** Jupiter's belts and zones, from the north pole down; the planet spans y 2–38. */
const BANDS: readonly Band[] = [
  { top: 0, color: "#b39675", wave: 0, waves: 0, phase: 0 },
  { top: 8, color: "#d9b98f", wave: 0.5, waves: 5, phase: 0 },
  { top: 11.5, color: "#f3e6cf", wave: 0.6, waves: 4, phase: 1 },
  { top: 16.3, color: "#a96f45", wave: 0.8, waves: 6, phase: 2 },
  { top: 19.6, color: "#f1e1c4", wave: 0.7, waves: 5, phase: 4 },
  { top: 24.2, color: "#bf8759", wave: 0.8, waves: 4, phase: 3 },
  { top: 28.4, color: "#eadabd", wave: 0.6, waves: 6, phase: 5 },
  { top: 33, color: "#ac8c6b", wave: 0.4, waves: 3, phase: 1 },
];

/** A surface feature: its longitude (radians), latitude row, size and turning direction. */
type Feature = { longitude: number; y: number; size: number; spin: 1 | -1 };

/** Eddies in the light zones, spread round the planet so some are always in view. */
const SWIRLS: readonly Feature[] = [
  { longitude: -0.7, y: 13.9, size: 1, spin: 1 },
  { longitude: 2.4, y: 13.9, size: 0.85, spin: 1 },
  { longitude: 0.5, y: 21.9, size: 0.9, spin: -1 },
  { longitude: 3.5, y: 21.9, size: 1, spin: -1 },
  { longitude: 1.7, y: 30.7, size: 0.9, spin: 1 },
  { longitude: 4.4, y: 30.7, size: 1, spin: 1 },
];
const SPOT: Feature = { longitude: -0.5, y: 27.4, size: 1, spin: -1 };

/** How far the planet has turned and each swirl has spun, in radians. */
type Phase = { turn: number; spin: number };

/** An Archimedean spiral of the given radius, centred on the origin. */
function spiralPath(radius: number, turns: number): string {
  const steps = 28;
  const points: string[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const angle = (turns * TAU * i) / steps;
    const r = radius * (0.12 + (0.88 * i) / steps);
    points.push(`${(r * Math.cos(angle)).toFixed(2)} ${(r * Math.sin(angle)).toFixed(2)}`);
  }
  return `M${points.join(" L")}`;
}
const SWIRL_SPIRAL = spiralPath(2.7, 1.6);
const SPOT_SPIRAL = spiralPath(2.4, 1.4);

/**
 * One band, from its undulating top edge down to the bottom; the next band paints over it.
 * The edge is sampled across the visible hemisphere: the point at view angle φ shows
 * longitude φ − turn, so the waves travel with the surface and crowd towards the limbs.
 */
function bandPath(band: Band, turn: number): string {
  const edge: string[] = [];
  for (let i = 0; i <= EDGE_SAMPLES; i += 1) {
    const view = -Math.PI / 2 + (Math.PI * i) / EDGE_SAMPLES;
    const x = CX + R * Math.sin(view);
    const y = band.top + band.wave * Math.sin(band.waves * (view - turn) + band.phase);
    edge.push(`${x.toFixed(2)} ${y.toFixed(2)}`);
  }
  return `M0 ${band.top.toFixed(2)} L${edge.join(" L")} L40 ${band.top.toFixed(2)} V40 H0 Z`;
}

/**
 * Where a feature appears on the sphere: at θ = longitude + turn it sits sin θ across its
 * latitude circle, is squashed horizontally by cos θ, and is hidden behind the planet.
 */
function placement(feature: Feature, turn: number): { transform: string; opacity: number } {
  const theta = feature.longitude + turn;
  const depth = Math.cos(theta);
  const circle = Math.sqrt(Math.max(0, R * R - (feature.y - CY) ** 2));
  const x = CX + circle * Math.sin(theta);
  const squash = Math.max(depth, 0.01) * feature.size;
  return {
    transform: `translate(${x.toFixed(2)} ${String(feature.y)}) scale(${squash.toFixed(3)} ${String(feature.size)})`,
    opacity: Math.min(1, Math.max(0, depth * LIMB_FADE)),
  };
}

/** A swirl turns in its own flattened plane; this is not the planet turning. */
function spinTransform(feature: Feature, spin: number, flatten: number): string {
  const degrees = ((feature.spin * spin * 180) / Math.PI) % 360;
  return `scale(1 ${String(flatten)}) rotate(${degrees.toFixed(1)})`;
}

const SWIRL_FLATTEN = 0.62;
const SPOT_FLATTEN = 0.55;

/** Element handles the animation loop writes to; React renders them once. */
type Parts = {
  bands: (SVGPathElement | null)[];
  features: (SVGGElement | null)[];
  spins: (SVGGElement | null)[];
};
/** Swirls first, then the spot: the order of `Parts.features` and `Parts.spins`. */
const FEATURES: readonly Feature[] = [...SWIRLS, SPOT];

function paint(parts: Parts, phase: Phase): void {
  BANDS.forEach((band, index) => {
    parts.bands[index]?.setAttribute("d", bandPath(band, phase.turn));
  });
  FEATURES.forEach((feature, index) => {
    const { transform, opacity } = placement(feature, phase.turn);
    parts.features[index]?.setAttribute("transform", transform);
    parts.features[index]?.setAttribute("opacity", opacity.toFixed(3));
    const flatten = feature === SPOT ? SPOT_FLATTEN : SWIRL_FLATTEN;
    parts.spins[index]?.setAttribute("transform", spinTransform(feature, phase.spin, flatten));
  });
}

/** Turns the planet each frame; the speed eases between rest and acting from `mode`. */
function usePlanetMotion(parts: Parts, mode: Mode, still: boolean): void {
  const target = useRef(mode);
  useEffect(() => {
    target.current = mode;
  }, [mode]);
  // Kept across mode changes, so a new speed continues from where the planet is.
  const state = useRef({ turn: 0, spin: 0, pace: mode === "acting" ? 1 : 0 });

  useEffect(() => {
    if (still) return;
    let frame = 0;
    let last: number | undefined;
    const draw = (now: number): void => {
      const seconds = last === undefined ? 0 : Math.min(MAX_FRAME_SECONDS, (now - last) / 1000);
      last = now;
      const motion = state.current;
      const goal = target.current === "acting" ? 1 : 0;
      motion.pace += (goal - motion.pace) * Math.min(1, seconds / SPEED_EASE_SECONDS);
      const rate = (period: Record<Mode, number>): number =>
        TAU / period.rest + (TAU / period.acting - TAU / period.rest) * motion.pace;
      motion.turn = (motion.turn + rate(TURN_SECONDS) * seconds) % TAU;
      motion.spin = (motion.spin + rate(SPIN_SECONDS) * seconds) % TAU;
      paint(parts, motion);
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [parts, still]);
}

/**
 * Jupiter's mark: banded, with swirls and the Great Red Spot, spinning about its vertical
 * axis, slowly at rest and quickly while acting. Decorative; callers carry the label.
 */
export function Planet({ mode, still, size }: { mode: Mode; still: boolean; size: number }) {
  const id = useId();
  const clip = `${id}-clip`;
  const shade = `${id}-shade`;
  const [parts] = useState<Parts>(() => ({ bands: [], features: [], spins: [] }));
  usePlanetMotion(parts, mode, still);
  // The first frame; afterwards the loop owns these attributes and React leaves them alone.
  const start: Phase = { turn: 0, spin: 0 };

  return (
    <svg
      className={still ? "planet is-still" : "planet"}
      viewBox="0 0 40 40"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <clipPath id={clip}>
          <circle cx={CX} cy={CY} r={R} />
        </clipPath>
        <radialGradient id={shade} cx="40%" cy="34%" r="70%">
          <stop offset="0" stopColor="#fff" stopOpacity="0.28" />
          <stop offset="0.55" stopColor="#fff" stopOpacity="0" />
          <stop offset="1" stopColor="#2a1606" stopOpacity="0.45" />
        </radialGradient>
      </defs>
      <g clipPath={`url(#${clip})`}>
        {BANDS.map((band, index) => (
          <path
            key={band.top}
            ref={(element) => {
              parts.bands[index] = element;
            }}
            d={bandPath(band, start.turn)}
            fill={band.color}
          />
        ))}
        {FEATURES.map((feature, index) => {
          const { transform, opacity } = placement(feature, start.turn);
          const isSpot = feature === SPOT;
          return (
            <g
              key={`${String(feature.longitude)}-${String(feature.y)}`}
              ref={(element) => {
                parts.features[index] = element;
              }}
              transform={transform}
              opacity={opacity}
            >
              {isSpot && <ellipse rx="3.7" ry="2.1" fill="#e9c3a0" />}
              {isSpot && <ellipse rx="2.9" ry="1.5" fill="#c4533a" />}
              <g
                ref={(element) => {
                  parts.spins[index] = element;
                }}
                transform={spinTransform(
                  feature,
                  start.spin,
                  isSpot ? SPOT_FLATTEN : SWIRL_FLATTEN,
                )}
              >
                {!isSpot && <circle r="3" fill="#fffaf0" opacity="0.85" />}
                <path
                  d={isSpot ? SPOT_SPIRAL : SWIRL_SPIRAL}
                  fill="none"
                  stroke={isSpot ? "#8e2f1f" : "#a8703f"}
                  strokeWidth={isSpot ? 0.5 : 0.6}
                  strokeLinecap="round"
                />
              </g>
            </g>
          );
        })}
        <circle cx={CX} cy={CY} r={R} fill={`url(#${shade})`} />
      </g>
      {/* A dark edge reads on white and a pale rim on black, so the disc holds on both. */}
      <circle
        cx={CX}
        cy={CY}
        r={R - 0.25}
        fill="none"
        stroke="#3b2412"
        strokeOpacity="0.22"
        strokeWidth="0.5"
      />
      <circle
        cx={CX}
        cy={CY}
        r={R + 0.3}
        fill="none"
        stroke="#fff4e0"
        strokeOpacity="0.35"
        strokeWidth="0.6"
      />
    </svg>
  );
}
