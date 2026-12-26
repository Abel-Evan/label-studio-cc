import { Component, createRef, forwardRef, Fragment, memo, useEffect, useMemo, useRef, useState } from "react";
import { Group, Layer, Line, Rect, Stage, Image as KonvaImage, Circle } from "react-konva";
import { observer } from "mobx-react";
import { getEnv, getRoot, isAlive } from "mobx-state-tree";

import ImageGrid from "../ImageGrid/ImageGrid";
import ImageTransformer from "../ImageTransformer/ImageTransformer";
import ObjectTag from "../../components/Tags/Object";
import Tree from "../../core/Tree";
import styles from "./ImageView.module.css";
import { errorBuilder } from "../../core/DataValidator/ConfigValidator";
import { chunks, findClosestParent } from "../../utils/utilities";
import Konva from "konva";
import { LoadingOutlined } from "@ant-design/icons";
import { Toolbar } from "../Toolbar/Toolbar";
import { ImageViewProvider } from "./ImageViewContext";
import { CanvasCropTooltipHost } from "./CanvasCropTooltip";
import { InteractiveOverlayHost } from "../../ml-interactive/InteractiveOverlayHost";
import { Hotkey } from "../../core/Hotkey";
import ResizeObserver from "../../utils/resize-observer";
import { ff } from "@humansignal/core";
import { debounce } from "@humansignal/core/lib/utils/debounce";
import Constants from "../../core/Constants";
import { fixRectToFit, mapKonvaBrightness } from "../../utils/image";
import { FF_DEV_1442, FF_LSDV_4930, isFF } from "../../utils/feature-flags";
import { InteractiveActionsBar } from "../../ml-interactive/InteractiveActionsBar";
import { Pagination } from "../../common/Pagination/Pagination";
import { Image } from "./Image";
import { CameraMappingDrawer } from "./CameraMappingDrawer";
import { findRegionAtPoint, ImageRegionContextMenu } from "./RegionCustomMenu";

Konva.showWarnings = false;

const hotkeys = Hotkey("Image");
const imgDefaultProps = { crossOrigin: "anonymous" };

// 图片标注数据的复制剪贴板（模块级，切换任务/图片后仍可粘贴）
let regionClipboard = null;

const collectRegionBounds = (regions) => {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const add = (x, y) => {
    if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  };

  for (const r of regions) {
    if (Array.isArray(r.points)) {
      for (const p of r.points) {
        if (Array.isArray(p)) add(p[0], p[1]);
        else if (p && typeof p.x === "number") add(p.x, p.y);
      }
    } else if (typeof r.x === "number" && typeof r.y === "number") {
      if (typeof r.width === "number" && typeof r.height === "number") {
        add(r.x, r.y);
        add(r.x + r.width, r.y + r.height);
      } else if (typeof r.radiusX === "number" && typeof r.radiusY === "number") {
        add(r.x - r.radiusX, r.y - r.radiusY);
        add(r.x + r.radiusX, r.y + r.radiusY);
      } else {
        add(r.x, r.y);
      }
    }
  }

  return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
};

const actionButtonStyle = (active = false, disabled = false) => ({
  padding: "4px 10px",
  fontSize: 12,
  lineHeight: "18px",
  borderRadius: 4,
  border: "1px solid #d9d9d9",
  background: active ? "#1890ff" : "rgba(255,255,255,0.92)",
  color: active ? "#fff" : "#333",
  cursor: disabled ? "not-allowed" : "pointer",
  opacity: disabled ? 0.5 : 1,
  boxShadow: "0 1px 3px rgba(0,0,0,0.15)",
  whiteSpace: "nowrap",
});

export const splitRegions = (regions) => {
  const brushRegions = [];
  const shapeRegions = [];
  const bitmaskRegions = [];
  const vectorRegions = [];

  for (const region of regions) {
    switch (region.type) {
      case "brushregion":
        brushRegions.push(region);
        break;
      case "bitmaskregion":
        bitmaskRegions.push(region);
        break;
      default:
        shapeRegions.push(region);
        break;
    }
  }

  return {
    brushRegions,
    bitmaskRegions,
    vectorRegions,
    shapeRegions,
  };
};

const Region = observer(({ region, showSelected = false }) => {
  return Tree.renderItem(region, region.annotation, true);
});

const RegionsLayer = observer(({ regions, name, useLayers, showSelected = false, smoothing = true }) => {
  if (useLayers === false) {
    return regions.map((el) => <Region key={`region-${el.id}`} region={el} showSelected={showSelected} />);
  }

  // Brush regions with eraser touches need their own Layer so that
  // destination-out compositing doesn't bleed into other regions.
  // All other regions share a Layer (cheaper — see FIT-1482).
  //
  // To prevent blinking when adding the first eraser stroke: if a region is
  // currently being drawn (isDrawing), we keep it in the shared layer even if
  // it has eraser touches. It will move to an isolated layer on the next render
  // after drawing completes. This avoids the unmount/remount mid-drawing.
  const shared = [];
  const isolated = [];

  for (const el of regions) {
    const needsIsolation = el.type === "brushregion" && el.hasEraserTouches && !el.isDrawing;
    if (needsIsolation) {
      isolated.push(el);
    } else {
      shared.push(el);
    }
  }

  return (
    <>
      {shared.length > 0 && (
        <Layer name={name} imageSmoothingEnabled={smoothing}>
          {shared.map((el) => (
            <Region key={`region-${el.id}`} region={el} showSelected={showSelected} />
          ))}
        </Layer>
      )}
      {isolated.map((el) => (
        <Layer key={`layer-${el.id}`} name={`eraser-${el.id}`} imageSmoothingEnabled={smoothing}>
          <Region key={`region-${el.id}`} region={el} showSelected={showSelected} />
        </Layer>
      ))}
    </>
  );
});

const Regions = memo(
  ({ regions, useLayers = true, chunkSize = 15, suggestion = false, showSelected = false, smoothing = true }) => {
    return (
      <ImageViewProvider value={{ suggestion }}>
        {(chunkSize ? chunks(regions, chunkSize) : regions).map((chunk, i) => (
          <RegionsLayer
            key={`chunk-${i}`}
            name={`chunk-${i}`}
            regions={chunk}
            useLayers={useLayers}
            showSelected={showSelected}
            smoothing={smoothing}
          />
        ))}
      </ImageViewProvider>
    );
  },
);

const KP_LINK_STROKE_WIDTH = 6;
const KP_LINK_STROKE_COLOR = "#fff";

// P-labeled keypoints around the field center circle. The outline points are used
// to fit an ellipse (the interior center point P51 is dropped by the convex hull).
const ELLIPSE_POINT_LABELS = ["P32", "P48", "P49", "P38", "P39", "P50", "P51", "P52", "P53", "P35", "P54"];
const ELLIPSE_SEGMENTS = 120;

// Ordered P-labeled keypoint groups along field arcs.
const ARC_POINT_GROUPS = [
  ["P34", "P41", "P47", "P37", "P31"],
  ["P33", "P40", "P55", "P36"],
];
const ARC_SEGMENTS = 160;

const convexHull = (points) => {
  if (points.length <= 2) return points;

  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];

  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }

  const upper = [];

  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];

    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }

  lower.pop();
  upper.pop();
  return lower.concat(upper);
};

const solveLinearSystem = (matrix, rhs) => {
  const n = rhs.length;
  const a = matrix.map((row, i) => [...row, rhs[i]]);

  for (let col = 0; col < n; col++) {
    let pivot = col;

    for (let row = col + 1; row < n; row++) {
      if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
    }
    if (Math.abs(a[pivot][col]) < 1e-12) return null;

    [a[col], a[pivot]] = [a[pivot], a[col]];
    const div = a[col][col];

    for (let j = col; j <= n; j++) a[col][j] /= div;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = a[row][col];

      if (factor === 0) continue;
      for (let j = col; j <= n; j++) a[row][j] -= factor * a[col][j];
    }
  }

  return a.map((row) => row[n]);
};

// Least-squares ellipse fit: a*x^2 + b*x*y + c*y^2 + d*x + e*y = 1
// (normalized around the centroid). Returns null if the points don't form an ellipse.
const fitEllipse = (points) => {
  if (points.length < 5) return null;

  const cx = points.reduce((sum, p) => sum + p.x, 0) / points.length;
  const cy = points.reduce((sum, p) => sum + p.y, 0) / points.length;
  let scale = 0;

  for (const p of points) scale = Math.max(scale, Math.hypot(p.x - cx, p.y - cy));
  if (!(scale > 0)) return null;

  const ata = Array.from({ length: 5 }, () => Array(5).fill(0));
  const atb = Array(5).fill(0);

  for (const p of points) {
    const u = (p.x - cx) / scale;
    const v = (p.y - cy) / scale;
    const row = [u * u, u * v, v * v, u, v];

    for (let i = 0; i < 5; i++) {
      atb[i] += row[i];
      for (let j = 0; j < 5; j++) ata[i][j] += row[i] * row[j];
    }
  }

  const sol = solveLinearSystem(ata, atb);

  if (!sol) return null;
  const [a, b, c, d, e] = sol;
  const det = 4 * a * c - b * b;

  // conic must be an ellipse (positive definite quadratic form)
  if (!(a > 0) || !(det > 1e-12)) return null;

  const x0 = (b * e - 2 * c * d) / det;
  const y0 = (b * d - 2 * a * e) / det;
  const k = 1 - (d * x0 + e * y0) / 2;
  const b2 = b / 2;
  const disc = Math.hypot(a - c, 2 * b2);
  const l1 = (a + c + disc) / 2;
  const l2 = (a + c - disc) / 2;
  const r1sq = k / l1;
  const r2sq = k / l2;

  if (!(l1 > 0) || !(l2 > 0) || !(r1sq > 0) || !(r2sq > 0)) return null;

  const r1 = Math.sqrt(r1sq);
  const r2 = Math.sqrt(r2sq);

  if (!Number.isFinite(r1) || !Number.isFinite(r2) || Math.max(r1, r2) > 10) return null;

  let e1;

  if (Math.abs(b2) > 1e-12) {
    const len = Math.hypot(b2, l1 - a);

    e1 = len > 1e-12 ? { x: b2 / len, y: (l1 - a) / len } : { x: 1, y: 0 };
  } else {
    e1 = a >= c ? { x: 1, y: 0 } : { x: 0, y: 1 };
  }

  return {
    cx: cx + x0 * scale,
    cy: cy + y0 * scale,
    rx: r1 * scale,
    ry: r2 * scale,
    axis: e1,
  };
};

const sampleEllipse = ({ cx, cy, rx, ry, axis }) => {
  const points = [];

  for (let i = 0; i < ELLIPSE_SEGMENTS; i++) {
    const t = (i / ELLIPSE_SEGMENTS) * Math.PI * 2;
    const a = Math.cos(t) * rx;
    const b = Math.sin(t) * ry;

    points.push(cx + a * axis.x - b * axis.y, cy + a * axis.y + b * axis.x);
  }

  return points;
};

// Axis-aligned ellipse fit (fewer DOF than a general conic, so 5 noisy points
// still yield a stable ellipse instead of an untraceable hyperbola).
// Equation: a*x^2 + c*y^2 + d*x + e*y = 1 in centroid-normalized coords.
const fitAxisAlignedEllipse = (points) => {
  if (points.length < 4) return null;

  const cx = points.reduce((sum, p) => sum + p.x, 0) / points.length;
  const cy = points.reduce((sum, p) => sum + p.y, 0) / points.length;
  let scale = 0;

  for (const p of points) scale = Math.max(scale, Math.hypot(p.x - cx, p.y - cy));
  if (!(scale > 0)) return null;

  const ata = Array.from({ length: 4 }, () => Array(4).fill(0));
  const atb = Array(4).fill(0);

  for (const p of points) {
    const u = (p.x - cx) / scale;
    const v = (p.y - cy) / scale;
    const row = [u * u, v * v, u, v];

    for (let i = 0; i < 4; i++) {
      atb[i] += row[i];
      for (let j = 0; j < 4; j++) ata[i][j] += row[i] * row[j];
    }
  }

  const sol = solveLinearSystem(ata, atb);

  if (!sol) return null;
  const [a, c, d, e] = sol;

  if (!(a > 0) || !(c > 0)) return null;

  const x0 = -d / (2 * a);
  const y0 = -e / (2 * c);
  const k = 1 + a * x0 * x0 + c * y0 * y0;
  const rx = Math.sqrt(k / a) * scale;
  const ry = Math.sqrt(k / c) * scale;

  if (!Number.isFinite(rx) || !Number.isFinite(ry) || Math.max(rx, ry) > scale * 100) return null;

  return { cx: cx + x0 * scale, cy: cy + y0 * scale, rx, ry, axis: { x: 1, y: 0 } };
};

// Sample the ellipse arc from the first to the last point, following the ordered
// intermediate points (angles unwrapped so the arc doesn't take the long way around).
const sampleEllipseArc = (ellipse, points, segments) => {
  const { cx, cy, rx, ry } = ellipse;
  const axis = ellipse.axis ?? { x: 1, y: 0 };
  const ex = axis.x;
  const ey = axis.y;
  const angleOf = (p) => {
    const dx = p.x - cx;
    const dy = p.y - cy;

    return Math.atan2((-dx * ey + dy * ex) / ry, (dx * ex + dy * ey) / rx);
  };
  const angles = points.map(angleOf);
  const unwrapped = [angles[0]];

  for (let i = 1; i < angles.length; i++) {
    let angle = angles[i];

    while (angle - unwrapped[i - 1] > Math.PI) angle -= Math.PI * 2;
    while (angle - unwrapped[i - 1] < -Math.PI) angle += Math.PI * 2;
    unwrapped.push(angle);
  }

  const start = unwrapped[0];
  const end = unwrapped[unwrapped.length - 1];
  const result = [];

  for (let i = 0; i < segments; i++) {
    const t = start + ((end - start) * i) / (segments - 1);
    const a = Math.cos(t) * rx;
    const b = Math.sin(t) * ry;

    result.push(cx + a * ex - b * ey, cy + a * ey + b * ex);
  }

  return result;
};

// Fallback smooth curve through ordered points (centripetal Catmull-Rom).
const sampleSpline = (points, perSpan = 24) => {
  if (points.length < 2) return [];
  if (points.length === 2) return points.flatMap((p) => [p.x, p.y]);

  const pad = (a, b) => ({ x: 2 * a.x - b.x, y: 2 * a.y - b.y });
  const ext = [pad(points[0], points[1]), ...points, pad(points[points.length - 1], points[points.length - 2])];
  const knot = (a, b) => Math.max(Math.hypot(b.x - a.x, b.y - a.y), 1e-6) ** 0.5;
  const lerp = (a, b, ta, tb, t) => ({
    x: a.x + ((b.x - a.x) * (t - ta)) / (tb - ta),
    y: a.y + ((b.y - a.y) * (t - ta)) / (tb - ta),
  });
  const result = [];

  for (let i = 1; i < ext.length - 2; i++) {
    const p0 = ext[i - 1];
    const p1 = ext[i];
    const p2 = ext[i + 1];
    const p3 = ext[i + 2];
    const t0 = 0;
    const t1 = t0 + knot(p0, p1);
    const t2 = t1 + knot(p1, p2);
    const t3 = t2 + knot(p2, p3);

    for (let k = 0; k < perSpan; k++) {
      const t = t1 + ((t2 - t1) * k) / perSpan;
      const a1 = lerp(p0, p1, t0, t1, t);
      const a2 = lerp(p1, p2, t1, t2, t);
      const a3 = lerp(p2, p3, t2, t3, t);
      const b1 = lerp(a1, a2, t0, t2, t);
      const b2 = lerp(a2, a3, t1, t3, t);
      const c = lerp(b1, b2, t1, t2, t);

      result.push(c.x, c.y);
    }
  }

  const last = points[points.length - 1];

  result.push(last.x, last.y);
  return result;
};

// Draw a connecting polyline between L-prefixed keypoints that share the same
// prefix before "_" (e.g. L0_a -> L0_b -> ... -> L0_e), ordered by suffix. The line
// is white with a constant visual width. Rendered in the same canvas coordinate
// space as the regions (the Stage applies zoom uniformly).
// The polyline is grabbable: holding it and moving the pointer translates every
// point of the group by the same delta, so the whole line moves as a rigid shape.
// Regions are the single source of truth while dragging (no Konva node offset),
// so the line and its points can never render out of sync or flash back.
const KeyPointLinks = observer(({ item }) => {
  const dragRef = useRef(null);

  // drop window listeners if the view unmounts mid-drag
  useEffect(() => () => dragRef.current?.cleanup?.(), []);

  if (!isAlive(item) || !item.regs?.length) return null;

  const groups = new Map();

  for (const region of item.regs) {
    if (region.type !== "keypointregion" || region.hidden || region.isDrawing) continue;
    const label = region.labeling?.mainValue?.[0];
    if (typeof label !== "string" || !label.startsWith("L") || !label.includes("_")) continue;
    const prefix = label.split("_")[0];
    if (!groups.has(prefix)) groups.set(prefix, []);
    groups.get(prefix).push({ region, suffix: label.slice(prefix.length + 1) });
  }

  const lines = [];
  const interactive = !item.getSkipInteractions();

  // pointer position in canvas coords, undoing the stage zoom/pan transform
  const pointerToCanvas = (ev) => {
    const container = item.stageRef?.container?.();
    const source = ev.touches?.[0] ?? ev;

    if (!container || source.clientX === undefined) return null;

    const rect = container.getBoundingClientRect();
    const [x, y] = item.fixZoomedCoords([source.clientX - rect.left, source.clientY - rect.top]);

    return { x, y };
  };

  for (const [prefix, pts] of groups) {
    if (pts.length < 2) continue;
    pts.sort((a, b) => a.suffix.localeCompare(b.suffix));
    if (pts.some(({ region }) => !region.parent)) continue;

    const regions = pts.map(({ region }) => region);
    const points = pts.flatMap(({ region }) => [region.canvasX, region.canvasY]);
    const grabbable = interactive && regions.every((region) => !region.isReadOnly());
    const historyKey = `kp-link-${prefix}`;

    const startDrag = (e) => {
      // don't let the stage start drawing/panning when grabbing the line
      e.cancelBubble = true;
      if (!grabbable || item.getSkipInteractions() || dragRef.current) return;

      const start = pointerToCanvas(e.evt);

      if (!start) return;

      const xs = regions.map((region) => region.x);
      const ys = regions.map((region) => region.y);
      const drag = {
        regions,
        node: e.target,
        startX: start.x,
        startY: start.y,
        minX: Math.min(...xs),
        maxX: Math.max(...xs),
        minY: Math.min(...ys),
        maxY: Math.max(...ys),
        appliedX: 0,
        appliedY: 0,
        cleanup: null,
      };

      const onMove = (ev) => {
        if (dragRef.current !== drag) return;

        const pos = pointerToCanvas(ev);

        if (!pos) return;
        if (ev.cancelable) ev.preventDefault();

        let dx = item.canvasToInternalX(pos.x - drag.startX);
        let dy = item.canvasToInternalY(pos.y - drag.startY);

        // clamp so no point of the group leaves the image
        dx = Math.min(Math.max(dx, -drag.minX), 100 - drag.maxX);
        dy = Math.min(Math.max(dy, -drag.minY), 100 - drag.maxY);

        const stepX = dx - drag.appliedX;
        const stepY = dy - drag.appliedY;

        if (stepX !== 0 || stepY !== 0) {
          for (const region of drag.regions) {
            if (isAlive(region)) region.moveBy(stepX, stepY);
          }
          drag.appliedX = dx;
          drag.appliedY = dy;
        }
      };

      const onUp = () => {
        drag.cleanup?.();
        if (dragRef.current !== drag) return;
        dragRef.current = null;

        regions[0].annotation.history.unfreeze(historyKey);
        for (const region of drag.regions) {
          if (isAlive(region)) region.notifyDrawingFinished();
        }

        // restore the tool cursor unless the pointer still rests on the line
        const stage = item.stageRef;
        const pos = stage?.getPointerPosition?.();
        const over = pos && stage.getIntersection ? stage.getIntersection(pos) : null;

        if (over !== drag.node && isAlive(regions[0])) regions[0].updateCursor();
      };

      drag.cleanup = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        window.removeEventListener("touchmove", onMove);
        window.removeEventListener("touchend", onUp);
        window.removeEventListener("touchcancel", onUp);
      };

      dragRef.current = drag;
      regions[0].annotation.history.freeze(historyKey);

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      window.addEventListener("touchmove", onMove, { passive: false });
      window.addEventListener("touchend", onUp);
      window.addEventListener("touchcancel", onUp);

      if (e.evt.cancelable) e.evt.preventDefault();
    };

    lines.push(
      <Line
        key={`kp-link-${prefix}`}
        points={points}
        stroke={KP_LINK_STROKE_COLOR}
        strokeWidth={KP_LINK_STROKE_WIDTH}
        strokeScaleEnabled={false}
        listening={grabbable}
        // generous grab area, kept roughly constant on screen while zooming
        hitStrokeWidth={Math.max(12 / (item.zoomScale || 1), 6)}
        perfectDrawEnabled={false}
        onMouseDown={startDrag}
        onTouchStart={startDrag}
        onClick={(e) => {
          e.cancelBubble = true;
        }}
        onMouseEnter={(e) => {
          const stage = e.target.getStage();

          if (stage && !dragRef.current) stage.container().style.cursor = "move";
        }}
        onMouseLeave={() => {
          if (!dragRef.current && isAlive(regions[0])) regions[0].updateCursor();
        }}
      />,
    );
  }

  const collectKeypoints = (labels) => {
    const found = new Map();

    for (const region of item.regs) {
      if (region.type !== "keypointregion" || region.hidden || region.isDrawing) continue;
      const label = region.labeling?.mainValue?.[0];

      if (!labels.includes(label) || found.has(label)) continue;
      found.set(label, { x: region.canvasX, y: region.canvasY });
    }

    return labels.flatMap((label) => (found.has(label) ? [found.get(label)] : []));
  };

  // Closed smooth ellipse fitted through the P-labeled outline keypoints
  // around the field center circle; interior points (P51) don't affect the fit.
  const ellipseHull = convexHull(collectKeypoints(ELLIPSE_POINT_LABELS));
  const ellipse = fitEllipse(ellipseHull);
  const ellipsePath = ellipse
    ? sampleEllipse(ellipse)
    : ellipseHull.length >= 3
      ? ellipseHull.flatMap((p) => [p.x, p.y])
      : null;

  if (ellipsePath) {
    lines.push(
      <Line
        key="kp-ellipse"
        points={ellipsePath}
        closed
        stroke={KP_LINK_STROKE_COLOR}
        strokeWidth={KP_LINK_STROKE_WIDTH}
        strokeScaleEnabled={false}
        listening={false}
        perfectDrawEnabled={false}
      />,
    );
  }

  // Open smooth curves along the field arcs through the ordered P keypoints.
  ARC_POINT_GROUPS.forEach((labels, index) => {
    const arcKeypoints = collectKeypoints(labels);
    const arcEllipse = fitEllipse(arcKeypoints) ?? fitAxisAlignedEllipse(arcKeypoints);
    const arcPath = arcEllipse
      ? sampleEllipseArc(arcEllipse, arcKeypoints, ARC_SEGMENTS)
      : arcKeypoints.length >= 2
        ? sampleSpline(arcKeypoints)
        : null;

    if (arcPath) {
      lines.push(
        <Line
          key={`kp-arc-${index}`}
          points={arcPath}
          stroke={KP_LINK_STROKE_COLOR}
          strokeWidth={KP_LINK_STROKE_WIDTH}
          strokeScaleEnabled={false}
          listening={false}
          perfectDrawEnabled={false}
        />,
      );
    }
  });

  if (!lines.length) return null;

  return <Layer name="keypoint-links">{lines}</Layer>;
});

const DrawingRegion = observer(({ item }) => {
  const { drawingRegion } = item;

  if (!drawingRegion) return null;
  if (item.multiImage && item.currentImage !== drawingRegion.item_index) return null;

  const Wrapper = Layer;

  return (
    <Wrapper imageSmoothingEnabled={item.smoothingEnabled}>
      {drawingRegion ? <Region key={"drawing"} region={drawingRegion} /> : drawingRegion}
    </Wrapper>
  );
});

const SELECTION_COLOR = "#40A9FF";
const SELECTION_SECOND_COLOR = "white";
const SELECTION_DASH = [3, 3];

/**
 * Multiple selected regions when transform is unavailable — just a box with anchors
 */
const SelectionBorders = observer(({ item, selectionArea }) => {
  const { selectionBorders: bbox } = selectionArea;

  const points = bbox
    ? [
        {
          x: bbox.left,
          y: bbox.top,
        },
        {
          x: bbox.right,
          y: bbox.top,
        },
        {
          x: bbox.left,
          y: bbox.bottom,
        },
        {
          x: bbox.right,
          y: bbox.bottom,
        },
      ]
    : [];
  const ANCHOR_SIZE = 6 / item.stageScale;

  return (
    <>
      {bbox && (
        <Rect
          name="regions_selection"
          x={bbox.left}
          y={bbox.top}
          width={bbox.right - bbox.left}
          height={bbox.bottom - bbox.top}
          stroke={SELECTION_COLOR}
          strokeWidth={1}
          strokeScaleEnabled={false}
          listening={false}
        />
      )}
      {points.map((point, idx) => {
        return (
          <Rect
            key={idx}
            x={point.x - ANCHOR_SIZE / 2}
            y={point.y - ANCHOR_SIZE / 2}
            width={ANCHOR_SIZE}
            height={ANCHOR_SIZE}
            fill={SELECTION_COLOR}
            stroke={SELECTION_SECOND_COLOR}
            strokeWidth={2}
            strokeScaleEnabled={false}
            listening={false}
          />
        );
      })}
    </>
  );
});

/**
 * Selection area during selection — dashed rect
 */
const SelectionRect = observer(({ item }) => {
  const { x, y, width, height } = item.onCanvasRect;

  const positionProps = {
    x,
    y,
    width,
    height,
    listening: false,
    strokeWidth: 1,
  };

  return (
    <>
      <Rect {...positionProps} stroke={SELECTION_COLOR} dash={SELECTION_DASH} strokeScaleEnabled={false} />
      <Rect
        {...positionProps}
        stroke={SELECTION_SECOND_COLOR}
        dash={SELECTION_DASH}
        dashOffset={SELECTION_DASH[0]}
        strokeScaleEnabled={false}
      />
    </>
  );
});

const TRANSFORMER_BACK_ID = "transformer_back";

const TransformerBack = observer(({ item }) => {
  const { selectedRegionsBBox } = item;
  const singleNodeMode = item.selectedRegions.length === 1;
  const dragStartPointRef = useRef({ x: 0, y: 0 });

  return (
    <Layer>
      {selectedRegionsBBox && !singleNodeMode && (
        <Rect
          id={TRANSFORMER_BACK_ID}
          fill="rgba(0,0,0,0)"
          draggable
          onClick={() => {
            item.annotation.unselectAreas();
          }}
          onMouseOver={(ev) => {
            if (!item.annotation.isLinkingMode) {
              ev.target.getStage().container().style.cursor = Constants.POINTER_CURSOR;
            }
          }}
          onMouseOut={(ev) => {
            ev.target.getStage().container().style.cursor = Constants.DEFAULT_CURSOR;
          }}
          onDragStart={(e) => {
            dragStartPointRef.current = {
              x: item.canvasToInternalX(e.target.getAttr("x")),
              y: item.canvasToInternalY(e.target.getAttr("y")),
            };
          }}
          dragBoundFunc={(pos) => {
            let { x, y } = pos;
            const { top, left, right, bottom } = item.selectedRegionsBBox;
            const { stageHeight, stageWidth } = item;

            const offset = {
              x: dragStartPointRef.current.x - left,
              y: dragStartPointRef.current.y - top,
            };

            x -= offset.x;
            y -= offset.y;

            const bbox = { x, y, width: right - left, height: bottom - top };

            const fixed = fixRectToFit(bbox, stageWidth, stageHeight);

            if (fixed.width !== bbox.width) {
              x += (fixed.width - bbox.width) * (fixed.x !== bbox.x ? -1 : 1);
            }

            if (fixed.height !== bbox.height) {
              y += (fixed.height - bbox.height) * (fixed.y !== bbox.y ? -1 : 1);
            }

            x += offset.x;
            y += offset.y;
            return { x, y };
          }}
        />
      )}
    </Layer>
  );
});

const SelectionLayer = observer(({ item, selectionArea }) => {
  const scale = 1;
  const [isMouseWheelClick, setIsMouseWheelClick] = useState(false);
  const [shift, setShift] = useState(false);
  const isPanTool = item.getToolsManager().findSelectedTool()?.fullName === "ZoomPanTool";

  const dragHandler = (e) => setIsMouseWheelClick(e.buttons === 4);

  const handleKey = (e) => setShift(e.shiftKey);

  useEffect(() => {
    window.addEventListener("keydown", handleKey);
    window.addEventListener("keyup", handleKey);
    window.addEventListener("mousedown", dragHandler);
    window.addEventListener("mouseup", dragHandler);
    return () => {
      window.removeEventListener("keydown", handleKey);
      window.removeEventListener("keyup", handleKey);
      window.removeEventListener("mousedown", dragHandler);
      window.removeEventListener("mouseup", dragHandler);
    };
  }, []);

  const disableTransform = item.zoomScale > 1 && (shift || isPanTool || isMouseWheelClick);

  let supportsTransform = true;
  let supportsRotate = true;
  let supportsScale = true;

  item.selectedRegions?.forEach((shape) => {
    supportsTransform = supportsTransform && shape.supportsTransform === true;
    supportsRotate = supportsRotate && shape.canRotate === true;
    supportsScale = supportsScale && true;
  });

  supportsTransform =
    supportsTransform &&
    (item.selectedRegions.length > 1 ||
      ((item.useTransformer || item.selectedShape?.preferTransformer) && item.selectedShape?.useTransformer));

  return (
    <Layer scaleX={scale} scaleY={scale}>
      {selectionArea.isActive ? (
        <SelectionRect item={selectionArea} />
      ) : !supportsTransform && item.selectedRegions.length > 1 ? (
        <SelectionBorders item={item} selectionArea={selectionArea} />
      ) : null}
      <ImageTransformer
        item={item}
        rotateEnabled={supportsRotate}
        supportsTransform={!disableTransform && supportsTransform}
        supportsScale={supportsScale}
        selectedShapes={item.selectedRegions}
        singleNodeMode={item.selectedRegions.length === 1}
        useSingleNodeRotation={item.selectedRegions.length === 1 && supportsRotate}
        draggableBackgroundSelector={`#${TRANSFORMER_BACK_ID}`}
      />
    </Layer>
  );
});

/**
 * Previously regions rerendered on window resize because of size recalculations,
 * but now they are rerendered just by mistake because of unmemoized `splitRegions` in main render.
 * This is temporary solution to pass in relevant props changed on window resize.
 */
const Selection = observer(({ item, ...triggeredOnResize }) => {
  const { selectionArea } = item;

  // Separate selected brush regions with erasers into their own layers
  // to prevent destination-out bleeding when multiple regions are selected
  const selectedBrushesWithErasers = item.selectedRegions.filter((r) => r.type === "brushregion" && r.hasEraserTouches);
  const currentEraserIds = selectedBrushesWithErasers.map((r) => r.cleanId);

  // Eraser layers must outlive the Portal that moves region nodes into them.
  // When a region is deselected, the Portal needs one render cycle to move
  // the Konva nodes back; if the layer is unmounted in the same commit,
  // its children (the portaled nodes) are destroyed and the region disappears.
  // Merging previous IDs keeps the layer alive for that extra cycle.
  const prevEraserIdsRef = useRef([]);
  const eraserLayerIds = [...new Set([...prevEraserIdsRef.current, ...currentEraserIds])];
  prevEraserIdsRef.current = currentEraserIds;

  return (
    <>
      {/* Shared layer for selected regions without erasers */}
      <Layer name="selection-regions-layer" />
      {/* Separate layers for each selected brush region with eraser */}
      {eraserLayerIds.map((cleanId) => (
        <Layer key={`layer-${cleanId}`} name={`selected-eraser-${cleanId}`} />
      ))}
      <SelectionLayer item={item} selectionArea={selectionArea} />
    </>
  );
});

const Crosshair = memo(
  forwardRef(({ width, height }, ref) => {
    const [pointsV, setPointsV] = useState([50, 0, 50, height]);
    const [pointsH, setPointsH] = useState([0, 100, width, 100]);
    const [x, setX] = useState(100);
    const [y, setY] = useState(50);

    const [visible, setVisible] = useState(false);
    const strokeWidth = 1;
    const dashStyle = [3, 3];
    const enableStrokeScale = false;

    if (ref) {
      ref.current = {
        updatePointer(newX, newY) {
          if (newX !== x) {
            setX(newX);
            setPointsV([newX, 0, newX, height]);
          }

          if (newY !== y) {
            setY(newY);
            setPointsH([0, newY, width, newY]);
          }
        },
        updateVisibility(visibility) {
          setVisible(visibility);
        },
      };
    }

    return (
      <Layer name="crosshair" listening={false} opacity={visible ? 0.6 : 0}>
        <Group>
          <Line
            name="v-white"
            points={pointsH}
            stroke="#fff"
            strokeWidth={strokeWidth}
            strokeScaleEnabled={enableStrokeScale}
          />
          <Line
            name="v-black"
            points={pointsH}
            stroke="#000"
            strokeWidth={strokeWidth}
            dash={dashStyle}
            strokeScaleEnabled={enableStrokeScale}
          />
        </Group>
        <Group>
          <Line
            name="h-white"
            points={pointsV}
            stroke="#fff"
            strokeWidth={strokeWidth}
            strokeScaleEnabled={enableStrokeScale}
          />
          <Line
            name="h-black"
            points={pointsV}
            stroke="#000"
            strokeWidth={strokeWidth}
            dash={dashStyle}
            strokeScaleEnabled={enableStrokeScale}
          />
        </Group>
      </Layer>
    );
  }),
);

const PixelGridLayer = observer(({ item }) => {
  const ZOOM_THRESHOLD = 20;

  const visible = item.zoomScale > ZOOM_THRESHOLD;
  const { naturalWidth, naturalHeight } = item.currentImageEntity ?? {};
  const { stageWidth, stageHeight } = item;
  const _imageSmallerThanStage = naturalWidth < stageWidth || naturalHeight < stageHeight;

  const step = item.stageZoom; // image pixel

  const { verticalPoints, horizontalPoints } = useMemo(() => {
    const vPts = [];
    const hPts = [];

    // Grid starts from image origin (0, 0)
    for (let x = 0; x <= stageWidth; x += step) {
      vPts.push(x, 0, x, stageHeight, x, 0);
    }

    for (let y = 0; y <= stageHeight; y += step) {
      hPts.push(0, y, stageWidth, y, 0, y);
    }

    return { verticalPoints: vPts, horizontalPoints: hPts };
  }, [stageWidth, stageHeight]);

  return (
    <Layer listening={false} visible={visible}>
      <Line
        points={verticalPoints}
        stroke="white"
        strokeWidth={1}
        strokeScaleEnabled={false}
        perfectDrawEnabled={false}
        opacity={0.2}
        listening={false}
        visible={visible}
      />
      <Line
        points={horizontalPoints}
        stroke="white"
        strokeWidth={1}
        strokeScaleEnabled={false}
        perfectDrawEnabled={false}
        opacity={0.2}
        listening={false}
        visible={visible}
      />
    </Layer>
  );
});

/**
 * Component that creates an overlay on top
 * of the image to support Magic Wand tool
 */
const CanvasOverlay = observer(({ item }) => {
  return (
    <canvas
      className={styles.overlay}
      ref={(ref) => {
        item.setOverlayRef(ref);
      }}
      style={item.imageTransform}
    />
  );
});

/**
 * 读取某个区域当前的 per-region number，并返回“命中的是哪个项”。
 * 只认 number / text 实际有值的结果项：本 fork 把号码存成 textarea 的 value.text
 * 或 value.number；而 rectanglelabels 等标签项的 mainValue 是标签名（如 goalkeeperA），
 * 不能靠“有没有坐标”来排除，必须正向判定取值（MST 的 value 恒声明全部键，键存在不代表有值）。
 * 关键：写回时必须用这里拿到的 fromName/type/key 定位同一个项，
 * 否则“读一个填、写另一个”，表现为“提交成功但刷新后旧值不变”。
 */
const regionNumberInfo = (region) => {
  const regionId = region?.cleanId ?? region?.id ?? null;

  for (const r of region?.results ?? []) {
    const v = r?.value;

    if (!v) continue;
    // MST 的 value 声明了全部 resultValues 键（number/text 恒存在但可能为 undefined），
    // 不能用 `"number" in v` 判号码项：text 形态的号码会被 number 的空值抢先 continue 漏掉，
    // 表现为读到的实时号码恒为空。改为按实际取值判定：number 有值优先，否则取 text。
    const numRaw = Array.isArray(v.number) ? v.number[0] : v.number;
    const textRaw = Array.isArray(v.text) ? v.text[0] : v.text;
    const key = numRaw != null && numRaw !== "" ? "number" : textRaw != null && textRaw !== "" ? "text" : null;

    if (!key) continue;
    const raw = key === "number" ? numRaw : textRaw;

    return {
      value: String(raw),
      key, // 号码存在哪个键（写回时保持同一个键）
      fromName: r?.from_name?.name ?? null, // 控件名——读写必须同一个
      type: r?.type ?? null, // 结果类型（textarea / number 等）
      toName: r?.to_name?.name ?? null,
      regionId,
    };
  }
  return { value: "", key: null, fromName: null, type: null, toName: null, regionId };
};

export default observer(
  class ImageView extends Component {
    // stored position of canvas before creating region
    canvasX;
    canvasY;
    lastOffsetWidth = -1;
    lastOffsetHeight = -1;
    state = {
      imgStyle: {},
      pointer: [0, 0],
      regionMenu: null,
      cameraMapping: null,
      // 当前项目的机位映射分组键；空 = 该项目禁用机位映射
      cameraMappingKey: "",
      moveAllEnabled: false,
      clipboardCount: regionClipboard?.results?.length ?? 0,
    };

    imageRef = createRef();
    crosshairRef = createRef();
    handleDeferredMouseDown = null;
    deferredClickTimeout = [];
    skipNextMouseDown = false;
    skipNextClick = false;
    skipNextMouseUp = false;
    mouseDownPoint = null;
    mouseDown = false;

    constructor(props) {
      super(props);

      if (typeof props.item.smoothingEnabled === "boolean")
        props.store.settings.setSmoothing(props.item.smoothingEnabled);
    }

    /**
     * Custom right-click menu (fork feature, purely additive):
     * inside any annotation region -> show our menu instead of the native one;
     * anywhere else -> leave the default browser behavior untouched.
     */
    // A right-click must never toggle region selection. Konva synthesizes its internal
    // `pointerclick` (which drives Region._selectArea's select/unselect toggle) directly
    // from the `pointerup`/`mouseup` it handles on the stage content, regardless of button.
    // We stop those right-button events at the document capture phase — before they reach
    // the stage — so the toggle never runs, and then apply the selection we actually want
    // ourselves in handleContextMenu. (Right-drag is unused, so swallowing it is safe.)
    blockRightClickOnCanvas = (e) => {
      if (e.button !== 2) return;
      const container = this.props.item.stageRef?.container();

      if (container?.contains(e.target)) e.stopPropagation();
    };

    handleContextMenu = (e) => {
      const { item } = this.props;
      const region = findRegionAtPoint(item, e.clientX, e.clientY);

      if (!region || !this.isCameraMappingEnabled()) {
        if (this.state.regionMenu) this.setState({ regionMenu: null });
        return;
      }

      e.preventDefault();
      e.stopPropagation();
      // the native click that would have selected an unselected region was just blocked,
      // so select it here; an already-selected region is left untouched (no toggle-off)
      if (!region.selected) item.annotation?.selectArea(region);
      // anchor element: lets the menu compensate for the scrollIntoView that region
      // selection triggers on `.lsf-main-content` (see RegionCustomMenu)
      const anchor = item.stageRef?.container() ?? null;

      this.setState({ regionMenu: { x: e.clientX, y: e.clientY, region, anchor } });
    };

    closeRegionMenu = () => this.setState({ regionMenu: null });

    handleCameraMapping = (menu) => {
      const { store } = this.props;
      const region = menu?.region;

      this.closeRegionMenu();
      if (!region || !this.isCameraMappingEnabled()) return;
      // labeling page URLs are always /projects/<id>/data/... (see data_manager/urls.py)
      const projectId = window.location.pathname.match(/\/projects\/(\d+)/)?.[1] ?? null;
      const numberInfo = regionNumberInfo(region);

      this.setState({
        cameraMapping: {
          projectId,
          // the task currently shown IS the frame image in this fork
          taskId: store?.task?.id ?? null,
          region: {
            // cleanId = result 里真实存储的 id；region.id 带 "#<annotation 内部 id>" 后缀，
            // 拿带后缀的 id 去匹配 annotations[].result[].id 永远匹配不上
            id: region.cleanId ?? region.id,
            // 编辑器正在渲染的那条注解的 pk：抽屉据此定位写入目标，
            // 而不是去“猜”任务上的第一条注解（预测副本未提交时为空）
            annotationId: region.annotation?.pk ?? null,
            // 该区域当前的实时号码，以及“号码存在哪个项上”（fromName/type/key）；
            // 抽屉写回时必须销定到同一个项，否则会出现“读一个、写另一个”
            numberInfo,
            number: numberInfo.value,
            labelName: region.labelName ?? null,
            // [x, y, w, h] in relative (0..1) image coords, when the region exposes it
            bbox: region.bbox ? [...region.bbox] : null,
            // left/top/right/bottom in 0..100 percent coords (same space the hit-test uses)
            bboxCoords: region.bboxCoords ? { ...region.bboxCoords } : null,
            // 无感刷新回调：当前项目提交成功后，抽屉回调此函数，
            // 只更新被选中的这个活体区域的号码（不整页重载）。
            // 传入的是菜单里的活体 region（非快照），因此直接写 mobx 即可响应式刷新。
            applyLiveNumber: (newStr) => this.applyLiveRegionNumber(region, numberInfo.fromName, newStr),
          },
        },
      });
    };

    /**
     * 机位映射提交后只刷新被选中的那个区域：在内存里定位该区域的号码结果项，
     * 调用 Result.updateNumberValue 写回 number 标量（+ text 数组），mobx 自动重渲染
     * 画布标签与 Number 控件。定位优先级与 regionNumberInfo 一致：
     * 先按控件名 fromName 销定，再退回“带 number/text 键”的正向判定。
     */
    applyLiveRegionNumber = (region, fromName, newStr) => {
      if (!region || !isAlive(region)) return;

      const results = region.results ?? [];
      const byName = fromName ? results.find((r) => r?.from_name?.name === fromName) : null;
      // 注意：MST 的 value 对象会声明全部 resultValues 键（包括 number/text 为 undefined），
      // 不能用 `"number" in v` 来区分号码项（否则几何项也会命中），
      // 改按控件类型 number 定位，与 perRegionNumber 工具保持一致。
      const target = byName ?? results.find((r) => r?.from_name?.type === "number");

      target?.updateNumberValue?.(newStr);
    };

    closeCameraMapping = () => this.setState({ cameraMapping: null });

    handleOnClick = (e) => {
      const { item } = this.props;

      if (isFF(FF_DEV_1442)) {
        this.handleDeferredMouseDown?.(true);
      }
      if (this.skipNextClick) {
        this.skipNextClick = false;
        return;
      }

      const evt = e.evt || e;
      const { offsetX: x, offsetY: y } = evt;

      if (isFF(FF_LSDV_4930)) {
        // Konva can trigger click even on simple mouseup
        // You can try drag and drop interaction here https://konvajs.org/docs/events/Stage_Events.html and check the console
        // So here is false trigger preventing
        if (
          !this.mouseDownPoint ||
          Math.abs(this.mouseDownPoint.x - x) > 0.01 ||
          Math.abs(this.mouseDownPoint.y - y) > 0.01
        ) {
          this.mouseDownPoint = null;
          return;
        }
      }

      // We can only handle Bitmask selection here because the way it works -- it overlays an
      // entire stage with a single image that is not click-through, and there is no particular
      // shape we can click on. Here we're relying on cursor position and non-transparent pixels
      // of the mask to detect cursor-region collision.
      const allowedHoverTypes = /bitmask|vector/i;
      const _hasSelected = item.selectedRegions.some((r) => r.type.match(allowedHoverTypes) !== null);
      const tool = item.getToolsManager().findSelectedTool();
      const _isAllowedTool = Boolean(tool?.toolName?.match?.(allowedHoverTypes));

      const hoveredRegion = item.regs.find((reg) => {
        if (reg.selected || tool?.mode === "drawing") return false;

        return reg.isHovered?.() ?? false;
      });

      if (hoveredRegion && !evt.defaultPrevented) {
        tool?.disable();
        hoveredRegion.onClickRegion(e);
        tool?.enable();
        return;
      }
      return item.event("click", evt, x, y);
    };

    resetDeferredClickTimeout = () => {
      if (this.deferredClickTimeout.length > 0) {
        this.deferredClickTimeout = this.deferredClickTimeout.filter((timeout) => {
          clearTimeout(timeout);
          return false;
        });
      }
    };

    handleDeferredClick = (handleDeferredMouseDownCallback, handleDeselection, eligibleToDeselect = false) => {
      this.handleDeferredMouseDown = (wasClicked) => {
        if (wasClicked && eligibleToDeselect) {
          handleDeselection();
        }
        handleDeferredMouseDownCallback();
        // mousedown should be called only once especially if it is called from mousemove interaction.
        this.handleDeferredMouseDown = null;
      };
      this.resetDeferredClickTimeout();
      this.deferredClickTimeout.push(
        setTimeout(
          () => {
            this.handleDeferredMouseDown?.(false);
          },
          this.props.item.annotation.isDrawing ? 0 : 100,
        ),
      );
    };

    handleMouseDown = (e) => {
      this.mouseDown = true;
      const { item } = this.props;
      const isPanTool = item.getToolsManager().findSelectedTool()?.fullName === "ZoomPanTool";
      const isMoveTool = item.getToolsManager().findSelectedTool()?.fullName === "MoveTool";

      this.skipNextMouseDown = this.skipNextMouseUp = this.skipNextClick = false;
      if (isFF(FF_LSDV_4930)) {
        this.mouseDownPoint = { x: e.evt.offsetX, y: e.evt.offsetY };
      }

      item.updateSkipInteractions(e);

      const p = e.target.getParent();

      if (item.annotation.isReadOnly() && !isPanTool) return;
      if (p && p.className === "Transformer") return;

      const handleMouseDown = () => {
        if (e.evt.button === 1) {
          // prevent middle click from scrolling page
          e.evt.preventDefault();
        }

        const isRightElementToCatchToolInteractions = (el) => {
          // Bitmask is like Brush, so treat it the same
          // The only difference is that Bitmask doesn't have a group inside
          if (el.nodeType === "Layer" && !isMoveTool && el.attrs?.name === "bitmask") {
            return true;
          }

          // It could be ruler ot segmentation
          if (el.nodeType === "Group") {
            if (el?.attrs?.name === "ruler") {
              return true;
            }
            // segmentation is specific for Brushes
            // but click interaction on the region covers the case of the same MoveTool interaction here,
            // so it should ignore move tool interaction to prevent conflicts
            if (!isMoveTool && el?.attrs?.name === "segmentation") {
              return true;
            }
          }
          return false;
        };

        if (
          // create regions over another regions with Cmd/Ctrl pressed
          item.getSkipInteractions() ||
          e.target === item.stageRef ||
          findClosestParent(e.target, isRightElementToCatchToolInteractions)
        ) {
          window.addEventListener("mousemove", this.handleGlobalMouseMove);
          window.addEventListener("mouseup", this.handleGlobalMouseUp);
          const { offsetX: x, offsetY: y } = e.evt;
          // store the canvas coords for calculations in further events
          const { left, top } = item.containerRef.getBoundingClientRect();

          this.canvasX = left;
          this.canvasY = top;
          if (this.skipNextMouseDown) {
            this.skipNextMouseDown = false;
            return true;
          }
          item.event("mousedown", e, x, y);

          return true;
        }
      };

      const selectedTool = item.getToolsManager().findSelectedTool();
      const eligibleToolForDeselect = [
        undefined,
        "EllipseTool",
        "EllipseTool-dynamic",
        "RectangleTool",
        "RectangleTool-dynamic",
        "PolygonTool",
        "PolygonTool-dynamic",
        "Rectangle3PointTool",
        "Rectangle3PointTool-dynamic",
      ].includes(selectedTool?.fullName);

      if (isFF(FF_DEV_1442) && eligibleToolForDeselect) {
        const targetIsCanvas = e.target === item.stageRef;
        const annotationHasSelectedRegions = item.annotation.selectedRegions.length > 0;
        const eligibleToDeselect = targetIsCanvas && annotationHasSelectedRegions;

        const handleDeselection = () => {
          item.annotation.unselectAll();
          this.skipNextMouseDown = true;
          this.skipNextMouseUp = true;
          this.skipNextClick = true;
        };

        this.handleDeferredClick(handleMouseDown, handleDeselection, eligibleToDeselect);
        return;
      }

      const result = handleMouseDown();

      if (result) return result;

      return true;
    };

    /**
     * Mouse up outside the canvas
     */
    handleGlobalMouseUp = (e) => {
      window.removeEventListener("mousemove", this.handleGlobalMouseMove);
      window.removeEventListener("mouseup", this.handleGlobalMouseUp);

      if (e.target && e.target.tagName === "CANVAS") return;

      const { item } = this.props;
      const { clientX: x, clientY: y } = e;

      item.freezeHistory();

      return this.triggerMouseUp(e, x - this.canvasX, y - this.canvasY);
    };

    handleGlobalMouseMove = (e) => {
      if (e.target && e.target.tagName === "CANVAS") return;

      const { item } = this.props;
      const { clientX: x, clientY: y } = e;

      return item.event("mousemove", e, x - this.canvasX, y - this.canvasY);
    };

    /**
     * Mouse up on Stage
     */
    handleMouseUp = (e) => {
      this.mouseDown = false;
      const { item } = this.props;

      if (isFF(FF_DEV_1442)) {
        this.resetDeferredClickTimeout();
      }

      item.freezeHistory();

      return this.triggerMouseUp(e, e.evt.offsetX, e.evt.offsetY);
    };

    triggerMouseUp = (e, x, y) => {
      if (this.skipNextMouseUp) {
        this.skipNextMouseUp = false;
        return;
      }
      const { item } = this.props;

      return item.event("mouseup", e, x, y);
    };

    handleMouseMove = (e) => {
      const { item } = this.props;

      item.freezeHistory();

      this.updateCrosshair(e);

      const isMouseWheelClick = e.evt && e.evt.buttons === 4;
      const isDragging = e.evt && e.evt.buttons === 1;
      const isShiftDrag = isDragging && e.evt.shiftKey;

      if (isFF(FF_DEV_1442) && isDragging) {
        this.resetDeferredClickTimeout();
        this.handleDeferredMouseDown?.(false);
      }

      if ((isMouseWheelClick || isShiftDrag) && item.zoomScale > 1) {
        item.setSkipInteractions(true);
        e.evt.preventDefault();

        const newPos = {
          x: item.zoomingPositionX + e.evt.movementX,
          y: item.zoomingPositionY + e.evt.movementY,
        };

        item.setZoomPosition(newPos.x, newPos.y);
      } else {
        item.event("mousemove", e, e.evt.offsetX, e.evt.offsetY);
      }

      if (!e.evt.ctrlKey && !e.evt.shiftKey && !this.mouseDown) {
        const allowedTypes = /bitmask/;
        const tool = item.getToolsManager().findSelectedTool();

        if (item.regs.some((r) => r.isDrawing)) return;
        if (!item.regs.some((r) => r.type.match(allowedTypes) !== null)) return;

        // Exclusive to Vector but can be leveraged by other region types
        if (item.regs.some((r) => r.isTransforming?.())) return;

        requestAnimationFrame(() => {
          tool?.enable();
          for (const region of item.regs) {
            region.setHighlight(false);
            region.updateCursor(false);
          }

          for (const region of item.regs) {
            if (region.type.match(allowedTypes) === null) continue;

            const checkHover = !region.selected && !region.isDrawing;
            const hovered = (checkHover && region.isHovered?.()) ?? false;

            if (hovered) {
              tool?.disable();
              region.updateCursor(true);
              break;
            }
          }
        });
      }
    };

    updateCrosshair = (e) => {
      if (this.crosshairRef.current) {
        const { x, y } = e.currentTarget.getPointerPosition();
        this.crosshairRef.current.updatePointer(...this.props.item.fixZoomedCoords([x, y]));
      }
    };

    handleError = () => {
      const { item, store } = this.props;
      const cs = store.annotationStore;
      const message = getEnv(store).messages.ERR_LOADING_HTTP({
        attr: item.value,
        error: "",
        url: item.currentSrc,
      });

      cs.addErrors([errorBuilder.generalError(message)]);
    };

    updateGridSize = (range) => {
      const { item } = this.props;

      item.freezeHistory();

      item.setGridSize(range);
    };

    /**
     * Handle zoom and pan events from mouse wheel and trackpad
     * Supports:
     * - Ctrl/Cmd + mouse wheel: Smooth zoom in/out
     * - Ctrl/Cmd + trackpad pinch: Smooth pinch-to-zoom
     * - Two-finger scroll: Pan the image when zoomed in
     */
    handleZoom = (e) => {
      if (e.evt?.ctrlKey || e.evt?.metaKey) {
        e.evt.preventDefault();

        const { item } = this.props;
        const stage = item.stageRef;

        // Unified smooth zoom behavior for both trackpad and mouse wheel
        item.handleZoom(e.evt.deltaY, stage.getPointerPosition(), e.evt.ctrlKey);
      } else if (e.evt) {
        // Two fingers scroll (panning) - only when zoomed in
        const { item } = this.props;

        const maxScrollX = Math.round(item.stageWidth * item.zoomScale) - item.stageWidth;
        const maxScrollY = Math.round(item.stageHeight * item.zoomScale) - item.stageHeight;

        const newPos = {
          x: Math.min(0, Math.ceil(item.zoomingPositionX - e.evt.deltaX)),
          y: Math.min(0, Math.ceil(item.zoomingPositionY - e.evt.deltaY)),
        };

        // Calculate scroll boundaries to allow scrolling the page when reaching stage edges
        const withinX = newPos.x !== 0 && newPos.x > -maxScrollX && item.zoomScale !== 1;
        const withinY = newPos.y !== 0 && newPos.y > -maxScrollY && item.zoomScale !== 1;

        // Detect scroll direction
        const scrollingX = Math.abs(e.evt.deltaX) > Math.abs(e.evt.deltaY);
        const scrollingY = Math.abs(e.evt.deltaY) > Math.abs(e.evt.deltaX);

        if (withinX && scrollingX) e.evt.preventDefault();
        if (withinY && scrollingY) e.evt.preventDefault();

        item.setZoomPosition(newPos.x, newPos.y);
      }
    };

    renderRulers() {
      const { item } = this.props;
      const width = 1;
      const color = "white";

      return (
        <Group
          name="ruler"
          onClick={(ev) => {
            ev.cancelBubble = false;
          }}
        >
          <Line
            x={0}
            y={item.cursorPositionY}
            points={[0, 0, item.stageWidth, 0]}
            strokeWidth={width}
            stroke={color}
            tension={0}
            dash={[4, 4]}
            closed
          />
          <Line
            x={item.cursorPositionX}
            y={0}
            points={[0, 0, 0, item.stageHeight]}
            strokeWidth={width}
            stroke={color}
            tension={0}
            dash={[1.5]}
            closed
          />
        </Group>
      );
    }

    onResize = debounce(() => {
      requestAnimationFrame(() => {
        if (!this?.props?.item?.containerRef) return;
        const { offsetWidth, offsetHeight } = this.props.item.containerRef;

        if (this.props.item.naturalWidth <= 1) return;
        if (this.lastOffsetWidth === offsetWidth && this.lastOffsetHeight === offsetHeight) return;

        this.props.item.onResize(offsetWidth, offsetHeight, true);
        this.lastOffsetWidth = offsetWidth;
        this.lastOffsetHeight = offsetHeight;
      });
    }, 16);

    componentDidMount() {
      const { item } = this.props;

      window.addEventListener("resize", this.onResize);
      // fork: block Konva's synthetic pointerclick for right-button so a right-click on a
      // region never toggles selection. Listening on document (capture) is deliberate:
      // the stage container element can be replaced after mount, silently killing any
      // container-bound listener, whereas document always receives every event.
      document.addEventListener("pointerup", this.blockRightClickOnCanvas, true);
      document.addEventListener("mouseup", this.blockRightClickOnCanvas, true);
      this.attachObserver(item.containerRef);
      this.updateReadyStatus();
      this.loadCameraMappingKey();

      hotkeys.addDescription("shift", "Pan image");
      hotkeys.addNamed("image:move-all", () => {
        if (this.props.item.annotation?.isReadOnly?.()) return;
        this.handleToggleMoveAll();
      });
      hotkeys.addNamed("image:copy-data", () => {
        this.handleCopyRegions();
      });
      hotkeys.addNamed("image:paste-data", () => {
        this.handlePasteRegions();
      });
    }

    loadCameraMappingKey = async () => {
      const projectId = window.location.pathname.match(/\/projects\/(\d+)/)?.[1] ?? null;

      if (!projectId) return;
      const base = window.APP_SETTINGS?.hostname ?? "";

      try {
        const res = await fetch(`${base}/api/projects/${projectId}/`, { credentials: "same-origin" });

        if (!res.ok) throw new Error(`GET /api/projects/${projectId}/ failed: ${res.status}`);
        const data = await res.json();

        if (this.unmounted) return;
        this.setState({ cameraMappingKey: data?.camera_mapping_key ?? "" });
      } catch (e) {
        console.warn("[camera-mapping] load project camera_mapping_key failed", e);
      }
    };

    isCameraMappingEnabled = () => (this.state.cameraMappingKey ?? "").trim() !== "";

    attachObserver = (node) => {
      if (this.resizeObserver) this.detachObserver();

      if (node) {
        this.resizeObserver = new ResizeObserver(this.onResize);
        this.resizeObserver.observe(node);
      }
    };

    detachObserver = () => {
      if (this.resizeObserver) {
        this.resizeObserver.disconnect();
        this.resizeObserver = null;
      }
    };

    componentWillUnmount() {
      this.unmounted = true;
      this.detachObserver();
      document.removeEventListener("pointerup", this.blockRightClickOnCanvas, true);
      document.removeEventListener("mouseup", this.blockRightClickOnCanvas, true);
      window.removeEventListener("resize", this.onResize);
      window.removeEventListener("mousemove", this.handleGlobalMouseMove);
      window.removeEventListener("mouseup", this.handleGlobalMouseUp);

      hotkeys.removeDescription("shift");
      hotkeys.removeNamed("image:move-all");
      hotkeys.removeNamed("image:copy-data");
      hotkeys.removeNamed("image:paste-data");
    }

    componentDidUpdate() {
      this.onResize();
      this.updateReadyStatus();
    }

    updateReadyStatus() {
      const { item } = this.props;
      const { imageRef } = this;

      if (!item || !isAlive(item) || !imageRef.current) return;
      if (item.isReady !== imageRef.current.complete) item.setReady(imageRef.current.complete);
    }

    renderTools() {
      const { item, store } = this.props;

      if (store.annotationStore.viewingAll) return null;

      const tools = item.getToolsManager().allTools();

      return <Toolbar tools={tools} />;
    }

    handleToggleMoveAll = () => {
      if (this.moveAllDrag) return;
      this.setState((s) => ({ moveAllEnabled: !s.moveAllEnabled }));
    };

    handleCopyRegions = () => {
      const { item, store } = this.props;
      const annotation = item.annotation;
      const selected = annotation?.selectedRegions ?? [];
      const source = selected.length
        ? selected
        : (item.regs ?? []).filter((r) => !r.hidden && !r.isDrawing && !r.classification);

      if (!source.length) return;

      const ids = new Set(source.map((r) => r.id));
      const results = (annotation?.results ?? [])
        .filter((r) => r.area && ids.has(r.area.id))
        .map((r) => r.serialize())
        .filter(Boolean);

      if (!results.length) return;

      regionClipboard = { taskId: store.task?.id, results };
      this.setState({ clipboardCount: results.length });
    };

    handlePasteRegions = () => {
      const { item } = this.props;
      const annotation = item.annotation;

      if (!regionClipboard?.results?.length || annotation.isReadOnly()) return;

      const results = JSON.parse(JSON.stringify(regionClipboard.results)).map((r) => ({ ...r, readonly: false }));

      // 粘贴即替换：先清空当前图片原有标注数据，再写入剪贴板数据
      annotation.deleteAllRegions({ deleteReadOnly: true });
      annotation.appendResults(results);
      // 不自动选中新粘贴的区域，避免选中高亮色覆盖标签原本的颜色
      annotation.unselectAll?.(true);
    };

    handleMoveAllStart = (e) => {
      const { item } = this.props;

      if (this.moveAllDrag) return;

      const stage = item.stageRef;
      const container = stage?.container?.();

      if (!container) return;

      const event = e.nativeEvent ?? e;
      const source = event.touches?.[0] ?? event;
      const rect = container.getBoundingClientRect();
      const [startX, startY] = item.fixZoomedCoords([source.clientX - rect.left, source.clientY - rect.top]);
      const regions = (item.regs ?? []).filter((r) => !r.hidden && !r.isDrawing && typeof r.moveBy === "function");
      const bounds = collectRegionBounds(regions);

      if (!regions.length || !bounds) return;

      const annotation = regions[0].annotation;
      const historyKey = "move-all-regions";
      const drag = { startX, startY, appliedX: 0, appliedY: 0, regions };

      const getPos = (ev) => {
        const src = ev.touches?.[0] ?? ev;
        const box = container.getBoundingClientRect();

        return item.fixZoomedCoords([src.clientX - box.left, src.clientY - box.top]);
      };

      const onMove = (ev) => {
        if (this.moveAllDrag !== drag) return;

        const [posX, posY] = getPos(ev);
        let dx = item.canvasToInternalX(posX - drag.startX);
        let dy = item.canvasToInternalY(posY - drag.startY);

        dx = Math.min(Math.max(dx, -bounds.minX), 100 - bounds.maxX);
        dy = Math.min(Math.max(dy, -bounds.minY), 100 - bounds.maxY);

        const stepX = dx - drag.appliedX;
        const stepY = dy - drag.appliedY;

        if (stepX !== 0 || stepY !== 0) {
          for (const region of drag.regions) {
            if (isAlive(region)) region.moveBy(stepX, stepY);
          }
          drag.appliedX = dx;
          drag.appliedY = dy;
        }
        if (ev.cancelable) ev.preventDefault();
      };

      const onUp = () => {
        this.moveAllDrag = null;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        window.removeEventListener("touchmove", onMove);
        window.removeEventListener("touchend", onUp);
        annotation?.history?.unfreeze(historyKey);
        for (const region of regions) {
          if (isAlive(region)) region.notifyDrawingFinished?.();
        }
      };

      this.moveAllDrag = drag;
      annotation?.history?.freeze(historyKey);
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
      window.addEventListener("touchmove", onMove, { passive: false });
      window.addEventListener("touchend", onUp);
      if (event.cancelable) event.preventDefault();
      e.stopPropagation?.();
    };

    renderImageDataActions() {
      const { item } = this.props;
      const { moveAllEnabled, clipboardCount } = this.state;
      const readonly = item.annotation?.isReadOnly?.() ?? false;

      return (
        <div
          style={{
            position: "absolute",
            top: 8,
            left: 8,
            zIndex: 10,
            display: "flex",
            gap: 6,
            alignItems: "center",
          }}
          data-testid="image-data-actions"
        >
          <button
            type="button"
            style={actionButtonStyle(moveAllEnabled, readonly)}
            onClick={this.handleToggleMoveAll}
            disabled={readonly}
            title="开启后在图片上拖动即可同时移动所有标注数据（快捷键 Alt+G）"
            data-testid="image-data-move-all"
          >
            {moveAllEnabled ? "结束整体移动" : "整体移动数据"} (Alt+G)
          </button>
          <button
            type="button"
            style={actionButtonStyle(false, readonly)}
            onClick={this.handleCopyRegions}
            disabled={readonly}
            title="复制当前选中的标注数据；未选中时复制当前图片的全部标注数据（快捷键 Alt+C）"
            data-testid="image-data-copy"
          >
            复制数据 (Alt+C)
          </button>
          <button
            type="button"
            style={actionButtonStyle(false, readonly || !clipboardCount)}
            onClick={this.handlePasteRegions}
            disabled={readonly || !clipboardCount}
            title="把已复制的数据粘贴到当前图片，替换当前图片原有的标注数据（快捷键 Alt+V）"
            data-testid="image-data-paste"
          >
            粘贴数据 (Alt+V){clipboardCount ? `（${clipboardCount}）` : ""}
          </button>
        </div>
      );
    }

    render() {
      const { item, store } = this.props;

      // @todo stupid but required check for `resetState()`
      // when Image tries to render itself after detouching
      if (!isAlive(item)) return null;

      // TODO fix me
      if (!store.task || !item.currentSrc) return null;

      const containerStyle = {};

      const containerClassName = styles.container;

      const paginationEnabled = !!item.isMultiItem;

      if (getRoot(item).settings.fullscreen === false) {
        containerStyle.maxWidth = item.maxwidth;
        containerStyle.maxHeight = item.maxheight;
        containerStyle.width = item.width;
        containerStyle.height = item.height;
      }

      if (!store.settings.enableSmoothing && item.zoomScale > 1) {
        containerStyle.imageRendering = "pixelated";
      }

      const imagePositionClassnames = [
        styles.image_position,
        styles[`image_position__${item.verticalalignment === "center" ? "middle" : item.verticalalignment}`],
        styles[`image_position__${item.horizontalalignment}`],
      ];

      const wrapperClasses = [styles.wrapperComponent, item.images.length > 1 ? styles.withGallery : styles.wrapper];

      if (paginationEnabled) wrapperClasses.push(styles.withPagination);

      const [toolsReady, stageLoading] = [true, false];

      const imageIsLoaded = item.imageIsLoaded;
      const isViewingAll = store.annotationStore.viewingAll;

      return (
        <ObjectTag item={item} className={wrapperClasses.join(" ")}>
          {paginationEnabled ? (
            <div
              className={styles.pagination}
              title={isViewingAll ? "Pagination is not supported in View All Annotations" : undefined}
            >
              <Pagination
                size="small"
                outline={false}
                align="left"
                noPadding
                hotkey={{
                  prev: "image:prev",
                  next: "image:next",
                }}
                currentPage={item.currentImage + 1}
                totalPages={item.parsedValueList.length}
                onChange={(n) => item.setCurrentImage(n - 1)}
                pageSizeSelectable={false}
                disabled={isViewingAll}
              />
            </div>
          ) : null}

          <div
            ref={(node) => {
              item.setContainerRef(node);
              this.attachObserver(node);
            }}
            className={containerClassName}
            style={containerStyle}
            onContextMenu={this.handleContextMenu}
          >
            <div
              ref={(node) => {
                this.filler = node;
              }}
              className={styles.filler}
              style={{ width: "100%", marginTop: item.fillerHeight }}
            />

            <Image
              ref={(ref) => {
                item.setImageRef(ref);
                this.imageRef.current = ref;
              }}
              usedValue={item.usedValue}
              imageEntity={item.currentImageEntity}
              imageTransform={item.imageTransform}
              updateImageSize={item.updateImageSize}
              size={item.canvasSize}
              overlay={<CanvasOverlay item={item} />}
            />
            {/* @todo this is dirty hack; rewrite to proper async waiting for data to load */}
            {stageLoading || !toolsReady ? (
              <div className={styles.loading}>
                <LoadingOutlined />
              </div>
            ) : imageIsLoaded ? (
              <EntireStage
                item={item}
                crosshairRef={this.crosshairRef}
                onClick={this.handleOnClick}
                imagePositionClassnames={imagePositionClassnames}
                state={this.state}
                onMouseEnter={() => {
                  if (this.crosshairRef.current) {
                    this.crosshairRef.current.updateVisibility(true);
                  }
                }}
                onMouseLeave={(e) => {
                  if (this.crosshairRef.current) {
                    this.crosshairRef.current.updateVisibility(false);
                  }
                  const { width: stageWidth, height: stageHeight } = item.canvasSize;
                  const { offsetX: mouseposX, offsetY: mouseposY } = e.evt;
                  const newEvent = { ...e };

                  if (mouseposX <= 0) {
                    e.offsetX = 0;
                  } else if (mouseposX >= stageWidth) {
                    e.offsetX = stageWidth;
                  }

                  if (mouseposY <= 0) {
                    e.offsetY = 0;
                  } else if (mouseposY >= stageHeight) {
                    e.offsetY = stageHeight;
                  }
                  this.handleMouseMove(newEvent);
                }}
                onDragMove={this.updateCrosshair}
                onMouseDown={this.handleMouseDown}
                onMouseMove={this.handleMouseMove}
                onMouseUp={this.handleMouseUp}
                onWheel={item.zoom ? this.handleZoom : () => {}}
              />
            ) : null}
            {imageIsLoaded && this.state.moveAllEnabled ? (
              <div
                style={{
                  position: "absolute",
                  inset: 0,
                  zIndex: 5,
                  cursor: "move",
                  touchAction: "none",
                }}
                onPointerDown={this.handleMoveAllStart}
                data-testid="image-data-move-overlay"
              />
            ) : null}
            {imageIsLoaded ? this.renderImageDataActions() : null}
            {imageIsLoaded && ff.isSegmentAnythingEditorEnabled() && <InteractiveOverlayHost objectTag={item} />}
          </div>

          {this.state.regionMenu ? (
            <ImageRegionContextMenu
              menu={this.state.regionMenu}
              onClose={this.closeRegionMenu}
              actions={[{ label: "机位映射", onClick: this.handleCameraMapping }]}
            />
          ) : null}

          {this.state.cameraMapping ? (
            <CameraMappingDrawer data={this.state.cameraMapping} onClose={this.closeCameraMapping} />
          ) : null}

          {imageIsLoaded && ff.isSegmentAnythingEditorEnabled() && <InteractiveActionsBar objectTag={item} />}

          {toolsReady && imageIsLoaded && this.renderTools()}
          {item.images.length > 1 && (
            <div className={styles.gallery}>
              {item.images.map((src, i) => (
                <img
                  {...imgDefaultProps}
                  alt=""
                  key={src}
                  src={src}
                  className={i === item.currentImage && styles.active}
                  height="60"
                  onClick={() => item.setCurrentImage(i)}
                />
              ))}
            </div>
          )}
        </ObjectTag>
      );
    }
  },
);

const EntireStage = observer(
  ({
    item,
    imagePositionClassnames,
    state,
    onClick,
    onMouseEnter,
    onMouseLeave,
    onDragMove,
    onMouseDown,
    onMouseMove,
    onMouseUp,
    onWheel,
    crosshairRef,
  }) => {
    const { store } = item;
    const size = {
      width: item.containerWidth,
      height: item.containerHeight,
    };
    const position = {
      x: item.zoomingPositionX + item.alignmentOffset.x,
      y: item.zoomingPositionY + item.alignmentOffset.y,
    };

    return (
      <>
        <Stage
          ref={(ref) => {
            item.setStageRef(ref);
          }}
          className={[styles["image-element"], ...imagePositionClassnames].join(" ")}
          width={size.width}
          height={size.height}
          scaleX={item.zoomScale}
          scaleY={item.zoomScale}
          x={position.x}
          y={position.y}
          offsetX={item.stageTranslate.x}
          offsetY={item.stageTranslate.y}
          rotation={item.rotation}
          onClick={onClick}
          onMouseEnter={onMouseEnter}
          onMouseLeave={onMouseLeave}
          onDragMove={onDragMove}
          onMouseDown={onMouseDown}
          onMouseMove={onMouseMove}
          onMouseUp={onMouseUp}
          onWheel={onWheel}
        >
          <StageContent item={item} store={store} state={state} crosshairRef={crosshairRef} />
        </Stage>
        <CanvasCropTooltipHost />
      </>
    );
  },
);

const ImageLayer = observer(({ item }) => {
  const imageEntity = item.currentImageEntity;
  const konvaImageRef = useRef();
  const currentSrc = imageEntity?.currentSrc;
  const [loadedImage, setLoadedImage] = useState(null);

  useEffect(() => {
    if (!imageEntity?.downloaded || !currentSrc) {
      setLoadedImage(null);
      return;
    }

    let cancelled = false;
    const img = new window.Image();

    if (item.imageCrossOrigin) img.crossOrigin = item.imageCrossOrigin;

    img.onload = () => {
      if (!cancelled) setLoadedImage(img);
    };
    img.onerror = () => {
      if (!cancelled) setLoadedImage(null);
    };
    img.src = currentSrc;

    return () => {
      cancelled = true;
      img.src = ""; // Defensively immediately clear source to abandon decode and trigger GC
    };
  }, [imageEntity?.downloaded, currentSrc, item.imageCrossOrigin]);

  const { width, height } = useMemo(() => {
    return {
      width: imageEntity.naturalWidth,
      height: imageEntity.naturalHeight,
    };
  }, [imageEntity.naturalWidth, imageEntity.naturalHeight, item.stageWidth, item.stageHeight]);

  const brightness = mapKonvaBrightness(imageEntity.brightnessGrade);
  const contrast = imageEntity.contrastGrade - 100;

  useEffect(() => {
    const node = konvaImageRef.current;
    if (node && loadedImage) {
      try {
        // Force Konva cache reset and redraw when source/filters change.
        node.clearCache();
        node.cache({ pixelRatio: 1 });
        node.filters([Konva.Filters.Brighten, Konva.Filters.Contrast]);
        node.brightness(brightness);
        node.contrast(contrast);
      } catch {
        // Fallback to plain image draw if cache/filter pipeline fails.
        node.clearCache();
        node.filters([]);
      }
      node.getLayer()?.batchDraw();
    }
  }, [loadedImage, brightness, contrast, currentSrc]);

  return loadedImage ? (
    <Layer imageSmoothingEnabled={item.smoothingEnabled} scale={{ x: item.stageZoom, y: item.stageZoom }}>
      <KonvaImage
        key={currentSrc ?? "image-source"}
        ref={konvaImageRef}
        image={loadedImage}
        width={width}
        height={height}
        listening={false}
      />
    </Layer>
  ) : null;
});

const CursorLayer = observer(({ item, tool }) => {
  const [[x, y], setCursorPosition] = useState([0, 0]);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!item.stageRef) return;
    const stage = item.stageRef;
    const onMouseMove = (_e) => {
      const { x, y } = stage.getPointerPosition();
      const { x: deltaX, y: deltaY } = stage.position();
      const { x: scaleX, y: scaleY } = stage.scale();
      setCursorPosition([(x - deltaX) / scaleX, (y - deltaY) / scaleY]);
    };
    const onMouseEnter = () => {
      setVisible(true);
    };
    const onMouseLeave = () => {
      setVisible(false);
    };

    stage.on("mousemove", onMouseMove);
    stage.on("mouseenter", onMouseEnter);
    stage.on("mouseleave", onMouseLeave);

    return () => {
      stage.off("mousemove", onMouseMove);
      stage.off("mouseenter", onMouseEnter);
      stage.off("mouseleave", onMouseLeave);
    };
  }, [item.stageRef]);

  const size = useMemo(() => {
    return tool.strokeWidth * item.stageZoom;
  }, [tool.strokeWidth, item.stageZoom]);

  return visible ? (
    <Layer listening={false}>
      {tool.strokeWidth <= 2 ? (
        <>
          <Rect
            x={x - size / 2}
            y={y - size / 2}
            width={size}
            height={size}
            stroke="black"
            strokeWidth={3}
            strokeScaleEnabled={false}
          />
          <Rect
            x={x - size / 2}
            y={y - size / 2}
            width={size}
            height={size}
            stroke="white"
            strokeWidth={1}
            strokeScaleEnabled={false}
          />
        </>
      ) : (
        <>
          <Circle x={x} y={y} radius={size} stroke="black" strokeWidth={3} strokeScaleEnabled={false} />
          <Circle x={x} y={y} radius={size} stroke="white" strokeWidth={1} strokeScaleEnabled={false} />
        </>
      )}
    </Layer>
  ) : null;
});

const StageContent = observer(({ item, store, state, crosshairRef }) => {
  if (!isAlive(item)) return null;
  if (!store.task || !item.currentSrc) return null;

  // Keep selected or highlighted region on top
  const regions = [...item.regs].sort((r) => (r.highlighted || r.selected ? 1 : -1));
  const paginationEnabled = !!item.isMultiItem;
  const wrapperClasses = [styles.wrapperComponent, item.images.length > 1 ? styles.withGallery : styles.wrapper];
  const tool = item.getToolsManager().findSelectedTool();

  if (paginationEnabled) wrapperClasses.push(styles.withPagination);

  const { brushRegions, shapeRegions, bitmaskRegions } = splitRegions(regions);

  const {
    brushRegions: suggestedBrushRegions,
    shapeRegions: suggestedShapeRegions,
    bitmaskRegions: suggestedBitmaskRegions,
  } = splitRegions(item.suggestions);

  const renderableRegions = Object.entries({
    brush: brushRegions,
    shape: shapeRegions,
    bitmask: bitmaskRegions,
    suggestedBrush: suggestedBrushRegions,
    suggestedBismask: suggestedBitmaskRegions,
    suggestedShape: suggestedShapeRegions,
  });

  return (
    <>
      <ImageLayer item={item} />
      {item.grid && item.sizeUpdated && <ImageGrid item={item} />}

      {isFF(FF_LSDV_4930) ? <TransformerBack item={item} /> : null}

      <KeyPointLinks item={item} />

      {renderableRegions.map(([groupName, list]) => {
        const useLayers = true;
        const isSuggestion = groupName.match("suggested") !== null;

        return list.length > 0 ? (
          <Regions
            key={groupName}
            name={groupName}
            regions={list}
            useLayers={useLayers}
            suggestion={isSuggestion}
            smoothing={item.smoothingEnabled}
          />
        ) : (
          <Fragment key={groupName} />
        );
      })}
      <Selection item={item} isPanning={state.isPanning} />
      <DrawingRegion item={item} />
      {item.smoothingEnabled === false && <PixelGridLayer item={item} />}

      {item.crosshair && <Crosshair ref={crosshairRef} width={item.containerWidth} height={item.containerHeight} />}

      {tool && tool.toolName?.match(/bitmask/i) && <CursorLayer item={item} tool={tool} />}
    </>
  );
});
