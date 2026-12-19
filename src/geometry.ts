export interface Point2D {
  x: number;
  y: number;
}

/**
 * Quatre repères standard de la glace (dimensions WCF en mètres) :
 * - Origine (0, 0) au bouton (intersection tee line / ligne centrale)
 * - +Y vers la hog line et la caméra
 * - +X vers la droite de l'image (vue depuis la hog line vers le hack)
 */
export interface CalibrationPoints {
  /** Intersection back line & ligne centrale : (0, -1.8288 m) */
  backCenter: Point2D;
  /** Intersection hog line & ligne centrale : (0, +6.4008 m) */
  hogCenter: Point2D;
  /** Bord gauche du cercle 12 pieds sur la tee line : (-1.8288 m, 0) */
  houseLeft: Point2D;
  /** Bord droit du cercle 12 pieds sur la tee line : (+1.8288 m, 0) */
  houseRight: Point2D;
}

export type CalibrationKey = keyof CalibrationPoints;

export const SHEET_CONSTANTS = {
  /** 6 pieds en mètres (rayon du cercle 12 pieds / distance tee -> back) */
  HOUSE_RADIUS_M: 1.8288,
  /** 4 pieds en mètres (cercle 8 pieds) */
  EIGHT_FOOT_RADIUS_M: 1.2192,
  /** 2 pieds en mètres (cercle 4 pieds) */
  FOUR_FOOT_RADIUS_M: 0.6096,
  /** Position Y de la back line (mètres) */
  Y_BACK_M: -1.8288,
  /** Position Y de la tee line (mètres) */
  Y_TEE_M: 0,
  /** Position Y de la hog line (21 pieds devant la tee line, en mètres) */
  Y_HOG_M: 6.4008,
  /** Distance totale back line -> hog line (27 pieds = 8.2296 m) */
  SPLIT_DISTANCE_M: 8.2296,
  /** Demi-largeur standard d'une piste (4.75 m / 2) */
  SHEET_HALF_WIDTH_M: 2.375,
  /** Diamètre réglementaire d'une pierre de curling (~29.1 cm) */
  STONE_DIAMETER_M: 0.291,
} as const;

export const SHEET_WORLD_ANCHORS: Record<CalibrationKey, Point2D> = {
  backCenter: { x: 0, y: SHEET_CONSTANTS.Y_BACK_M },
  hogCenter: { x: 0, y: SHEET_CONSTANTS.Y_HOG_M },
  houseLeft: { x: -SHEET_CONSTANTS.HOUSE_RADIUS_M, y: SHEET_CONSTANTS.Y_TEE_M },
  houseRight: { x: SHEET_CONSTANTS.HOUSE_RADIUS_M, y: SHEET_CONSTANTS.Y_TEE_M },
};

export type Mat3 = [
  number, number, number,
  number, number, number,
  number, number, number,
];

export interface SheetHomography {
  /** Glace (mètres) -> Image (pixels ou coords normalisées) */
  sheetToImage: Mat3;
  /** Image -> Glace (mètres) */
  imageToSheet: Mat3;
}

/** Résout un système linéaire Ax = b par élimination de Gauss avec pivot partiel. */
function solveLinearSystem(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r][col]);
      if (v > maxVal) {
        maxVal = v;
        pivotRow = r;
      }
    }
    if (maxVal < 1e-10) return null;
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }

    const pivot = M[col][col];
    for (let j = col; j <= n; j++) {
      M[col][j] /= pivot;
    }
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) {
        M[r][j] -= factor * M[col][j];
      }
    }
  }

  return M.map((row) => row[n]);
}

/** Calcule l'homographie 3x3 (h33 = 1) mappant src[i] -> dst[i] pour 4 points non colinéaires. */
export function computeHomographyMatrix(src: Point2D[], dst: Point2D[]): Mat3 | null {
  if (src.length !== 4 || dst.length !== 4) return null;
  const A: number[][] = [];
  const b: number[] = [];

  for (let i = 0; i < 4; i++) {
    const { x, y } = src[i];
    const { x: u, y: v } = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }

  const h = solveLinearSystem(A, b);
  if (!h) return null;
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

export function invertMat3(m: Mat3): Mat3 | null {
  const [a, b, c, d, e, f, g, h, i] = m;
  const c00 = e * i - f * h;
  const c01 = -(d * i - f * g);
  const c02 = d * h - e * g;
  const c10 = -(b * i - c * h);
  const c11 = a * i - c * g;
  const c12 = -(a * h - b * g);
  const c20 = b * f - c * e;
  const c21 = -(a * f - c * d);
  const c22 = a * e - b * d;

  const det = a * c00 + b * c01 + c * c02;
  if (Math.abs(det) < 1e-12) return null;
  const invDet = 1 / det;
  return [
    c00 * invDet, c10 * invDet, c20 * invDet,
    c01 * invDet, c11 * invDet, c21 * invDet,
    c02 * invDet, c12 * invDet, c22 * invDet,
  ];
}

export function applyHomography(m: Mat3, p: Point2D): Point2D | null {
  const w = m[6] * p.x + m[7] * p.y + m[8];
  if (Math.abs(w) < 1e-9) return null;
  return {
    x: (m[0] * p.x + m[1] * p.y + m[2]) / w,
    y: (m[3] * p.x + m[4] * p.y + m[5]) / w,
  };
}

/** Construit l'homographie bidirectionnelle à partir des 4 repères de calibration. */
export function buildSheetHomography(cal: CalibrationPoints): SheetHomography | null {
  const keys: CalibrationKey[] = ['backCenter', 'hogCenter', 'houseLeft', 'houseRight'];
  const worldPts = keys.map((k) => SHEET_WORLD_ANCHORS[k]);
  const imgPts = keys.map((k) => cal[k]);

  const sheetToImage = computeHomographyMatrix(worldPts, imgPts);
  if (!sheetToImage) return null;
  const imageToSheet = invertMat3(sheetToImage);
  if (!imageToSheet) return null;

  return { sheetToImage, imageToSheet };
}

/** Retourne des repères par défaut centrés dans le cadre (valeurs normalisées 0..1). */
export function createDefaultCalibration(): CalibrationPoints {
  return {
    backCenter: { x: 0.5, y: 0.28 },
    houseLeft: { x: 0.34, y: 0.37 },
    houseRight: { x: 0.66, y: 0.37 },
    hogCenter: { x: 0.5, y: 0.78 },
  };
}

/** Convertit une calibration normalisée (0..1) en coordonnées pixels d'une image WxH. */
export function scaleCalibration(cal: CalibrationPoints, width: number, height: number): CalibrationPoints {
  return {
    backCenter: { x: cal.backCenter.x * width, y: cal.backCenter.y * height },
    hogCenter: { x: cal.hogCenter.x * width, y: cal.hogCenter.y * height },
    houseLeft: { x: cal.houseLeft.x * width, y: cal.houseLeft.y * height },
    houseRight: { x: cal.houseRight.x * width, y: cal.houseRight.y * height },
  };
}

/**
 * Interpolation linéaire sous-trame du franchissement d'une ligne Y (en mètres glace)
 * dans le sens positif (back -> hog).
 */
export function interpolateForwardCrossing(
  yPrev: number,
  tPrev: number,
  yCurr: number,
  tCurr: number,
  yLine: number,
): number | null {
  if (yPrev < yLine && yCurr >= yLine && yCurr > yPrev && tCurr >= tPrev) {
    const alpha = (yLine - yPrev) / (yCurr - yPrev);
    return tPrev + alpha * (tCurr - tPrev);
  }
  return null;
}

/**
 * Échantillonne une courbe ou ligne en coordonnées glace et la projette en coordonnées image.
 */
export function projectSheetPolyline(homography: SheetHomography, sheetPoints: Point2D[]): Point2D[] {
  const out: Point2D[] = [];
  for (const pt of sheetPoints) {
    const p = applyHomography(homography.sheetToImage, pt);
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
      out.push(p);
    }
  }
  return out;
}

export function projectSheetCircle(
  homography: SheetHomography,
  radiusM: number,
  segments = 48,
): Point2D[] {
  const pts: Point2D[] = [];
  for (let i = 0; i <= segments; i++) {
    const theta = (i / segments) * Math.PI * 2;
    pts.push({
      x: Math.cos(theta) * radiusM,
      y: Math.sin(theta) * radiusM,
    });
  }
  return projectSheetPolyline(homography, pts);
}
