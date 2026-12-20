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
  /** Seuil de décalage chromatique (poignée jaune / rouge sur glace blanche ou pierre sur cercle coloré) */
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
const X_COL_STEP_M = 0.12;

interface RecentCorridorFrame {
  t: number;
  luma: Uint8Array;
  rg: Int8Array;
  rb: Int8Array;
}

interface CandidateStone {
  sheetX: number;
  sheetY: number;
  pixelCount: number;
  strongCount: number;
  widthM: number;
  meanDarkDrop: number;
  meanChroma: number;
  meanBgLuma: number;
  score: number;
}

/**
 * Détecteur de pierre et automate de chronométrage temps réel (back line -> hog line)
 * conçu pour une caméra fixe (de face ou décalée sur le côté) regardant le lanceur depuis après la hog line.
 * Compense l'auto-exposition, rejette les reflets de glace et la tête de balai,
 * et adapte dynamiquement ses seuils à la perspective locale de l'homographie.
 */
export class SplitTracker {
  private readonly opts: Required<TrackerOptions>;
  private width = 0;
  private height = 0;
  private calNormalized: CalibrationPoints | null = null;
  private homography: SheetHomography | null = null;

  // LUT précalculées par pixel + liste compacte du couloir
  private inCorridor: Uint8Array | null = null;
  private corridorIndices: Int32Array | null = null;
  private pixelSheetX: Float32Array | null = null;
  private pixelSheetY: Float32Array | null = null;

  // Géométrie locale précalculée par tranche Y (taille attendue d'une pierre en pixels)
  private numYBins = 0;
  private binStoneAreaPx: Float32Array | null = null;
  private binMetersPerPxY: Float32Array | null = null;

  // Modèle de fond (glace vide) + tampon court de mouvement dans le couloir
  private bgR: Float32Array | null = null;
  private bgG: Float32Array | null = null;
  private bgB: Float32Array | null = null;
  private bgLuma: Float32Array | null = null;
  private bgIceLuma = 200;
  private recentFrames: RecentCorridorFrame[] = [];
  private fgMask: Uint8Array | null = null;
  private cleanMask: Uint8Array | null = null;

  // État de suivi et automate
  private state: TrackerState = 'NO_BG';
  private prevObs: { y: number; x: number; t: number } | null = null;
  private trackX = 0;
  private smoothVy = 0;
  private smoothVx = 0;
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

    const brightSamples: number[] = [];
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      const r = rgba[o];
      const g = rgba[o + 1];
      const b = rgba[o + 2];
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      this.bgR[i] = r;
      this.bgG[i] = g;
      this.bgB[i] = b;
      this.bgLuma[i] = l;
      if (i % 19 === 0 && l > 120) {
        brightSamples.push(l);
      }
    }
    if (brightSamples.length >= 16) {
      brightSamples.sort((a, b) => a - b);
      this.bgIceLuma = brightSamples[Math.floor(brightSamples.length * 0.65)];
    } else {
      this.bgIceLuma = 200;
    }

    this.resetRunState();
    this.state = 'READY';
  }

  public resetRunState(): void {
    this.prevObs = null;
    this.trackX = 0;
    this.smoothVy = 0;
    this.smoothVx = 0;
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
    const indicesList: number[] = [];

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
          indicesList.push(idx);
        }
      }
    }

    this.inCorridor = inCorridor;
    this.corridorIndices = Int32Array.from(indicesList);
    this.pixelSheetX = pixelSheetX;
    this.pixelSheetY = pixelSheetY;
    this.recentFrames = [];

    // Précalcule la taille projetée d'une pierre (diamètre 0.291 m) à chaque tranche Y
    const minY = this.opts.corridorMinYM;
    const maxY = this.opts.corridorMaxYM;
    this.numYBins = Math.ceil((maxY - minY) / BIN_STEP_M) + 1;
    const binStoneAreaPx = new Float32Array(this.numYBins);
    const binMetersPerPxY = new Float32Array(this.numYBins);
    const stoneD = SHEET_CONSTANTS.STONE_DIAMETER_M;

    for (let b = 0; b < this.numYBins; b++) {
      const yM = minY + (b + 0.5) * BIN_STEP_M;
      const p0 = applyHomography(homography.sheetToImage, { x: 0, y: yM });
      const pX = applyHomography(homography.sheetToImage, { x: stoneD, y: yM });
      const pY = applyHomography(homography.sheetToImage, { x: 0, y: yM - stoneD });
      if (p0 && pX && pY) {
        const stoneWpx = Math.hypot(pX.x - p0.x, pX.y - p0.y);
        const stoneDpx = Math.hypot(pY.x - p0.x, pY.y - p0.y);
        binStoneAreaPx[b] = Math.max(4, 0.785 * stoneWpx * stoneDpx);
        binMetersPerPxY[b] = stoneDpx > 0.05 ? stoneD / stoneDpx : 0.4;
      } else {
        binStoneAreaPx[b] = 12;
        binMetersPerPxY[b] = 0.25;
      }
    }

    this.binStoneAreaPx = binStoneAreaPx;
    this.binMetersPerPxY = binMetersPerPxY;
    return true;
  }

  private getYBin(yM: number): number {
    const b = Math.floor((yM - this.opts.corridorMinYM) / BIN_STEP_M);
    return Math.max(0, Math.min(this.numYBins - 1, b));
  }

  private getMetersPerPxY(yM: number): number {
    if (!this.binMetersPerPxY || this.numYBins === 0) return 0.2;
    return this.binMetersPerPxY[this.getYBin(yM)];
  }

  private getExpectedStoneAreaPx(yM: number): number {
    if (!this.binStoneAreaPx || this.numYBins === 0) return 16;
    return this.binStoneAreaPx[this.getYBin(yM)];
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

    if (
      !this.inCorridor ||
      !this.corridorIndices ||
      !this.pixelSheetX ||
      !this.pixelSheetY ||
      !this.homography
    ) {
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
    const corridorIndices = this.corridorIndices!;
    const inv = 1 - alpha;
    for (let k = 0; k < corridorIndices.length; k++) {
      const i = corridorIndices[k];
      const o = i * 4;
      const r = bgR[i] * inv + rgba[o] * alpha;
      const g = bgG[i] * inv + rgba[o + 1] * alpha;
      const b = bgB[i] * inv + rgba[o + 2] * alpha;
      bgR[i] = r;
      bgG[i] = g;
      bgB[i] = b;
      bgLuma[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    }
  }

  /**
   * Estime le ratio médian d'exposition entre l'image courante et la glace de référence
   * pour ignorer les variations d'auto-exposition des téléphones.
   */
  private estimateExposureGain(rgba: Uint8ClampedArray): number {
    const corridorIndices = this.corridorIndices!;
    const bgLuma = this.bgLuma!;
    const ratios: number[] = [];
    const step = Math.max(1, Math.floor(corridorIndices.length / 400));

    for (let k = 0; k < corridorIndices.length; k += step) {
      const i = corridorIndices[k];
      const bl = bgLuma[i];
      if (bl < 110) continue;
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
   * Détecte la pierre en tête en séparant les candidats distincts selon X,
   * en exigeant un noyau sombre de granit (pour écarter reflets de glace et têtes de balai jaunes),
   * et en scorant la continuité de trajectoire en mode TIMING.
   */
  private detectLeadingStone(rgba: Uint8ClampedArray, t: number): StoneDetection | null {
    const { width, height } = this;
    const corridorIndices = this.corridorIndices!;
    const corridorLen = corridorIndices.length;
    if (corridorLen === 0) return null;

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
    const strongBrightIceDarkThresh = Math.max(darkThresh, 38);
    // Luminance maximale d'un corps en granit (écarte glace blanche découverte et tampons jaunes lumineux)
    const maxGraniteLuma = this.bgIceLuma * gain * 0.72;

    // Construit le tampon de mouvement uniquement sur les pixels du couloir
    const curLuma = new Uint8Array(corridorLen);
    const curRG = new Int8Array(corridorLen);
    const curRB = new Int8Array(corridorLen);

    for (let k = 0; k < corridorLen; k++) {
      const o = corridorIndices[k] * 4;
      const r = rgba[o];
      const g = rgba[o + 1];
      const b = rgba[o + 2];
      curLuma[k] = (0.299 * r + 0.587 * g + 0.114 * b) | 0;
      curRG[k] = Math.max(-127, Math.min(127, ((r - g) * 0.5) | 0));
      curRB[k] = Math.max(-127, Math.min(127, ((r - b) * 0.5) | 0));
    }

    // Choisit une image de référence ~0.28 s en arrière (suffisant même en sortie lente du hack)
    let refFrame: RecentCorridorFrame | null = null;
    let bestRefDist = Infinity;
    for (let f = this.recentFrames.length - 1; f >= 0; f--) {
      const dtRef = t - this.recentFrames[f].t;
      if (dtRef >= 0.10) {
        const dist = Math.abs(dtRef - 0.28);
        if (dist < bestRefDist) {
          bestRefDist = dist;
          refFrame = this.recentFrames[f];
        }
      }
    }
    this.recentFrames.push({ t, luma: curLuma, rg: curRG, rb: curRB });
    while (this.recentFrames.length > 2 && t - this.recentFrames[0].t > 0.50) {
      this.recentFrames.shift();
    }

    let recentGain = 1;
    if (refFrame) {
      const ratios: number[] = [];
      const step = Math.max(1, Math.floor(corridorLen / 350));
      for (let k = 0; k < corridorLen; k += step) {
        const rl = refFrame.luma[k];
        if (rl < 110) continue;
        ratios.push(curLuma[k] / rl);
      }
      if (ratios.length >= 16) {
        ratios.sort((a, b) => a - b);
        recentGain = Math.min(1.25, Math.max(0.8, ratios[Math.floor(ratios.length * 0.5)]));
      }
    }

    fgMask.fill(0);
    let rawCount = 0;

    for (let k = 0; k < corridorLen; k++) {
      const i = corridorIndices[k];
      const o = i * 4;
      const r = rgba[o];
      const g = rgba[o + 1];
      const b = rgba[o + 2];
      const l = curLuma[k];
      const expL = bgLuma[i] * gain;
      const darkDrop = expL - l;

      const dRG = Math.abs(r - g - (bgR[i] - bgG[i]) * gain);
      const dRB = Math.abs(r - b - (bgR[i] - bgB[i]) * gain);
      const dGB = Math.abs(g - b - (bgG[i] - bgB[i]) * gain);
      const chromaDiff = Math.max(dRG, dRB, dGB);

      const onBrightIce = expL > 150;
      const isDark = onBrightIce ? darkDrop > darkThresh : Math.abs(darkDrop) > darkThresh;
      const isChroma = chromaDiff > chromaThresh;
      if (!isDark && !isChroma) continue;

      // Vérifie un mouvement réel par rapport à ~0.28 s en arrière (supprime fantômes statiques et dérive caméra)
      if (refFrame) {
        const motionL = Math.abs(refFrame.luma[k] * recentGain - l);
        const motionC =
          Math.max(
            Math.abs(curRG[k] - refFrame.rg[k] * recentGain),
            Math.abs(curRB[k] - refFrame.rb[k] * recentGain),
          ) * 2;
        if (motionL <= 13 && motionC <= 18) continue;
      }

      // Classe le pixel : 2 = noyau solide de granit (sombre), 1 = faible / chroma pur (poignée ou balai clair)
      // Un pixel plus lumineux que maxGraniteLuma (glace blanche découverte ou tête de balai jaune vif)
      // n'est jamais compté comme granit solide, même au-dessus d'un cercle bleu foncé.
      const isGraniteDark = l <= maxGraniteLuma;
      const isStoneOverDarkBg =
        !onBrightIce &&
        isGraniteDark &&
        (Math.abs(darkDrop) > darkThresh * 0.85 || chromaDiff > chromaThresh);
      const isStrongGranite = onBrightIce
        ? isGraniteDark && darkDrop >= strongBrightIceDarkThresh
        : isStoneOverDarkBg;

      fgMask[i] = isStrongGranite ? 2 : 1;
      rawCount++;
    }

    if (rawCount < 4) return null;

    // Fenêtre de recherche :
    // - En READY : zone de départ (hack -> maison)
    // - En TIMING : couloir prédictif resserré en X autour de la pierre (exclut la tête de balai latérale)
    const minY = this.opts.corridorMinYM;
    const maxY = this.opts.corridorMaxYM;
    const halfW = this.opts.corridorHalfWidthM;
    let searchMinY = minY;
    let searchMaxY = maxY;
    let searchMinX = -halfW;
    let searchMaxX = halfW;
    let predX = 0;
    let predY = SHEET_CONSTANTS.Y_BACK_M;

    if (this.state === 'READY') {
      searchMaxY = Math.min(maxY, SHEET_CONSTANTS.Y_BACK_M + 1.2);
    } else if (this.state === 'TIMING' && this.prevObs) {
      const dt = Math.max(0.01, Math.min(0.7, t - this.prevObs.t));
      predY = this.prevObs.y + Math.max(0.5, this.smoothVy) * dt;
      predX = this.trackX + this.smoothVx * dt;
      const localDyPerPx = this.getMetersPerPxY(Math.max(minY, Math.min(maxY, predY)));
      searchMinY = Math.max(minY, this.prevObs.y - Math.max(0.35, 1.5 * localDyPerPx));
      searchMaxY = Math.min(maxY, predY + Math.max(1.0, 3.0 * localDyPerPx));
      const xHalf = Math.min(0.60, 0.38 + dt * 0.40);
      searchMinX = Math.max(-halfW, predX - xHalf);
      searchMaxX = Math.min(halfW, predX + xHalf);
    }

    // Nettoyage morphologique léger (4-connexité) et collecte des pixels dans la fenêtre
    cleanMask.fill(0);
    const numCols = Math.max(1, Math.ceil((searchMaxX - searchMinX) / X_COL_STEP_M));
    const numBins = this.numYBins;
    const colBinAll = new Int32Array(numCols * numBins);
    const colBinStrong = new Int32Array(numCols * numBins);
    const searchPixels: number[] = [];

    for (let k = 0; k < corridorLen; k++) {
      const idx = corridorIndices[k];
      const mVal = fgMask[idx];
      if (mVal === 0) continue;

      const py = (idx / width) | 0;
      const px = idx - py * width;
      if (px <= 0 || px >= width - 1 || py <= 0 || py >= height - 1) continue;

      const neighbors =
        (fgMask[idx - 1] > 0 ? 1 : 0) +
        (fgMask[idx + 1] > 0 ? 1 : 0) +
        (fgMask[idx - width] > 0 ? 1 : 0) +
        (fgMask[idx + width] > 0 ? 1 : 0);

      const sy = pixelSheetY[idx];
      const sx = pixelSheetX[idx];
      const expArea = this.getExpectedStoneAreaPx(sy);
      const minNeighbors = mVal === 2 && expArea < 12 ? 1 : 2;
      if (neighbors < minNeighbors) continue;

      cleanMask[idx] = mVal;

      if (sy >= searchMinY && sy <= searchMaxY && sx >= searchMinX && sx <= searchMaxX) {
        searchPixels.push(idx);
        const c = Math.min(numCols - 1, Math.max(0, Math.floor((sx - searchMinX) / X_COL_STEP_M)));
        const b = this.getYBin(sy);
        const cell = c * numBins + b;
        colBinAll[cell]++;
        if (mVal === 2) colBinStrong[cell]++;
      }
    }

    if (searchPixels.length < 4) return null;

    // Pour chaque colonne X (fenêtre glissante de 3 colonnes = 0.36 m ≈ diamètre d'une pierre),
    // trouve le front de tête solide (granit) le plus avancé en Y.
    const colLeadBin = new Int32Array(numCols).fill(-1);
    const colLeadStrong = new Int32Array(numCols);
    const bStart = this.getYBin(searchMaxY);
    const bEnd = Math.max(1, this.getYBin(searchMinY));

    for (let c = 0; c < numCols; c++) {
      const cLo = Math.max(0, c - 1);
      const cHi = Math.min(numCols - 1, c + 1);

      for (let b = bStart; b >= bEnd; b--) {
        const expArea = this.binStoneAreaPx![b];
        const minAll = Math.max(4, Math.min(26, Math.round(expArea * 0.28)));
        const minStrong = Math.max(3, Math.min(18, Math.round(expArea * 0.20)));
        const minHeadStrong = expArea >= 40 ? 2 : 1;

        let headStrong = 0;
        let sliceAll = 0;
        let sliceStrong = 0;
        const bLo = Math.max(0, b - 3);

        for (let cc = cLo; cc <= cHi; cc++) {
          const base = cc * numBins;
          headStrong += colBinStrong[base + b];
          for (let bb = bLo; bb <= b; bb++) {
            sliceAll += colBinAll[base + bb];
            sliceStrong += colBinStrong[base + bb];
          }
        }

        if (headStrong >= minHeadStrong && sliceStrong >= minStrong && sliceAll >= minAll) {
          colLeadBin[c] = b;
          colLeadStrong[c] = sliceStrong;
          break;
        }
      }
    }

    // Regroupe les colonnes contiguës présentant un front cohérent en objets candidats distincts
    // (ex. pierre au centre vs tête de balai 60 cm sur le côté)
    const candidateSeeds: Array<{ xCenter: number; yLeadMax: number }> = [];
    let cIdx = 0;
    while (cIdx < numCols) {
      if (colLeadBin[cIdx] < 0) {
        cIdx++;
        continue;
      }
      const gStart = cIdx;
      cIdx++;
      while (
        cIdx < numCols &&
        colLeadBin[cIdx] >= 0 &&
        Math.abs(colLeadBin[cIdx] - colLeadBin[cIdx - 1]) <= 5
      ) {
        cIdx++;
      }
      const gEnd = cIdx - 1;

      // Si un groupe est étroit (<= 5 colonnes = 0.60 m), une seule graine au pic de densité
      // Sinon, extrait les maxima locaux séparés d'au moins 3 colonnes (0.36 m)
      if (gEnd - gStart <= 4) {
        let bestC = gStart;
        let bestW = -1;
        let maxB = -1;
        for (let cc = gStart; cc <= gEnd; cc++) {
          if (colLeadStrong[cc] > bestW) {
            bestW = colLeadStrong[cc];
            bestC = cc;
          }
          if (colLeadBin[cc] > maxB) maxB = colLeadBin[cc];
        }
        candidateSeeds.push({
          xCenter: searchMinX + (bestC + 0.5) * X_COL_STEP_M,
          yLeadMax: minY + (maxB + 1) * BIN_STEP_M,
        });
      } else {
        for (let cc = gStart; cc <= gEnd; cc++) {
          const wCurr = colLeadStrong[cc];
          const wLeft = cc > gStart ? colLeadStrong[cc - 1] : -1;
          const wRight = cc < gEnd ? colLeadStrong[cc + 1] : -1;
          if (wCurr >= wLeft && wCurr >= wRight) {
            const localMaxB = Math.max(
              colLeadBin[cc],
              cc > gStart ? colLeadBin[cc - 1] : -1,
              cc < gEnd ? colLeadBin[cc + 1] : -1,
            );
            candidateSeeds.push({
              xCenter: searchMinX + (cc + 0.5) * X_COL_STEP_M,
              yLeadMax: minY + (localMaxB + 1) * BIN_STEP_M,
            });
          }
        }
      }
    }

    if (candidateSeeds.length === 0) return null;

    // Évalue chaque candidat en combinant masse de granit, rejet des tampons purement colorés et continuité
    let bestCand: CandidateStone | null = null;
    const xWindowHalf = 0.27;

    for (const seed of candidateSeeds) {
      const ySliceMin = seed.yLeadMax - 0.38;
      const xLo = seed.xCenter - xWindowHalf;
      const xHi = seed.xCenter + xWindowHalf;

      const allXs: number[] = [];
      const strongPts: Array<{ x: number; y: number; dark: number; onBright: boolean }> = [];
      let darkSum = 0;
      let chromaSum = 0;
      let bgLumaSum = 0;
      let peakDark = 0;
      let allCount = 0;

      for (let p = 0; p < searchPixels.length; p++) {
        const idx = searchPixels[p];
        const sx = pixelSheetX[idx];
        const sy = pixelSheetY[idx];
        if (sx < xLo || sx > xHi || sy < ySliceMin || sy > seed.yLeadMax) continue;

        allCount++;
        allXs.push(sx);
        const o = idx * 4;
        const r = rgba[o];
        const g = rgba[o + 1];
        const b = rgba[o + 2];
        const l = 0.299 * r + 0.587 * g + 0.114 * b;
        const expL = bgLuma[idx] * gain;
        const dark = expL - l;
        darkSum += dark;
        bgLumaSum += expL;
        chromaSum += Math.max(
          Math.abs(r - g - (bgR[idx] - bgG[idx]) * gain),
          Math.abs(r - b - (bgR[idx] - bgB[idx]) * gain),
          Math.abs(g - b - (bgG[idx] - bgB[idx]) * gain),
        );

        if (cleanMask[idx] === 2) {
          if (dark > peakDark) peakDark = dark;
          strongPts.push({ x: sx, y: sy, dark, onBright: expL > 150 });
        }
      }

      if (allCount < 4 || strongPts.length < 3) continue;

      // Élimine le reflet spéculaire sur la glace brillante devant la pierre en mesurant
      // la position Y sur le noyau dense de granit (>= 55% du pic d'assombrissement local)
      const coreDarkCut = Math.max(strongBrightIceDarkThresh, peakDark * 0.62);
      let corePts = strongPts.filter((pt) => !pt.onBright || pt.dark >= coreDarkCut);
      if (corePts.length < 3) corePts = strongPts;

      const strongXs = corePts.map((pt) => pt.x).sort((a, b) => a - b);
      const strongYs = corePts.map((pt) => pt.y).sort((a, b) => a - b);
      allXs.sort((a, b) => a - b);

      const sheetX = strongXs[Math.floor(strongXs.length * 0.5)];
      const sheetY = strongYs[Math.min(strongYs.length - 1, Math.floor(strongYs.length * 0.82))];

      const expArea = this.getExpectedStoneAreaPx(sheetY);
      const minAll = Math.max(4, Math.min(26, Math.round(expArea * 0.28)));
      const minStrong = Math.max(3, Math.min(18, Math.round(expArea * 0.20)));
      if (allCount < minAll || strongPts.length < minStrong) continue;

      const xLow = allXs[Math.floor(allXs.length * 0.1)];
      const xHigh = allXs[Math.min(allXs.length - 1, Math.floor(allXs.length * 0.9))];
      const widthM = xHigh - xLow;
      if (widthM < 0.05) continue;

      const meanDarkDrop = darkSum / allCount;
      const meanChroma = chromaSum / allCount;
      const meanBgLuma = bgLumaSum / allCount;

      // Qualité physique d'une pierre : forte densité de granit sombre, faible pénalité pour tampon jaune clair
      const sizeScore = Math.min(1.8, strongPts.length / Math.max(5, expArea * 0.55));
      const darkScore = 0.45 + 0.55 * Math.min(1.2, Math.max(0, meanDarkDrop) / 65);
      const chromaPenalty = meanBgLuma > 145 && meanChroma > 50 && meanDarkDrop < 52 ? 0.22 : 1.0;
      const quality = sizeScore * darkScore * chromaPenalty;

      let score = quality;
      if (this.state === 'READY') {
        const centerBonus = 1 - 0.45 * Math.min(1, Math.abs(sheetX) / 1.4);
        const contBonus =
          this.prevObs && t - this.prevObs.t < 0.45
            ? 0.45 + 0.55 * Math.exp(-0.5 * ((sheetX - this.prevObs.x) / 0.25) ** 2)
            : 1.0;
        score = quality * centerBonus * contBonus;
      } else if (this.state === 'TIMING' && this.prevObs) {
        const dyPerPx = this.getMetersPerPxY(sheetY);
        const dx = Math.abs(sheetX - predX);
        const dy = sheetY - predY;
        const xFactor = Math.exp(-0.5 * (dx / 0.16) ** 2);
        let yFactor = Math.exp(-0.5 * (dy / Math.max(0.45, 2.5 * dyPerPx)) ** 2);
        if (dy < -Math.max(0.22, dyPerPx)) {
          yFactor *= 0.25;
        }
        score = quality * xFactor * yFactor;
      } else if (this.state === 'COOLDOWN') {
        score = quality * (1 + 0.05 * Math.max(0, sheetY));
      }

      if (!bestCand || score > bestCand.score) {
        bestCand = {
          sheetX,
          sheetY,
          pixelCount: allCount,
          strongCount: strongPts.length,
          widthM,
          meanDarkDrop,
          meanChroma,
          meanBgLuma,
          score,
        };
      }
    }

    if (!bestCand) return null;

    const imgPt: Point2D | null = applyHomography(this.homography!.sheetToImage, {
      x: bestCand.sheetX,
      y: bestCand.sheetY,
    });
    if (!imgPt) return null;

    return {
      sheetX: bestCand.sheetX,
      sheetY: bestCand.sheetY,
      imageX: imgPt.x / width,
      imageY: imgPt.y / height,
      pixelCount: bestCand.pixelCount,
      widthM: bestCand.widthM,
    };
  }

  private stepStateMachine(
    detection: StoneDetection | null,
    t: number,
  ): FrameProcessResult {
    let completedSplit: SplitMeasurement | null = null;
    const { Y_BACK_M, Y_HOG_M, SPLIT_DISTANCE_M } = SHEET_CONSTANTS;

    // Filtrage d'aberrations adapté à la résolution verticale locale (évite de rejeter un saut d'1 pixel au loin)
    let validDet = detection;
    if (validDet && this.prevObs) {
      const dt = t - this.prevObs.t;
      if (dt > 0 && dt < 0.35) {
        const dyPerPx = this.getMetersPerPxY(validDet.sheetY);
        const maxDy = Math.max(0.55, 8.5 * dt + 2.2 * dyPerPx);
        const dy = Math.abs(validDet.sheetY - this.prevObs.y);
        if (dy > maxDy) {
          validDet = null;
        } else if (this.state === 'TIMING') {
          const maxDx = 0.50 * dt + 0.22;
          const expectedX = this.trackX + this.smoothVx * dt;
          if (Math.abs(validDet.sheetX - expectedX) > maxDx) {
            validDet = null;
          }
        }
      }
    }

    if (validDet) {
      this.lastDetTime = t;
    }

    if (this.state === 'READY') {
      if (validDet && this.prevObs) {
        const dt = t - this.prevObs.t;
        if (dt > 0 && dt < 0.55) {
          const vy = (validDet.sheetY - this.prevObs.y) / dt;
          const vx = (validDet.sheetX - this.prevObs.x) / dt;
          this.smoothVy = this.smoothVy === 0 ? vy : this.smoothVy * 0.4 + vy * 0.6;
          this.smoothVx = Math.max(-0.35, Math.min(0.35, this.smoothVx * 0.6 + vx * 0.4));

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
            this.trackX = validDet.sheetX;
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
        if (dt > 0 && dt < 0.55) {
          const vy = (validDet.sheetY - this.prevObs.y) / dt;
          const vx = (validDet.sheetX - this.prevObs.x) / dt;
          if (vy > 0 && vy < 7.0) {
            this.smoothVy = this.smoothVy * 0.55 + vy * 0.45;
          }
          if (Math.abs(vx) < 1.0) {
            this.smoothVx = Math.max(-0.30, Math.min(0.30, this.smoothVx * 0.80 + vx * 0.20));
          }
        }
        this.trackX = this.trackX * 0.65 + validDet.sheetX * 0.35;

        if (validDet.sheetY >= this.maxTimingY + 0.12 && validDet.sheetY <= this.maxTimingY + 1.8) {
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
        // Avant la tee line, un arrêt > 0.60 s correspond à une mise en place dans le hack ;
        // une fois la pierre lancée en glisse, on tolère jusqu'à 1.25 s pour éviter tout faux reset.
        const maxStallSec = this.maxTimingY < 0.2 ? 0.60 : 1.25;
        if (
          lostSec > this.opts.lostTimeoutSec ||
          stallSec > maxStallSec ||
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
        this.smoothVx = 0;
      }
    }

    if (validDet) {
      this.prevObs = { y: validDet.sheetY, x: validDet.sheetX, t };
    } else if (this.prevObs && t - this.prevObs.t > 0.7) {
      this.prevObs = null;
      this.smoothVy = 0;
      this.smoothVx = 0;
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
