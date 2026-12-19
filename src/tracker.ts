import {
  applyHomography,
  buildSheetHomography,
  interpolateForwardCrossing,
  scaleCalibration,
  SHEET_CONSTANTS,
  type CalibrationPoints,
  type Point2D,
  type SheetHomography,
} from './geometry';

export type TrackerState = 'NO_BG' | 'READY' | 'TIMING' | 'COOLDOWN';

export interface StoneDetection {
  sheetX: number;
  sheetY: number;
  imageX: number;
  imageY: number;
  pixelCount: number;
  widthM: number;
}

export interface SplitMeasurement {
  id: number;
  splitSec: number;
  avgSpeedMps: number;
  tBack: number;
  tHog: number;
  recordedAtMs: number;
}

export interface FrameProcessResult {
  state: TrackerState;
  detection: StoneDetection | null;
  liveElapsedSec: number | null;
  completedSplit: SplitMeasurement | null;
  lastSplit: SplitMeasurement | null;
}

export interface TrackerOptions {
  /** Seuil d'assombrissement par rapport à la glace normalisée (granit / ombre sous la pierre) */
  darkDropThreshold?: number;
  /** Seuil de décalage chromatique (poignée jaune / rouge sur glace blanche) */
  chromaThreshold?: number;
  /** Demi-largeur du couloir analysé (mètres) */
  corridorHalfWidthM?: number;
  /** Y minimal du couloir (derrière la back line, mètres) */
  corridorMinYM?: number;
  /** Y maximal du couloir (au-delà de la hog line, mètres) */
  corridorMaxYM?: number;
  /** Vitesse minimale vers l'avant pour déclencher le chronomètre (m/s) */
  minTriggerSpeedMps?: number;
  /** Durée maximale d'un split valide (s) */
  maxSplitSec?: number;
  /** Durée minimale d'un split valide (s) */
  minSplitSec?: number;
  /** Temps sans détection avant annulation d'un lancer en cours (s) */
  lostTimeoutSec?: number;
  /** Temps sans pierre ou après passage avant réarmement automatique (s) */
  cooldownClearSec?: number;
  /** Taux d'adaptation lente du fond en mode READY (0 pour désactiver) */
  bgLearnRate?: number;
}

const DEFAULT_OPTIONS: Required<TrackerOptions> = {
  darkDropThreshold: 24,
  chromaThreshold: 20,
  corridorHalfWidthM: 2.25,
  corridorMinYM: -3.4,
  corridorMaxYM: 7.8,
  minTriggerSpeedMps: 0.35,
  maxSplitSec: 8.5,
  minSplitSec: 1.2,
  lostTimeoutSec: 1.4,
  cooldownClearSec: 0.65,
  bgLearnRate: 0.004,
};

const BIN_STEP_M = 0.08;

/**
 * Détecteur de pierre et automate de chronométrage temps réel (back line -> hog line)
 * conçu pour une caméra fixe regardant le lanceur depuis quelques mètres après la hog line.
 * Compense automatiquement les variations d'exposition du téléphone sur la glace blanche.
 */
export class SplitTracker {
  private readonly opts: Required<TrackerOptions>;
  private width = 0;
  private height = 0;
  private calNormalized: CalibrationPoints | null = null;
  private homography: SheetHomography | null = null;

  // LUT précalculées par pixel
  private inCorridor: Uint8Array | null = null;
  private pixelSheetX: Float32Array | null = null;
  private pixelSheetY: Float32Array | null = null;

  // Modèle de fond (glace vide) + tampon court pour filtrer les objets statiques / dérives caméra
  private bgR: Float32Array | null = null;
  private bgG: Float32Array | null = null;
  private bgB: Float32Array | null = null;
  private bgLuma: Float32Array | null = null;
  private recentFrames: Array<{ t: number; luma: Uint8Array }> = [];
  private fgMask: Uint8Array | null = null;
  private cleanMask: Uint8Array | null = null;

  // État de suivi et automate
  private state: TrackerState = 'NO_BG';
  private prevObs: { y: number; x: number; t: number } | null = null;
  private smoothVy = 0;
  private tBack: number | null = null;
  private maxTimingY = -Infinity;
  private lastProgressTime = 0;
  private lastDetTime: number | null = null;
  private cooldownSince: number | null = null;
  private nextMeasurementId = 1;
  private lastSplit: SplitMeasurement | null = null;

  constructor(options: TrackerOptions = {}) {
    this.opts = { ...DEFAULT_OPTIONS, ...options };
  }

  public getState(): TrackerState {
    return this.state;
  }

  public getLastSplit(): SplitMeasurement | null {
    return this.lastSplit;
  }

  public hasBackground(): boolean {
    return this.bgR !== null;
  }

  public setCalibration(calNormalized: CalibrationPoints): boolean {
    this.calNormalized = calNormalized;
    if (this.width > 0 && this.height > 0) {
      return this.rebuildCorridorLut();
    }
    return buildSheetHomography(calNormalized) !== null;
  }

  public captureBackground(rgba: Uint8ClampedArray, width: number, height: number): void {
    this.ensureDimensions(width, height);
    const n = width * height;
    this.bgR = new Float32Array(n);
    this.bgG = new Float32Array(n);
    this.bgB = new Float32Array(n);
    this.bgLuma = new Float32Array(n);

    for (let i = 0; i < n; i++) {
      const o = i * 4;
      const r = rgba[o];
      const g = rgba[o + 1];
      const b = rgba[o + 2];
      this.bgR[i] = r;
      this.bgG[i] = g;
      this.bgB[i] = b;
      this.bgLuma[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    }

    this.resetRunState();
    this.state = 'READY';
  }

  public resetRunState(): void {
    this.prevObs = null;
    this.smoothVy = 0;
    this.tBack = null;
    this.maxTimingY = -Infinity;
    this.lastProgressTime = 0;
    this.lastDetTime = null;
    this.cooldownSince = null;
    this.recentFrames = [];
    this.state = this.bgR ? 'READY' : 'NO_BG';
  }

  private ensureDimensions(width: number, height: number): void {
    if (this.width === width && this.height === height) return;
    this.width = width;
    this.height = height;
    const n = width * height;
    this.fgMask = new Uint8Array(n);
    this.cleanMask = new Uint8Array(n);
    this.bgR = null;
    this.bgG = null;
    this.bgB = null;
    this.bgLuma = null;
    this.recentFrames = [];
    this.state = 'NO_BG';
    if (this.calNormalized) {
      this.rebuildCorridorLut();
    }
  }

  private rebuildCorridorLut(): boolean {
    if (!this.calNormalized || this.width <= 0 || this.height <= 0) return false;
    const scaled = scaleCalibration(this.calNormalized, this.width, this.height);
    const homography = buildSheetHomography(scaled);
    if (!homography) return false;
    this.homography = homography;

    const n = this.width * this.height;
    const inCorridor = new Uint8Array(n);
    const pixelSheetX = new Float32Array(n);
    const pixelSheetY = new Float32Array(n);
    const m = homography.imageToSheet;

    for (let y = 0; y < this.height; y++) {
      const rowOffset = y * this.width;
      for (let x = 0; x < this.width; x++) {
        const w = m[6] * x + m[7] * y + m[8];
        if (Math.abs(w) < 1e-7) continue;
        const sx = (m[0] * x + m[1] * y + m[2]) / w;
        const sy = (m[3] * x + m[4] * y + m[5]) / w;
        const idx = rowOffset + x;
        pixelSheetX[idx] = sx;
        pixelSheetY[idx] = sy;
        if (
          Math.abs(sx) <= this.opts.corridorHalfWidthM &&
          sy >= this.opts.corridorMinYM &&
          sy <= this.opts.corridorMaxYM
        ) {
          inCorridor[idx] = 1;
        }
      }
    }

    this.inCorridor = inCorridor;
    this.pixelSheetX = pixelSheetX;
    this.pixelSheetY = pixelSheetY;
    return true;
  }

  public processFrame(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    timestampSec: number,
  ): FrameProcessResult {
    this.ensureDimensions(width, height);

    if (!this.bgR || !this.bgG || !this.bgB || !this.bgLuma) {
      this.captureBackground(rgba, width, height);
    }

    if (!this.inCorridor || !this.pixelSheetX || !this.pixelSheetY || !this.homography) {
      return {
        state: this.state,
        detection: null,
        liveElapsedSec: null,
        completedSplit: null,
        lastSplit: this.lastSplit,
      };
    }

    const detection = this.detectLeadingStone(rgba, timestampSec);

    if (this.state === 'READY' && !detection && this.opts.bgLearnRate > 0) {
      this.adaptBackground(rgba, this.opts.bgLearnRate);
    }

    return this.stepStateMachine(detection, timestampSec);
  }

  private adaptBackground(rgba: Uint8ClampedArray, alpha: number): void {
    const bgR = this.bgR!;
    const bgG = this.bgG!;
    const bgB = this.bgB!;
    const bgLuma = this.bgLuma!;
    const inCorridor = this.inCorridor!;
    const inv = 1 - alpha;
    const n = this.width * this.height;
    for (let i = 0; i < n; i++) {
      if (!inCorridor[i]) continue;
      const o = i * 4;
      bgR[i] = bgR[i] * inv + rgba[o] * alpha;
      bgG[i] = bgG[i] * inv + rgba[o + 1] * alpha;
      bgB[i] = bgB[i] * inv + rgba[o + 2] * alpha;
      bgLuma[i] = 0.299 * bgR[i] + 0.587 * bgG[i] + 0.114 * bgB[i];
    }
  }

  /**
   * Estime le ratio médian d'exposition entre l'image courante et la glace de référence
   * pour ignorer les variations d'auto-exposition des téléphones.
   */
  private estimateExposureGain(rgba: Uint8ClampedArray): number {
    const inCorridor = this.inCorridor!;
    const bgLuma = this.bgLuma!;
    const n = this.width * this.height;
    const ratios: number[] = [];

    for (let i = 0; i < n; i += 17) {
      if (!inCorridor[i]) continue;
      const bl = bgLuma[i];
      if (bl < 110) continue; // Ne mesure le gain que sur la glace claire
      const o = i * 4;
      const curL = 0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2];
      ratios.push(curL / bl);
    }

    if (ratios.length < 16) return 1;
    ratios.sort((a, b) => a - b);
    const median = ratios[Math.floor(ratios.length * 0.5)];
    return Math.min(1.45, Math.max(0.65, median));
  }

  /**
   * Isole la pierre en tête (bord avant au contact de la glace = plus grand Y).
   * Insensible à l'auto-exposition grâce au gain médian, et protégé contre les petits tremblements
   * en exigeant un bloc cohérent dans le couloir (et proche de la trajectoire en cours de chronométrage).
   */
  private detectLeadingStone(rgba: Uint8ClampedArray, t: number): StoneDetection | null {
    const { width, height } = this;
    const inCorridor = this.inCorridor!;
    const pixelSheetX = this.pixelSheetX!;
    const pixelSheetY = this.pixelSheetY!;
    const bgR = this.bgR!;
    const bgG = this.bgG!;
    const bgB = this.bgB!;
    const bgLuma = this.bgLuma!;
    const fgMask = this.fgMask!;
    const cleanMask = this.cleanMask!;

    const gain = this.estimateExposureGain(rgba);
    const darkThresh = this.opts.darkDropThreshold;
    const chromaThresh = this.opts.chromaThreshold;

    // Construit la luminance courante et récupère l'image d'il y a ~0.15 s pour filtrer le bruit statique
    const n = width * height;
    const curLumaBuf = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      curLumaBuf[i] = (0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2]) | 0;
    }

    let refLuma: Uint8Array | null = null;
    for (let k = this.recentFrames.length - 1; k >= 0; k--) {
      const dtRef = t - this.recentFrames[k].t;
      if (dtRef >= 0.10) {
        refLuma = this.recentFrames[k].luma;
        break;
      }
    }
    this.recentFrames.push({ t, luma: curLumaBuf });
    while (this.recentFrames.length > 2 && t - this.recentFrames[0].t > 0.35) {
      this.recentFrames.shift();
    }

    // Si on dispose d'une image récente, estime son léger décalage d'exposition
    let recentGain = 1;
    if (refLuma) {
      const ratios: number[] = [];
      for (let i = 0; i < n; i += 19) {
        if (!inCorridor[i]) continue;
        const rl = refLuma[i];
        if (rl < 110) continue;
        ratios.push(curLumaBuf[i] / rl);
      }
      if (ratios.length >= 16) {
        ratios.sort((a, b) => a - b);
        recentGain = Math.min(1.25, Math.max(0.8, ratios[Math.floor(ratios.length * 0.5)]));
      }
    }

    fgMask.fill(0);
    let rawCount = 0;

    for (let i = 0; i < n; i++) {
      if (!inCorridor[i]) continue;
      const o = i * 4;
      const r = rgba[o];
      const g = rgba[o + 1];
      const b = rgba[o + 2];
      const curL = curLumaBuf[i];
      const expL = bgLuma[i] * gain;

      // 1) Objet nettement plus sombre que la glace (granit, lanceur)
      const darkDrop = expL - curL;
      // 2) Décalage chromatique fort (poignée jaune ou rouge), insensible aux variations de luminosité
      const dRG = Math.abs((r - g) - (bgR[i] - bgG[i]) * gain);
      const dRB = Math.abs((r - b) - (bgR[i] - bgB[i]) * gain);
      const dGB = Math.abs((g - b) - (bgG[i] - bgB[i]) * gain);
      const isChroma = dRG > chromaThresh || dRB > chromaThresh || dGB > chromaThresh;

      if (darkDrop > darkThresh || isChroma) {
        // Exige aussi un mouvement réel par rapport à il y a ~0.15 s (élimine dérive caméra et objets immobiles)
        if (!refLuma || isChroma) {
          fgMask[i] = 1;
          rawCount++;
        } else {
          const motionDrop = refLuma[i] * recentGain - curL;
          if (motionDrop > 16 || Math.abs(motionDrop) > 22) {
            fgMask[i] = 1;
            rawCount++;
          }
        }
      }
    }

    if (rawCount < 6) return null;

    // Fenêtre de recherche :
    // - En READY : on surveille uniquement la zone de départ (hack -> maison) pour ne pas être parasité par la hog line
    // - En TIMING : on suit un couloir prédictif autour de la pierre en mouvement (Y et X)
    const minY = this.opts.corridorMinYM;
    const maxY = this.opts.corridorMaxYM;
    let searchMinY = minY;
    let searchMaxY = maxY;
    let searchMinX = -this.opts.corridorHalfWidthM;
    let searchMaxX = this.opts.corridorHalfWidthM;

    if (this.state === 'READY') {
      searchMaxY = Math.min(maxY, SHEET_CONSTANTS.Y_BACK_M + 1.2);
    } else if (this.state === 'TIMING' && this.prevObs) {
      const dt = Math.max(0.01, Math.min(0.5, t - this.prevObs.t));
      const predY = this.prevObs.y + Math.max(0.5, this.smoothVy) * dt;
      searchMinY = Math.max(minY, this.prevObs.y - 0.5);
      searchMaxY = Math.min(maxY, predY + 1.4);
      searchMinX = Math.max(-this.opts.corridorHalfWidthM, this.prevObs.x - 0.85);
      searchMaxX = Math.min(this.opts.corridorHalfWidthM, this.prevObs.x + 0.85);
    }

    cleanMask.fill(0);
    const numBins = Math.ceil((maxY - minY) / BIN_STEP_M) + 1;
    const binCounts = new Int32Array(numBins);

    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const idx = row + x;
        if (!fgMask[idx]) continue;
        const neighbors =
          fgMask[idx - 1] +
          fgMask[idx + 1] +
          fgMask[idx - width] +
          fgMask[idx + width];
        if (neighbors >= 2) {
          cleanMask[idx] = 1;
          const sy = pixelSheetY[idx];
          const sx = pixelSheetX[idx];
          if (sy >= searchMinY && sy <= searchMaxY && sx >= searchMinX && sx <= searchMaxX) {
            const b = Math.floor((sy - minY) / BIN_STEP_M);
            if (b >= 0 && b < numBins) {
              binCounts[b]++;
            }
          }
        }
      }
    }

    // Cherche la première tranche solide en tête (en exigeant un minimum de pixels adapté à la perspective)
    let leadingBin = -1;
    for (let b = numBins - 1; b >= 1; b--) {
      const yM = minY + b * BIN_STEP_M;
      const minBinPixels = yM > 3.5 ? 5 : 2;
      const minSlicePixels = yM > 3.5 ? 24 : 6;
      const sliceCount = binCounts[b] + binCounts[b - 1] + (b >= 2 ? binCounts[b - 2] : 0);
      if (binCounts[b] >= minBinPixels && sliceCount >= minSlicePixels) {
        leadingBin = b;
        break;
      }
    }

    if (leadingBin < 0) return null;

    const yLeadMax = minY + (leadingBin + 1) * BIN_STEP_M;
    const ySliceMin = yLeadMax - 0.38;

    const rawPts: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < n; i++) {
      if (!cleanMask[i]) continue;
      const sy = pixelSheetY[i];
      const sx = pixelSheetX[i];
      if (sy >= ySliceMin && sy <= yLeadMax && sx >= searchMinX && sx <= searchMaxX) {
        rawPts.push({ x: sx, y: sy });
      }
    }

    if (rawPts.length < 6) return null;

    // Isole le noyau le plus dense en X (fenêtre de 0.55 m = taille d'une pierre avec marge)
    // afin d'ignorer un balai stabilisateur ou un spectateur sur le côté au même Y.
    rawPts.sort((a, b) => a.x - b.x);
    const windowM = 0.55;
    let bestStart = 0;
    let bestEnd = 0;
    let bestScore = -1;
    let right = 0;

    for (let left = 0; left < rawPts.length; left++) {
      while (right < rawPts.length && rawPts[right].x - rawPts[left].x <= windowM) {
        right++;
      }
      const count = right - left;
      const midX = (rawPts[left].x + rawPts[right - 1].x) * 0.5;
      // En mode READY, légère préférence pour la zone centrale où part le lanceur
      const centerBonus = this.state === 'READY' ? 1 - 0.25 * Math.min(1, Math.abs(midX) / 2.0) : 1;
      const score = count * centerBonus;
      if (score > bestScore) {
        bestScore = score;
        bestStart = left;
        bestEnd = right;
      }
    }

    const cluster = rawPts.slice(bestStart, bestEnd);
    if (cluster.length < 6) return null;

    const xs = cluster.map((p) => p.x);
    const ys = cluster.map((p) => p.y).sort((a, b) => a - b);

    const xLow = xs[Math.floor(xs.length * 0.1)];
    const xHigh = xs[Math.min(xs.length - 1, Math.floor(xs.length * 0.9))];
    const widthM = xHigh - xLow;

    if (widthM < 0.06) return null;

    const sheetX = xs[Math.floor(xs.length * 0.5)];
    const sheetY = ys[Math.min(ys.length - 1, Math.floor(ys.length * 0.92))];

    const imgPt: Point2D | null = applyHomography(this.homography!.sheetToImage, {
      x: sheetX,
      y: sheetY,
    });
    if (!imgPt) return null;

    return {
      sheetX,
      sheetY,
      imageX: imgPt.x / width,
      imageY: imgPt.y / height,
      pixelCount: cluster.length,
      widthM,
    };
  }

  private stepStateMachine(
    detection: StoneDetection | null,
    t: number,
  ): FrameProcessResult {
    let completedSplit: SplitMeasurement | null = null;
    const { Y_BACK_M, Y_HOG_M, SPLIT_DISTANCE_M } = SHEET_CONSTANTS;

    let validDet = detection;
    if (validDet && this.prevObs) {
      const dt = t - this.prevObs.t;
      if (dt > 0 && dt < 0.25) {
        const instVy = (validDet.sheetY - this.prevObs.y) / dt;
        if (Math.abs(instVy) > 9.0) {
          validDet = null;
        }
      }
    }

    if (validDet) {
      this.lastDetTime = t;
    }

    if (this.state === 'READY') {
      if (validDet && this.prevObs) {
        const dt = t - this.prevObs.t;
        if (dt > 0 && dt < 0.5) {
          const vy = (validDet.sheetY - this.prevObs.y) / dt;
          this.smoothVy = this.smoothVy === 0 ? vy : this.smoothVy * 0.4 + vy * 0.6;

          const crossBack = interpolateForwardCrossing(
            this.prevObs.y,
            this.prevObs.t,
            validDet.sheetY,
            t,
            Y_BACK_M,
          );

          if (
            crossBack !== null &&
            this.prevObs.y >= Y_BACK_M - 1.6 &&
            Math.max(vy, this.smoothVy) >= this.opts.minTriggerSpeedMps
          ) {
            this.tBack = crossBack;
            this.maxTimingY = validDet.sheetY;
            this.lastProgressTime = t;
            this.state = 'TIMING';
          }
        }
      }
    } else if (this.state === 'TIMING') {
      const elapsed = this.tBack !== null ? t - this.tBack : 0;

      if (validDet && this.prevObs && this.tBack !== null) {
        const dt = t - this.prevObs.t;
        if (dt > 0 && dt < 0.5) {
          const vy = (validDet.sheetY - this.prevObs.y) / dt;
          if (vy > 0 && vy < 7.0) {
            this.smoothVy = this.smoothVy * 0.5 + vy * 0.5;
          }
        }

        if (validDet.sheetY >= this.maxTimingY + 0.18) {
          this.maxTimingY = validDet.sheetY;
          this.lastProgressTime = t;
        }

        if (validDet.sheetY < Y_BACK_M - 0.35) {
          this.tBack = null;
          this.state = 'READY';
        } else {
          const crossHog = interpolateForwardCrossing(
            this.prevObs.y,
            this.prevObs.t,
            validDet.sheetY,
            t,
            Y_HOG_M,
          );
          if (crossHog !== null) {
            const splitSec = crossHog - this.tBack;
            if (splitSec >= this.opts.minSplitSec && splitSec <= this.opts.maxSplitSec) {
              completedSplit = {
                id: this.nextMeasurementId++,
                splitSec,
                avgSpeedMps: SPLIT_DISTANCE_M / splitSec,
                tBack: this.tBack,
                tHog: crossHog,
                recordedAtMs: Date.now(),
              };
              this.lastSplit = completedSplit;
              this.state = 'COOLDOWN';
              this.cooldownSince = t;
            } else {
              this.state = 'READY';
            }
            this.tBack = null;
          }
        }
      }

      if (this.state === 'TIMING') {
        const lostSec = this.lastDetTime !== null ? t - this.lastDetTime : 0;
        const stallSec = t - this.lastProgressTime;
        if (
          lostSec > this.opts.lostTimeoutSec ||
          stallSec > 0.65 ||
          elapsed > this.opts.maxSplitSec + 0.5
        ) {
          this.tBack = null;
          this.state = 'READY';
        }
      }
    } else if (this.state === 'COOLDOWN') {
      const newStoneAtHack = validDet !== null && validDet.sheetY < Y_BACK_M - 0.15;
      const clearedZone =
        validDet === null &&
        this.lastDetTime !== null &&
        t - this.lastDetTime >= this.opts.cooldownClearSec;
      const pastHogAndClear =
        validDet !== null &&
        validDet.sheetY > Y_HOG_M + 0.8 &&
        this.cooldownSince !== null &&
        t - this.cooldownSince >= 1.2;

      if (newStoneAtHack || clearedZone || pastHogAndClear) {
        this.state = 'READY';
        this.cooldownSince = null;
        this.smoothVy = 0;
      }
    }

    if (validDet) {
      this.prevObs = { y: validDet.sheetY, x: validDet.sheetX, t };
    } else if (this.prevObs && t - this.prevObs.t > 0.6) {
      this.prevObs = null;
      this.smoothVy = 0;
    }

    return {
      state: this.state,
      detection: validDet,
      liveElapsedSec: this.state === 'TIMING' && this.tBack !== null ? Math.max(0, t - this.tBack) : null,
      completedSplit,
      lastSplit: this.lastSplit,
    };
  }
}
