import {
  buildSheetHomography,
  createDefaultCalibration,
  type CalibrationPoints,
  type Point2D,
} from './geometry';

export interface AutoCalibrationResult {
  points: CalibrationPoints;
  confidence: number;
  message: string;
}

interface IceAnalysis {
  width: number;
  height: number;
  luma: Float32Array;
  isColored: Uint8Array;
  isRedHouse: Uint8Array;
  isBlueHouse: Uint8Array;
  isHouseColor: Uint8Array;
}

function rgbToHsvStats(r: number, g: number, b: number): { luma: number; sat: number; hue: number } {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const sat = max > 0 ? delta / max : 0;
  const luma = 0.299 * r + 0.587 * g + 0.114 * b;

  let hue = 0;
  if (delta > 0) {
    if (max === r) {
      hue = 60 * (((g - b) / delta) % 6);
    } else if (max === g) {
      hue = 60 * ((b - r) / delta + 2);
    } else {
      hue = 60 * ((r - g) / delta + 4);
    }
    if (hue < 0) hue += 360;
  }

  return { luma, sat, hue };
}

function analyzeIceFrame(rgba: Uint8ClampedArray, width: number, height: number): IceAnalysis {
  const n = width * height;
  const luma = new Float32Array(n);
  const isColored = new Uint8Array(n);
  const isRedHouse = new Uint8Array(n);
  const isBlueHouse = new Uint8Array(n);
  const isHouseColor = new Uint8Array(n);

  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const stats = rgbToHsvStats(rgba[o], rgba[o + 1], rgba[o + 2]);
    luma[i] = stats.luma;

    if (stats.sat > 0.22 && stats.luma > 35 && stats.luma < 235) {
      isColored[i] = 1;
    }
    const isRed = stats.hue <= 30 || stats.hue >= 325;
    const isBluePurple = stats.hue >= 185 && stats.hue <= 275;
    if (stats.sat > 0.08 && stats.luma > 70 && stats.luma < 215) {
      if (isRed) {
        isRedHouse[i] = 1;
        isHouseColor[i] = 1;
      } else if (isBluePurple) {
        isBlueHouse[i] = 1;
        isHouseColor[i] = 1;
      }
    }
  }

  return { width, height, luma, isColored, isRedHouse, isBlueHouse, isHouseColor };
}

interface DetectedLine {
  yCenter: number;
  slope: number;
  midX: number;
  score: number;
}

/**
 * Cherche la bande épaisse de la hog line dans la moitié inférieure de l'image,
 * y compris en fort angle oblique (jusqu'à ±36°) pour une caméra décalée sur le côté.
 * Exige de la glace claire des deux côtés pour éviter la bande de fond de piste.
 */
function detectHogLine(info: IceAnalysis): DetectedLine | null {
  const { width, height, luma, isColored } = info;
  const cx = width * 0.5;
  const yStart = Math.floor(height * 0.51);
  const yEnd = Math.floor(height * 0.94);
  const xMargin = Math.floor(width * 0.04);
  const iceOffset = Math.max(5, Math.round(height * 0.026));

  let best: DetectedLine | null = null;

  for (let deg = -36; deg <= 36; deg += 2) {
    const slope = Math.tan((deg * Math.PI) / 180);
    const cosA = Math.cos((deg * Math.PI) / 180);
    const sinA = Math.sin((deg * Math.PI) / 180);
    const nx = -sinA * iceOffset;
    const ny = cosA * iceOffset;

    for (let y0 = yStart; y0 <= yEnd; y0 += 2) {
      let contrastSum = 0;
      let darkBandHits = 0;
      let colorHits = 0;
      let samples = 0;
      let hitXSum = 0;
      let hitCount = 0;

      for (let x = xMargin; x < width - xMargin; x += 2) {
        const y = Math.round(y0 + slope * (x - cx));
        const ax = Math.round(x - nx);
        const ay = Math.round(y - ny);
        const bx = Math.round(x + nx);
        const by = Math.round(y + ny);
        if (
          y < 2 ||
          y >= height - 2 ||
          ax < 0 ||
          ax >= width ||
          ay < 0 ||
          ay >= height ||
          bx < 0 ||
          bx >= width ||
          by < 0 ||
          by >= height
        ) {
          continue;
        }
        samples++;

        const lCenter = luma[y * width + x];
        const lA = luma[ay * width + ax];
        const lB = luma[by * width + bx];

        if (lA > 130 && lB > 130) {
          const surround = (lA + lB) * 0.5;
          const drop = surround - lCenter;
          const isHitDark = drop > 12;
          const isHitColor = isColored[y * width + x] === 1;
          if (isHitDark) {
            darkBandHits++;
            contrastSum += Math.min(60, drop) / 60;
          }
          if (isHitColor) {
            colorHits++;
          }
          if (isHitDark || isHitColor) {
            hitXSum += x;
            hitCount++;
          }
        }
      }

      if (samples < 16 || hitCount < 6) continue;
      const darkCoverage = darkBandHits / samples;
      const meanContrast = contrastSum / samples;
      const colorCoverage = colorHits / samples;
      const score = darkCoverage * 0.5 + meanContrast * 0.35 + colorCoverage * 0.35;

      if (!best || score > best.score) {
        best = { yCenter: y0, slope, midX: hitXSum / hitCount, score };
      }
    }
  }

  if (!best || best.score < 0.28) return null;
  return best;
}

interface HouseGeometry {
  backCenter: Point2D;
  houseLeft: Point2D;
  houseRight: Point2D;
  center: Point2D;
  pixelCount: number;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length * 0.5)];
}

/**
 * Repère la maison au-dessus de la hog line et estime ses extrémités gauche, droite et arrière.
 * Isole la couleur dominante de l'anneau extérieur de 12 pieds (évite la bande rouge du fond de piste),
 * exige de la glace blanche en dessous (rejette les bandes murales) et sépare les pistes adjacentes.
 */
function detectHouseGeometry(info: IceAnalysis, hog: DetectedLine | null): HouseGeometry | null {
  const { width, height, luma, isRedHouse, isBlueHouse, isHouseColor } = info;
  const cx = width * 0.5;
  const yStart = Math.floor(height * 0.12);
  const defaultLimit = Math.floor(height * 0.56);
  const xMinSearch = Math.floor(width * 0.02);
  const xMaxSearch = Math.floor(width * 0.98);

  const marginAboveHog = Math.max(8, Math.floor(height * 0.036));
  const maxYAtX = (x: number): number => {
    if (!hog) return defaultLimit;
    return Math.min(height - 4, Math.floor(hog.yCenter + hog.slope * (x - cx) - marginAboveHog));
  };

  // 1) Localise la bande verticale de la maison (en exigeant de la glace blanche juste en dessous)
  const rowCountsAll = new Int32Array(height);
  const rowSpanAll = new Int32Array(height);
  const rowFirstAll = new Int32Array(height).fill(-1);
  const rowLastAll = new Int32Array(height).fill(-1);
  for (let y = yStart; y < height - 10; y++) {
    const row = y * width;
    let first = -1;
    let last = -1;
    let cnt = 0;
    for (let x = xMinSearch; x < xMaxSearch; x++) {
      if (y >= maxYAtX(x)) continue;
      if (isHouseColor[row + x]) {
        cnt++;
        if (first < 0) first = x;
        last = x;
      }
    }
    rowCountsAll[y] = cnt;
    rowFirstAll[y] = first;
    rowLastAll[y] = last;
    rowSpanAll[y] = first >= 0 ? last - first : 0;
  }

  let bestRow = yStart;
  let bestRowScore = 0;
  const rowWin = Math.max(2, Math.floor(height * 0.014));
  const iceCheckOffset = Math.max(5, Math.floor(height * 0.032));

  for (let y = yStart + rowWin; y < height - 10 - rowWin; y++) {
    let s = 0;
    let xLo = width;
    let xHi = 0;
    for (let dy = -rowWin; dy <= rowWin; dy++) {
      const yy = y + dy;
      if (rowSpanAll[yy] >= width * 0.16) {
        s += rowCountsAll[yy];
        if (rowFirstAll[yy] >= 0 && rowFirstAll[yy] < xLo) xLo = rowFirstAll[yy];
        if (rowLastAll[yy] > xHi) xHi = rowLastAll[yy];
      }
    }
    if (s <= 0 || xHi <= xLo) continue;

    // Vérifie qu'il y a de la glace blanche claire juste sous la bande candidate
    const checkY = Math.min(height - 2, y + rowWin + iceCheckOffset);
    let brightIce = 0;
    let totalIce = 0;
    for (let x = xLo; x <= xHi; x += 3) {
      if (checkY >= maxYAtX(x) + marginAboveHog) continue;
      totalIce++;
      if (luma[checkY * width + x] > 145) brightIce++;
    }
    const iceFactor = totalIce >= 6 ? brightIce / totalIce : 0.5;
    if (iceFactor < 0.45) continue;

    const weighted = s * (0.35 + 0.65 * iceFactor);
    if (weighted > bestRowScore) {
      bestRowScore = weighted;
      bestRow = y;
    }
  }

  if (bestRowScore < width * 0.22) return null;

  // 2) Identifie la couleur dominante de l'anneau extérieur de 12 pieds (bleu ou rouge)
  // Cela élimine automatiquement un bandeau de fond de piste de couleur différente (ex. bande rouge au-dessus d'une maison bleue).
  let blueCount = 0;
  let redCount = 0;
  for (let y = Math.max(yStart, bestRow - rowWin); y <= Math.min(height - 11, bestRow + rowWin); y++) {
    const row = y * width;
    for (let x = xMinSearch; x < xMaxSearch; x++) {
      if (y >= maxYAtX(x)) continue;
      if (isBlueHouse[row + x]) blueCount++;
      if (isRedHouse[row + x]) redCount++;
    }
  }
  const outerMask = blueCount >= redCount ? isBlueHouse : isRedHouse;

  const rowCounts = new Int32Array(height);
  for (let y = yStart; y < height - 10; y++) {
    const row = y * width;
    let cnt = 0;
    for (let x = xMinSearch; x < xMaxSearch; x++) {
      if (y < maxYAtX(x) && outerMask[row + x]) cnt++;
    }
    rowCounts[y] = cnt;
  }

  const minHouseRowPixels = Math.max(6, Math.floor(width * 0.08));
  const maxRowGap = Math.max(2, Math.floor(height * 0.016));

  let yBandTop = bestRow;
  let gap = 0;
  for (let y = bestRow; y >= yStart; y--) {
    if (rowCounts[y] < minHouseRowPixels) {
      gap++;
      if (gap >= maxRowGap) break;
    } else {
      gap = 0;
      yBandTop = y;
    }
  }

  let yBandBot = bestRow;
  gap = 0;
  for (let y = bestRow; y < height - 10; y++) {
    if (rowCounts[y] < minHouseRowPixels) {
      gap++;
      if (gap >= maxRowGap) break;
    } else {
      gap = 0;
      yBandBot = y;
    }
  }

  // 3) Segmente les maisons distinctes en X (sépare la piste principale d'une piste voisine)
  const colCounts = new Int32Array(width);
  for (let y = yBandTop; y <= yBandBot; y++) {
    const row = y * width;
    for (let x = xMinSearch; x < xMaxSearch; x++) {
      if (y < maxYAtX(x) && outerMask[row + x]) colCounts[x]++;
    }
  }

  const maxEmptyRun = Math.max(2, Math.floor(width * 0.015));
  interface XBlob {
    left: number;
    right: number;
    mass: number;
    score: number;
  }
  const blobs: XBlob[] = [];
  let x = xMinSearch;
  while (x < xMaxSearch) {
    if (colCounts[x] === 0) {
      x++;
      continue;
    }
    const bLeft = x;
    let bRight = x;
    let mass = 0;
    let emptyRun = 0;
    while (x < xMaxSearch) {
      if (colCounts[x] === 0) {
        emptyRun++;
        if (emptyRun >= maxEmptyRun) break;
      } else {
        emptyRun = 0;
        bRight = x;
        mass += colCounts[x];
      }
      x++;
    }
    const span = bRight - bLeft;
    if (span >= width * 0.14 && mass >= 20) {
      const midNorm = ((bLeft + bRight) * 0.5) / width;
      const centerBias = 1 - 0.35 * Math.abs(midNorm - 0.5);
      const clippedLeft = bLeft <= xMinSearch + 2;
      const clippedRight = bRight >= xMaxSearch - 2;
      const edgePenalty = clippedLeft || clippedRight ? 0.5 : 1.0;
      blobs.push({ left: bLeft, right: bRight, mass, score: mass * centerBias * edgePenalty });
    }
  }

  if (blobs.length === 0) return null;
  blobs.sort((a, b) => b.score - a.score);
  const leftBound = blobs[0].left;
  const rightBound = blobs[0].right;

  const pts: Point2D[] = [];
  for (let y = yBandTop; y <= yBandBot; y++) {
    const row = y * width;
    for (let xx = leftBound; xx <= rightBound; xx++) {
      if (y < maxYAtX(xx) && outerMask[row + xx]) {
        pts.push({ x: xx, y });
      }
    }
  }

  if (pts.length < 30) return null;

  const byX = [...pts].sort((a, b) => a.x - b.x);
  const byY = [...pts].sort((a, b) => a.y - b.y);
  const lowIdx = Math.floor(pts.length * 0.02);
  const highIdx = Math.min(pts.length - 1, Math.floor(pts.length * 0.98));

  const xMin = byX[lowIdx].x;
  const xMax = byX[highIdx].x;
  const yMin = byY[lowIdx].y;
  const yMax = byY[highIdx].y;

  if (xMax - xMin < width * 0.12 || yMax - yMin < height * 0.016) {
    return null;
  }

  const sideSliceCount = Math.max(5, Math.floor(pts.length * 0.05));
  const leftYs = byX.slice(0, sideSliceCount).map((p) => p.y);
  const rightYs = byX.slice(pts.length - sideSliceCount).map((p) => p.y);
  let leftY = median(leftYs);
  let rightY = median(rightYs);

  if (hog) {
    const midY = (leftY + rightY) * 0.5;
    const obsSlope = (rightY - leftY) / Math.max(1, xMax - xMin);
    const sameSign = Math.sign(obsSlope) === Math.sign(hog.slope) || Math.abs(hog.slope) < 0.06;
    if (!sameSign) {
      const dampedSlope = hog.slope * 0.55;
      const halfDx = (xMax - xMin) * 0.5;
      leftY = midY - dampedSlope * halfDx;
      rightY = midY + dampedSlope * halfDx;
    }
  }

  const topSlice = byY.slice(0, Math.max(6, Math.floor(pts.length * 0.06)));
  const backX = median(topSlice.map((p) => p.x));
  const centerX = (xMin + xMax) * 0.5;
  const centerY = (leftY + rightY) * 0.5;

  return {
    backCenter: { x: backX, y: yMin },
    houseLeft: { x: xMin, y: leftY },
    houseRight: { x: xMax, y: rightY },
    center: { x: centerX, y: centerY },
    pixelCount: pts.length,
  };
}

/**
 * Suit la fine ligne centrale sombre partant du bouton vers la hog line.
 * Permet de placer hogCenter.x avec précision même en forte vue latérale ou multi-pistes.
 */
function detectCenterLineOnHog(
  info: IceAnalysis,
  house: HouseGeometry,
  hog: DetectedLine,
): number | null {
  const { width, height, luma, isColored } = info;
  const cxPx = width * 0.5;
  const x0 = house.center.x;
  const y0 = house.center.y;
  const xLo = Math.max(6, Math.floor(width * 0.08));
  const xHi = Math.min(width - 7, Math.floor(width * 0.92));
  const perpOffset = Math.max(2, Math.round(width * 0.012));

  const scores: Array<{ hx: number; score: number }> = [];

  for (let hx = xLo; hx <= xHi; hx += 2) {
    const hy = hog.yCenter + hog.slope * (hx - cxPx);
    const dx = hx - x0;
    const dy = hy - y0;
    const len = Math.hypot(dx, dy);
    if (len < height * 0.06 || dy < height * 0.04) continue;

    const pxOff = (-dy / len) * perpOffset;
    const pyOff = (dx / len) * perpOffset;

    let hitSum = 0;
    let validSamples = 0;
    const steps = 28;
    for (let s = 0; s < steps; s++) {
      const u = 0.22 + (0.70 * s) / (steps - 1);
      const px = Math.round(x0 + dx * u);
      const py = Math.round(y0 + dy * u);
      const ax = Math.round(px - pxOff);
      const ay = Math.round(py - pyOff);
      const bx = Math.round(px + pxOff);
      const by = Math.round(py + pyOff);
      if (
        px < 1 || px >= width - 1 || py < 1 || py >= height - 1 ||
        ax < 0 || ax >= width || ay < 0 || ay >= height ||
        bx < 0 || bx >= width || by < 0 || by >= height
      ) {
        continue;
      }

      const idx = py * width + px;
      if (isColored[idx]) continue;
      const lA = luma[ay * width + ax];
      const lB = luma[by * width + bx];
      if (lA < 140 || lB < 140) continue;

      let minCenter = luma[idx];
      if (luma[idx - 1] < minCenter) minCenter = luma[idx - 1];
      if (luma[idx + 1] < minCenter) minCenter = luma[idx + 1];

      const surround = (lA + lB) * 0.5;
      const drop = surround - minCenter;
      validSamples++;
      if (drop >= 5 && drop <= 75) {
        hitSum += Math.min(1, drop / 16);
      }
    }

    if (validSamples >= 12) {
      scores.push({ hx, score: hitSum / validSamples });
    }
  }

  if (scores.length < 10) return null;
  let best = scores[0];
  for (const s of scores) {
    if (s.score > best.score) best = s;
  }
  const medScore = median(scores.map((s) => s.score));
  if (best.score < 0.35 || best.score - medScore < 0.18) {
    return null;
  }
  return best.hx;
}

/**
 * Pré-positionne automatiquement les 4 repères de calibration sur une image de glace,
 * en supportant à la fois une vue de face et une caméra décalée sur le côté de la piste.
 */
export function autoCalibrateFromFrame(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): AutoCalibrationResult {
  const info = analyzeIceFrame(rgba, width, height);
  const hog = detectHogLine(info);
  const house = detectHouseGeometry(info, hog);

  if (!hog && !house) {
    return {
      points: createDefaultCalibration(),
      confidence: 0,
      message: 'Glace non reconnue automatiquement : placez les 4 repères manuellement.',
    };
  }

  const fallback = createDefaultCalibration();
  const houseLeft: Point2D = house
    ? { x: house.houseLeft.x / width, y: house.houseLeft.y / height }
    : fallback.houseLeft;
  const houseRight: Point2D = house
    ? { x: house.houseRight.x / width, y: house.houseRight.y / height }
    : fallback.houseRight;

  let hogCenter: Point2D = {
    x: house ? house.center.x / width : fallback.hogCenter.x,
    y: fallback.hogCenter.y,
  };
  if (hog) {
    const cxPx = width * 0.5;
    const detectedCenterX = house ? detectCenterLineOnHog(info, house, hog) : null;
    const hx =
      detectedCenterX !== null
        ? detectedCenterX
        : Math.abs(hog.slope) < 0.08 && house
          ? house.center.x
          : hog.midX;
    const hy = hog.yCenter + hog.slope * (hx - cxPx);
    hogCenter = {
      x: Math.min(0.95, Math.max(0.05, hx / width)),
      y: Math.min(0.96, Math.max(Math.max(houseLeft.y, houseRight.y) + 0.06, hy / height)),
    };
  }

  let backCenter: Point2D = fallback.backCenter;
  if (house) {
    const hogPxX = hogCenter.x * width;
    const hogPxY = hogCenter.y * height;
    const dyLong = Math.max(10, hogPxY - house.center.y);
    const backY = house.backCenter.y;
    const backX = house.center.x - ((hogPxX - house.center.x) / dyLong) * (house.center.y - backY);
    backCenter = {
      x: Math.min(0.95, Math.max(0.05, backX / width)),
      y: backY / height,
    };
  }

  const candidate: CalibrationPoints = {
    backCenter,
    houseLeft,
    houseRight,
    hogCenter,
  };

  const valid =
    candidate.backCenter.y < Math.min(candidate.houseLeft.y, candidate.houseRight.y) &&
    Math.max(candidate.houseLeft.y, candidate.houseRight.y) < candidate.hogCenter.y &&
    candidate.houseLeft.x < candidate.houseRight.x &&
    buildSheetHomography(candidate) !== null;

  if (!valid) {
    return {
      points: fallback,
      confidence: 0,
      message: 'Repères par défaut chargés : ajustez les 4 points sur la glace.',
    };
  }

  const confidence = hog && house ? Math.min(0.95, 0.55 + hog.score * 0.4) : 0.4;
  const message =
    hog && house
      ? 'Repères pré-positionnés : vérifiez et ajustez au besoin.'
      : 'Détection partielle : affinez les repères manquants du doigt.';

  return { points: candidate, confidence, message };
}
