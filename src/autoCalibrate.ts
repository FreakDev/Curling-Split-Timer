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
    if ((isRed || isBluePurple) && stats.sat > 0.08 && stats.luma > 70 && stats.luma < 215) {
      isHouseColor[i] = 1;
    }
  }

  return { width, height, luma, isColored, isHouseColor };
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
 */
function detectHogLine(info: IceAnalysis): DetectedLine | null {
  const { width, height, luma, isColored } = info;
  const cx = width * 0.5;
  const yStart = Math.floor(height * 0.46);
  const yEnd = Math.floor(height * 0.94);
  const xMargin = Math.floor(width * 0.04);
  const iceOffset = Math.max(6, Math.round(height * 0.055));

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
        const surround = (luma[ay * width + ax] + luma[by * width + bx]) * 0.5;

        if (surround > 135) {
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
 * Repère la maison au-dessus de la hog line et estime ses extrémités gauche, droite et arrière
 * en tenant compte d'une éventuelle inclinaison latérale (caméra sur le côté de la piste).
 */
function detectHouseGeometry(info: IceAnalysis, hog: DetectedLine | null): HouseGeometry | null {
  const { width, height, isHouseColor } = info;
  const cx = width * 0.5;
  const yStart = Math.floor(height * 0.12);
  const defaultLimit = Math.floor(height * 0.56);
  const xMinSearch = Math.floor(width * 0.03);
  const xMaxSearch = Math.floor(width * 0.97);

  // Masque dynamique au-dessus de la hog line inclinée (avec marge de sécurité)
  const marginAboveHog = height * 0.08;
  const maxYAtX = (x: number): number => {
    if (!hog) return defaultLimit;
    return Math.min(height - 4, Math.floor(hog.yCenter + hog.slope * (x - cx) - marginAboveHog));
  };

  const rowCounts = new Int32Array(height);
  const rowSpan = new Int32Array(height);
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
    rowCounts[y] = cnt;
    rowSpan[y] = first >= 0 ? last - first : 0;
  }

  let bestRow = yStart;
  let bestRowScore = 0;
  const rowWin = Math.max(3, Math.floor(height * 0.025));
  for (let y = yStart + rowWin; y < height - 10 - rowWin; y++) {
    let s = 0;
    for (let dy = -rowWin; dy <= rowWin; dy++) {
      if (rowSpan[y + dy] >= width * 0.18) {
        s += rowCounts[y + dy];
      }
    }
    if (s > bestRowScore) {
      bestRowScore = s;
      bestRow = y;
    }
  }

  if (bestRowScore < width * 0.30) return null;

  const minHouseRowPixels = Math.max(7, Math.floor(width * 0.10));
  let yBandTop = bestRow;
  let gap = 0;
  for (let y = bestRow; y >= yStart; y--) {
    if (rowCounts[y] < minHouseRowPixels) {
      gap++;
      if (gap >= Math.max(2, Math.floor(height * 0.018))) break;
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
      if (gap >= Math.max(2, Math.floor(height * 0.018))) break;
    } else {
      gap = 0;
      yBandBot = y;
    }
  }

  const colCounts = new Int32Array(width);
  for (let y = yBandTop; y <= yBandBot; y++) {
    const row = y * width;
    for (let x = xMinSearch; x < xMaxSearch; x++) {
      if (y < maxYAtX(x) && isHouseColor[row + x]) colCounts[x]++;
    }
  }

  let peakX = Math.floor(width * 0.5);
  let peakScore = 0;
  const win = Math.max(5, Math.floor(width * 0.08));
  for (let x = xMinSearch + win; x < xMaxSearch - win; x++) {
    let sum = 0;
    for (let dx = -win; dx <= win; dx++) sum += colCounts[x + dx];
    const centerBias = 1 - 0.25 * Math.abs(x / width - 0.5);
    const weighted = sum * centerBias;
    if (weighted > peakScore) {
      peakScore = weighted;
      peakX = x;
    }
  }

  if (peakScore < 16) return null;

  let leftBound = peakX;
  let emptyRun = 0;
  for (let x = peakX; x >= xMinSearch; x--) {
    if (colCounts[x] === 0) {
      emptyRun++;
      if (emptyRun >= Math.max(4, Math.floor(width * 0.03))) break;
    } else {
      emptyRun = 0;
      leftBound = x;
    }
  }

  let rightBound = peakX;
  emptyRun = 0;
  for (let x = peakX; x < xMaxSearch; x++) {
    if (colCounts[x] === 0) {
      emptyRun++;
      if (emptyRun >= Math.max(4, Math.floor(width * 0.03))) break;
    } else {
      emptyRun = 0;
      rightBound = x;
    }
  }

  const pts: Point2D[] = [];
  for (let y = yBandTop; y <= yBandBot; y++) {
    const row = y * width;
    for (let x = leftBound; x <= rightBound; x++) {
      if (y < maxYAtX(x) && isHouseColor[row + x]) {
        pts.push({ x, y });
      }
    }
  }

  if (pts.length < 35) return null;

  const byX = [...pts].sort((a, b) => a.x - b.x);
  const byY = [...pts].sort((a, b) => a.y - b.y);
  const lowIdx = Math.floor(pts.length * 0.02);
  const highIdx = Math.min(pts.length - 1, Math.floor(pts.length * 0.98));

  const xMin = byX[lowIdx].x;
  const xMax = byX[highIdx].x;
  const yMin = byY[lowIdx].y;
  const yMax = byY[highIdx].y;

  if (xMax - xMin < width * 0.12 || yMax - yMin < height * 0.035) {
    return null;
  }

  // Extrémités gauche et droite de l'ellipse de la maison (acceptent des Y différents en vue latérale)
  const sideSliceCount = Math.max(5, Math.floor(pts.length * 0.05));
  const leftYs = byX.slice(0, sideSliceCount).map((p) => p.y);
  const rightYs = byX.slice(pts.length - sideSliceCount).map((p) => p.y);
  let leftY = median(leftYs);
  let rightY = median(rightYs);

  // Cohérence avec la pente de la hog line (la tee line s'incline dans le même sens, atténuée par la distance)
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

  // Sommet arrière (back line) : médiane en X des pixels les plus hauts de la maison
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

  // Position du centre de la hog line : milieu réel des pixels de la bande détectée
  // (stable même en fort angle oblique, sans amplifier le bruit de la maison)
  let hogCenter: Point2D = {
    x: house ? house.center.x / width : fallback.hogCenter.x,
    y: fallback.hogCenter.y,
  };
  if (hog) {
    const cxPx = width * 0.5;
    const hx = Math.abs(hog.slope) < 0.08 && house ? house.center.x : hog.midX;
    const hy = hog.yCenter + hog.slope * (hx - cxPx);
    hogCenter = {
      x: Math.min(0.95, Math.max(0.05, hx / width)),
      y: Math.min(0.96, Math.max(Math.max(houseLeft.y, houseRight.y) + 0.10, hy / height)),
    };
  }

  // Projette l'axe long (hogCenter -> centre de la maison) vers l'arrière pour placer backCenter.x sans dérive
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
