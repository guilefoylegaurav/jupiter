import { screen, type BrowserWindow, type Rectangle } from "electron";

import type { Corner, DragRequest, LayoutRequest, SurfaceSize } from "../ui/models.js";

type Point = { x: number; y: number };
type Extent = { width: number; height: number };

/** These three mirror `.overlay` and `.orb` in the renderer's styles.css. */
const ORB = 56;
const PADDING: Point = { x: 20, y: 24 };
const ORB_EXTENT: Extent = { width: ORB, height: ORB };

/** Window sizes. Compact is symmetrical, so changing corner does not move a resting bubble. */
const SIZES: Record<SurfaceSize, Extent> = {
  compact: { width: ORB + 2 * PADDING.x, height: ORB + 2 * PADDING.y },
  acting: { width: 388, height: ORB + 2 * PADDING.y },
  input: { width: 420, height: 364 },
  expanded: { width: 420, height: 444 },
  review: { width: 420, height: 608 },
  result: { width: 420, height: 608 },
};

/**
 * Owns where the bubble sits, which corner of the window holds it, and the window bounds.
 * Panels grow from the bubble towards the centre of the screen, so opening never moves it.
 */
export class OverlayPlacement {
  private orb: Point;
  private corner: Corner = { x: "right", y: "bottom" };
  private size: SurfaceSize = "compact";
  private extent: Extent = SIZES.compact;
  private latestTransition = -1;
  private drag: { grip: Point; surface: Extent } | null = null;

  constructor(
    private readonly window: BrowserWindow,
    private readonly onCorner: (corner: Corner) => void,
  ) {
    const area = screen.getPrimaryDisplay().workArea;
    this.orb = clampOrb(
      { x: area.x + area.width, y: area.y + area.height },
      ORB_EXTENT,
      this.corner,
      area,
    );
    this.apply(area);
  }

  /** Bounds grow before the renderer morphs and shrink after it. Stale requests are ignored. */
  layout(request: LayoutRequest): void {
    const target = SIZES[request.size];
    if (request.stage === "prepare") {
      if (request.transition < this.latestTransition) return;
      this.latestTransition = request.transition;
      // The surface under the pointer is about to change shape.
      this.drag = null;
      if (this.showsOrb()) this.settleOrb();
      this.size = request.size;
      this.extent = {
        width: Math.max(this.extent.width, target.width),
        height: Math.max(this.extent.height, target.height),
      };
    } else {
      if (request.transition !== this.latestTransition || request.size !== this.size) return;
      this.extent = target;
      if (this.showsOrb() && !this.drag) this.settleOrb();
    }
    this.apply(this.area());
  }

  dragSurface(request: DragRequest): void {
    if (request.stage === "start") {
      const cursor = screen.getCursorScreenPoint();
      this.drag = {
        grip: { x: cursor.x - this.orb.x, y: cursor.y - this.orb.y },
        surface: request.surface,
      };
      return;
    }
    if (!this.drag) return;
    if (request.stage === "move") {
      const cursor = screen.getCursorScreenPoint();
      const { grip, surface } = this.drag;
      const area = screen.getDisplayNearestPoint(cursor).workArea;
      const wanted = { x: cursor.x - grip.x, y: cursor.y - grip.y };
      this.orb = clampOrb(wanted, surface, this.corner, area);
      this.apply(area);
      return;
    }
    this.drag = null;
    if (this.showsOrb()) this.settleOrb();
    this.apply(this.area());
  }

  displayChanged(): void {
    this.drag = null;
    this.settleOrb();
    this.apply(this.area());
  }

  private showsOrb(): boolean {
    return this.size === "compact" || this.size === "acting";
  }

  private area(): Rectangle {
    return screen.getDisplayNearestPoint({ x: this.orb.x + ORB / 2, y: this.orb.y + ORB / 2 })
      .workArea;
  }

  /** Keeps the bubble on screen and opens it towards the roomier side. */
  private settleOrb(): void {
    const area = this.area();
    this.orb = clampOrb(this.orb, ORB_EXTENT, this.corner, area);
    const corner: Corner = {
      x: this.orb.x + ORB / 2 < area.x + area.width / 2 ? "left" : "right",
      y: this.orb.y + ORB / 2 < area.y + area.height / 2 ? "top" : "bottom",
    };
    if (corner.x === this.corner.x && corner.y === this.corner.y) return;
    this.corner = corner;
    this.onCorner(corner);
  }

  private apply(area: Rectangle): void {
    const { orb, corner } = this;
    const top = orb.y - PADDING.y;
    const bottom = orb.y + ORB + PADDING.y;
    const room = corner.y === "top" ? area.y + area.height - top : bottom - area.y;
    const { width } = this.extent;
    const height = Math.min(this.extent.height, room);
    this.window.setBounds({
      width,
      height,
      x: corner.x === "left" ? orb.x - PADDING.x : orb.x + ORB + PADDING.x - width,
      y: corner.y === "top" ? top : bottom - height,
    });
  }
}

/** Nearest bubble position that keeps a surface of this size, held at this corner, in the area. */
function clampOrb(orb: Point, surface: Extent, corner: Corner, area: Rectangle): Point {
  const before = {
    x: corner.x === "right" ? surface.width - ORB : 0,
    y: corner.y === "bottom" ? surface.height - ORB : 0,
  };
  const after = { x: surface.width - before.x, y: surface.height - before.y };
  const clamp = (value: number, min: number, max: number): number =>
    Math.round(Math.max(min, Math.min(value, max)));
  return {
    x: clamp(orb.x, area.x + PADDING.x + before.x, area.x + area.width - PADDING.x - after.x),
    y: clamp(orb.y, area.y + PADDING.y + before.y, area.y + area.height - PADDING.y - after.y),
  };
}
