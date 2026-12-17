/**
 * Pure ES2017-safe geometry helpers for Watch Party call overlay shapes,
 * continuous pinch sizing, magnetic edge snap / side-edge stash, and
 * contour-wrapping quick-control bar tracks.
 */

export type PartyCamShape = 'circle' | 'squircle' | 'box' | 'portrait' | 'pill' | 'hex';

export interface PartyCamShapeSpec {
  id: PartyCamShape;
  label: string;
  aspectW: number;
  aspectH: number;
  defaultW: number;
  minW: number;
  maxW: number;
}

export const PARTY_CAM_SHAPES: ReadonlyArray<PartyCamShapeSpec> = [
  { id: 'circle', label: 'Circle', aspectW: 1, aspectH: 1, defaultW: 124, minW: 76, maxW: 280 },
  { id: 'squircle', label: 'Squircle', aspectW: 1, aspectH: 1, defaultW: 128, minW: 80, maxW: 280 },
  { id: 'box', label: 'Wide', aspectW: 16, aspectH: 9, defaultW: 192, minW: 116, maxW: 340 },
  { id: 'portrait', label: 'Portrait', aspectW: 3, aspectH: 4, defaultW: 112, minW: 76, maxW: 240 },
  { id: 'pill', label: 'Pill', aspectW: 16, aspectH: 9, defaultW: 196, minW: 120, maxW: 340 },
  { id: 'hex', label: 'Hexagon', aspectW: 100, aspectH: 104, defaultW: 132, minW: 84, maxW: 280 }
];

export function isValidPartyCamShape(v: unknown): v is PartyCamShape {
  return v === 'circle' || v === 'squircle' || v === 'box' || v === 'portrait' || v === 'pill' || v === 'hex';
}

export function getShapeSpec(shape: PartyCamShape): PartyCamShapeSpec {
  for (let i = 0; i < PARTY_CAM_SHAPES.length; i++) {
    if (PARTY_CAM_SHAPES[i].id === shape) return PARTY_CAM_SHAPES[i];
  }
  return PARTY_CAM_SHAPES[0];
}

export function defaultWidthForShape(shape: PartyCamShape, viewportW = 1280): number {
  const spec = getShapeSpec(shape);
  if (viewportW > 0 && viewportW <= 680) {
    return Math.max(spec.minW, Math.min(spec.maxW, Math.round(spec.defaultW * 0.88)));
  }
  return spec.defaultW;
}

export function computeTileHeight(shape: PartyCamShape, width: number): number {
  const spec = getShapeSpec(shape);
  return Math.max(48, Math.round((width * spec.aspectH) / spec.aspectW));
}

export function clampOverlayWidth(
  shape: PartyCamShape,
  width: number,
  viewportW: number,
  viewportH: number
): number {
  const spec = getShapeSpec(shape);
  const raw = typeof width === 'number' && Number.isFinite(width) && width > 0 ? width : defaultWidthForShape(shape, viewportW);
  const vwCap = viewportW > 0 ? Math.max(spec.minW, Math.round(viewportW * 0.56)) : spec.maxW;
  const vhCap = viewportH > 0
    ? Math.max(spec.minW, Math.round((viewportH * 0.52 * spec.aspectW) / spec.aspectH))
    : spec.maxW;
  const maxAllowed = Math.max(spec.minW, Math.min(spec.maxW, vwCap, vhCap));
  return Math.round(Math.max(spec.minW, Math.min(maxAllowed, raw)));
}

export function computePinchWidth(
  startWidth: number,
  startDist: number,
  currentDist: number,
  shape: PartyCamShape,
  viewportW: number,
  viewportH: number
): number {
  if (!Number.isFinite(startDist) || !Number.isFinite(currentDist) || startDist < 8) {
    return clampOverlayWidth(shape, startWidth, viewportW, viewportH);
  }
  const scale = Math.max(0.4, Math.min(2.6, currentDist / startDist));
  return clampOverlayWidth(shape, startWidth * scale, viewportW, viewportH);
}

export interface DragDropInput {
  rawLeft: number;
  rawTop: number;
  elWidth: number;
  elHeight: number;
  viewportW: number;
  viewportH: number;
  rightInset?: number;
  velocityX?: number;
  pad?: number;
}

export interface DragDropOutcome {
  kind: 'free' | 'snap' | 'stash';
  left: number;
  top: number;
  edge?: 'left' | 'right' | 'top' | 'bottom';
  stashSide?: 'left' | 'right';
}

export function resolveDragDropOutcome(input: DragDropInput): DragDropOutcome {
  const pad = typeof input.pad === 'number' && input.pad >= 0 ? input.pad : 8;
  const rightInset = typeof input.rightInset === 'number' && input.rightInset > 0 ? input.rightInset : 0;
  const velocityX = typeof input.velocityX === 'number' && Number.isFinite(input.velocityX) ? input.velocityX : 0;
  const usableW = Math.max(input.elWidth + pad * 2, input.viewportW - rightInset);
  const maxLeft = Math.max(pad, usableW - input.elWidth - pad);
  const maxTop = Math.max(pad, input.viewportH - input.elHeight - pad);
  const clampedTop = Math.round(Math.max(pad, Math.min(maxTop, input.rawTop)));

  const leftStashThreshold = -Math.min(28, input.elWidth * 0.28);
  const rightStashThreshold = usableW + Math.min(28, input.elWidth * 0.28);
  if (input.rawLeft <= leftStashThreshold || (input.rawLeft <= pad + 4 && velocityX <= -0.45)) {
    return { kind: 'stash', stashSide: 'left', left: pad, top: clampedTop };
  }
  if (
    input.rawLeft + input.elWidth >= rightStashThreshold ||
    (input.rawLeft + input.elWidth >= usableW - pad - 4 && velocityX >= 0.45)
  ) {
    return { kind: 'stash', stashSide: 'right', left: Math.round(maxLeft), top: clampedTop };
  }

  let left = Math.round(Math.max(pad, Math.min(maxLeft, input.rawLeft)));
  let top = clampedTop;
  const snapRadius = 26;
  const distLeft = Math.abs(left - pad);
  const distRight = Math.abs(maxLeft - left);
  const distTop = Math.abs(top - pad);
  const distBottom = Math.abs(maxTop - top);

  let snappedX = false;
  let snappedY = false;
  let bestDist = snapRadius + 1;
  let bestEdge: 'left' | 'right' | 'top' | 'bottom' | undefined;

  if (distLeft <= snapRadius && distLeft <= distRight) {
    left = pad;
    snappedX = true;
    bestDist = distLeft;
    bestEdge = 'left';
  } else if (distRight <= snapRadius) {
    left = Math.round(maxLeft);
    snappedX = true;
    bestDist = distRight;
    bestEdge = 'right';
  }

  if (distTop <= snapRadius && distTop <= distBottom) {
    top = pad;
    snappedY = true;
    if (distTop < bestDist) bestEdge = 'top';
  } else if (distBottom <= snapRadius) {
    top = Math.round(maxTop);
    snappedY = true;
    if (distBottom < bestDist) bestEdge = 'bottom';
  }

  if (snappedX || snappedY) {
    return { kind: 'snap', left, top, edge: bestEdge };
  }
  return { kind: 'free', left, top };
}

export function computeStashTabTop(
  preferredTop: number,
  viewportH: number,
  side: 'left' | 'right',
  hasPartyEdgePill: boolean
): number {
  const minT = 56;
  const maxT = Math.max(minT, Math.round(viewportH - 110));
  let top = Math.round(Math.max(minT, Math.min(maxT, preferredTop)));
  if (side === 'right' && hasPartyEdgePill && viewportH > 220) {
    const avoidStart = Math.round(viewportH * 0.36);
    const avoidEnd = Math.round(viewportH * 0.64);
    if (top >= avoidStart && top <= avoidEnd) {
      top = top <= viewportH * 0.5
        ? Math.max(minT, avoidStart - 16)
        : Math.min(maxT, avoidEnd + 16);
    }
  }
  return Math.round(Math.max(minT, Math.min(maxT, top)));
}

export interface ContourBarLayout {
  points: Array<{ x: number; y: number }>;
  trackPath: string;
  viewBox: { x: number; y: number; w: number; h: number };
}

function fmt(n: number): string {
  return (Math.round(n * 10) / 10).toString();
}

export function computeContourBarLayout(
  shape: PartyCamShape,
  tileW: number,
  tileH: number,
  buttonCount: number,
  placement: 'top' | 'bottom'
): ContourBarLayout {
  const count = Math.max(1, Math.min(8, Math.round(buttonCount)));
  const isTop = placement === 'top';
  const dir = isTop ? -1 : 1;
  const cx = tileW / 2;
  const cy = tileH / 2;
  const minSpacing = 32;
  const points: Array<{ x: number; y: number }> = [];
  let trackPath = '';

  if (shape === 'circle') {
    const tileR = tileW / 2;
    const circleCenterY = isTop ? tileR : Math.max(tileR, tileH - tileR);
    const arcR = Math.max(tileR + 22, (count * minSpacing) / 1.9);
    const maxSweep = 2.25;
    const rawStep = Math.max(minSpacing / arcR, 0.25);
    const dTheta = count > 1 ? Math.min(rawStep, maxSweep / (count - 1)) : 0;
    const halfSpan = ((count - 1) * dTheta) / 2;
    const centerAngle = isTop ? -Math.PI / 2 : Math.PI / 2;

    for (let i = 0; i < count; i++) {
      const offset = (i - (count - 1) / 2) * dTheta;
      const theta = isTop ? centerAngle + offset : centerAngle - offset;
      points.push({
        x: Math.round((cx + arcR * Math.cos(theta)) * 10) / 10,
        y: Math.round((circleCenterY + arcR * Math.sin(theta)) * 10) / 10
      });
    }

    const padAngle = Math.min(0.18, 12 / arcR);
    const startA = isTop ? centerAngle - halfSpan - padAngle : centerAngle + halfSpan + padAngle;
    const endA = isTop ? centerAngle + halfSpan + padAngle : centerAngle - halfSpan - padAngle;
    const sx = cx + arcR * Math.cos(startA);
    const sy = circleCenterY + arcR * Math.sin(startA);
    const ex = cx + arcR * Math.cos(endA);
    const ey = circleCenterY + arcR * Math.sin(endA);
    const sweepFlag = isTop ? 1 : 0;
    trackPath = `M ${fmt(sx)} ${fmt(sy)} A ${fmt(arcR)} ${fmt(arcR)} 0 0 ${sweepFlag} ${fmt(ex)} ${fmt(ey)}`;
  } else if (shape === 'hex') {
    const apexY = isTop ? -24 : tileH + 24;
    const halfSpan = Math.max(tileW * 0.48, ((count - 1) * minSpacing) / 2);
    const wingDrop = Math.min(28, halfSpan * 0.42);
    for (let i = 0; i < count; i++) {
      const u = count === 1 ? 0 : (i / (count - 1)) * 2 - 1;
      points.push({
        x: Math.round((cx + u * halfSpan) * 10) / 10,
        y: Math.round((apexY - dir * Math.abs(u) * wingDrop) * 10) / 10
      });
    }
    const ext = halfSpan + 10;
    const extDrop = (wingDrop * ext) / Math.max(1, halfSpan);
    const lx = cx - ext;
    const rx = cx + ext;
    const wy = apexY - dir * extDrop;
    const shoulderOffset = Math.min(12, ext * 0.2);
    const shoulderDrop = (extDrop * shoulderOffset) / Math.max(1, ext);
    trackPath =
      `M ${fmt(lx)} ${fmt(wy)} ` +
      `L ${fmt(cx - shoulderOffset)} ${fmt(apexY - dir * shoulderDrop)} ` +
      `Q ${fmt(cx)} ${fmt(apexY)} ${fmt(cx + shoulderOffset)} ${fmt(apexY - dir * shoulderDrop)} ` +
      `L ${fmt(rx)} ${fmt(wy)}`;
  } else if (shape === 'squircle' || shape === 'portrait') {
    const crestY = isTop ? -22 : tileH + 22;
    const defaultHalf = shape === 'portrait' ? tileW * 0.48 : tileW * 0.44;
    const halfSpan = Math.max(defaultHalf, ((count - 1) * minSpacing) / 2);
    const edgeDrop = shape === 'portrait' ? 14 : 12;
    for (let i = 0; i < count; i++) {
      const u = count === 1 ? 0 : (i / (count - 1)) * 2 - 1;
      points.push({
        x: Math.round((cx + u * halfSpan) * 10) / 10,
        y: Math.round((crestY - dir * edgeDrop * u * u) * 10) / 10
      });
    }
    const ext = halfSpan + 10;
    const uExt = ext / Math.max(1, halfSpan);
    const wingY = crestY - dir * edgeDrop * uExt * uExt;
    const ctrlY = 2 * crestY - wingY;
    trackPath = `M ${fmt(cx - ext)} ${fmt(wingY)} Q ${fmt(cx)} ${fmt(ctrlY)} ${fmt(cx + ext)} ${fmt(wingY)}`;
  } else if (shape === 'pill') {
    const crestY = isTop ? -22 : tileH + 22;
    const halfSpan = Math.max(tileW * 0.45, ((count - 1) * minSpacing) / 2);
    const shoulderDrop = 11;
    for (let i = 0; i < count; i++) {
      const u = count === 1 ? 0 : (i / (count - 1)) * 2 - 1;
      const absU = Math.abs(u);
      const tEdge = absU <= 0.48 ? 0 : (absU - 0.48) / 0.52;
      points.push({
        x: Math.round((cx + u * halfSpan) * 10) / 10,
        y: Math.round((crestY - dir * shoulderDrop * tEdge * tEdge) * 10) / 10
      });
    }
    const ext = halfSpan + 10;
    const wingY = crestY - dir * (shoulderDrop + 3);
    const flatX = halfSpan * 0.46;
    trackPath =
      `M ${fmt(cx - ext)} ${fmt(wingY)} ` +
      `Q ${fmt(cx - halfSpan * 0.78)} ${fmt(crestY)} ${fmt(cx - flatX)} ${fmt(crestY)} ` +
      `L ${fmt(cx + flatX)} ${fmt(crestY)} ` +
      `Q ${fmt(cx + halfSpan * 0.78)} ${fmt(crestY)} ${fmt(cx + ext)} ${fmt(wingY)}`;
  } else {
    // Wide 16:9 box
    const barY = isTop ? -22 : tileH + 22;
    const halfSpan = Math.max(tileW * 0.42, ((count - 1) * minSpacing) / 2);
    const tipDrop = 4;
    for (let i = 0; i < count; i++) {
      const u = count === 1 ? 0 : (i / (count - 1)) * 2 - 1;
      const absU = Math.abs(u);
      const curve = absU <= 0.6 ? 0 : Math.pow((absU - 0.6) / 0.4, 2);
      points.push({
        x: Math.round((cx + u * halfSpan) * 10) / 10,
        y: Math.round((barY - dir * tipDrop * curve) * 10) / 10
      });
    }
    const ext = halfSpan + 10;
    const wingY = barY - dir * (tipDrop + 2);
    const flatX = halfSpan * 0.58;
    trackPath =
      `M ${fmt(cx - ext)} ${fmt(wingY)} ` +
      `Q ${fmt(cx - halfSpan * 0.85)} ${fmt(barY)} ${fmt(cx - flatX)} ${fmt(barY)} ` +
      `L ${fmt(cx + flatX)} ${fmt(barY)} ` +
      `Q ${fmt(cx + halfSpan * 0.85)} ${fmt(barY)} ${fmt(cx + ext)} ${fmt(wingY)}`;
  }

  let minX = 0;
  let maxX = tileW;
  let minY = Math.min(0, isTop ? -46 : 0);
  let maxY = Math.max(tileH, isTop ? tileH : tileH + 46);
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (pt.x - 24 < minX) minX = pt.x - 24;
    if (pt.x + 24 > maxX) maxX = pt.x + 24;
    if (pt.y - 24 < minY) minY = pt.y - 24;
    if (pt.y + 24 > maxY) maxY = pt.y + 24;
  }

  return {
    points,
    trackPath,
    viewBox: {
      x: Math.floor(minX),
      y: Math.floor(minY),
      w: Math.ceil(maxX - Math.floor(minX)),
      h: Math.ceil(maxY - Math.floor(minY))
    }
  };
}
