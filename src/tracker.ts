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

export type TrackerState = 'NO_BG' | 'NO_ICE' | 'READY' | 'TIMING' | 'COOLDOWN';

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
  /** Exige que le couloir calibré ressemble à de la glace (clair, peu saturé) pour détecter */
  requireIceScene?: boolean;
  /** Part minimale du couloir de fond reconnue comme glace */
  minIceFraction?: number;
  /** Nombre minimal de détections cohérentes avant de valider une piste en mode READY */
  confirmMinObservations?: number;
  /** Vitesse minimale de glisse (régression sur la piste) pour afficher une pierre et valider un lancer (m/s) */
  confirmTimingSpeedMps?: number;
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
  requireIceScene: true,
  minIceFraction: 0.5,
  confirmMinObservations: 5,
  confirmTimingSpeedMps: 1.1,
};

/** Durée de stabilité (s) avant de réapprendre un fond devenu obsolète (téléphone déplacé, lumière) */
const STALE_BG_STABLE_SEC = 1.2;
/** Part du couloir différente du fond au-delà de laquelle le fond est jugé obsolète */
const STALE_BG_DIFF_FRACTION = 0.22;
/** Fenêtre (s) d'historique des détections brutes servant à valider une piste */
const TRACK_WINDOW_SEC = 0.8;
/** Écart latéral maximal à la ligne centrale d'une pierre lancée, marge de calibration comprise (m) */
const MAX_THROW_OFFSET_M = 1.0;
/** Distance parcourue après la back line avant de rendre visible un chronométrage (m) */
const TIMING_CONFIRM_DIST_M = 1.5;

interface TrackPoint {
  t: number;
  x: number;
  y: number;
}

const BIN_STEP_M = 0.08;
const X_COL_STEP_M = 0.12;

interface RecentCorridorFrame {
  t: number;
  luma: Uint8Array;
  rg: Int8Array;
  rb: Int8Array;
  /** Vignette de luminance de toute l'image (1/3) pour détecter un mouvement global de caméra */
  thumb: Float32Array;
}

const THUMB_STEP = 3;
const THUMB_MAX_SHIFT = 3;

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

  // Validation temporelle (READY) et garde-fous de scène
  private readyTrack: TrackPoint[] = [];
  /** Lancer en cours de chronométrage interne mais pas encore validé (invisible pour l'interface) */
  private timingConfirmed = false;
  private timingTrack: TrackPoint[] = [];
  private iceFraction = 1;
  private lastDiffFraction = 0;
  private lastMotionFraction = 0;
  private lastGlobalDisturbance = false;
  private staleSince: number | null = null;
  private iceRetryAt = 0;

  constructor(options: TrackerOptions = {}) {
    this.opts = { ...DEFAULT_OPTIONS, ...options };
  }

  public getState(): TrackerState {
    return this.state === 'TIMING' && !this.timingConfirmed ? 'READY' : this.state;
  }

  public getLastSplit(): SplitMeasurement | null {
    return this.lastSplit;
  }

  public hasBackground(): boolean {
    return this.bgR !== null;
  }

  /** Statistiques de scène (diagnostic) : part de glace du fond, différence au fond, mouvement global. */
  public getSceneStats(): {
    iceFraction: number;
    diffFraction: number;
    motionFraction: number;
    globalDisturbance: boolean;
  } {
    return {
      iceFraction: this.iceFraction,
      diffFraction: this.lastDiffFraction,
      motionFraction: this.lastMotionFraction,
      globalDisturbance: this.lastGlobalDisturbance,
    };
  }

  private buildThumb(rgba: Uint8ClampedArray): Float32Array {
    const tw = Math.floor(this.width / THUMB_STEP);
    const th = Math.floor(this.height / THUMB_STEP);
    const thumb = new Float32Array(tw * th);
    const w = this.width;
    for (let ty = 0; ty < th; ty++) {
      for (let tx = 0; tx < tw; tx++) {
        let sum = 0;
        for (let dy = 0; dy < THUMB_STEP; dy++) {
          let o = ((ty * THUMB_STEP + dy) * w + tx * THUMB_STEP) * 4;
          for (let dx = 0; dx < THUMB_STEP; dx++, o += 4) {
            sum += 0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2];
          }
        }
        thumb[ty * tw + tx] = sum / (THUMB_STEP * THUMB_STEP);
      }
    }
    return thumb;
  }

  /**
   * Détecte un changement global de l'image entre deux instants : translation de toute la scène
   * (téléphone bougé, secousse, panoramique) ou saut brutal de luminosité.
   * Un joueur ou une pierre ne déplacent qu'une petite partie de l'image et ne déclenchent pas ce test.
   */
  private isGlobalDisturbance(cur: Float32Array, ref: Float32Array): boolean {
    const tw = Math.floor(this.width / THUMB_STEP);
    const th = Math.floor(this.height / THUMB_STEP);
    const m = THUMB_MAX_SHIFT;
    let sumCur = 0;
    let sumRef = 0;
    for (let i = 0; i < cur.length; i++) {
      sumCur += cur[i];
      sumRef += ref[i];
    }
    if (sumRef <= 0) return false;
    const ratio = sumCur / sumRef;
    if (ratio < 0.8 || ratio > 1.25) return true;

    const sad = (sx: number, sy: number): number => {
      let acc = 0;
      let n = 0;
      for (let y = m; y < th - m; y += 2) {
        const rowC = y * tw;
        const rowR = (y + sy) * tw;
        for (let x = m; x < tw - m; x += 2) {
          const d = Math.abs(cur[rowC + x] - ref[rowR + x + sx] * ratio);
          acc += d < 40 ? d : 40;
          n++;
        }
      }
      return n > 0 ? acc / n : 0;
    };

    const sad0 = sad(0, 0);
    if (sad0 < 2.5) return false;
    let best = sad0;
    for (let sy = -m; sy <= m; sy++) {
      for (let sx = -m; sx <= m; sx++) {
        if (sx === 0 && sy === 0) continue;
        const v = sad(sx, sy);
        if (v < best) best = v;
      }
    }
    return best < sad0 * 0.72;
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

    this.iceFraction = this.computeIceFraction();
    this.staleSince = null;
    this.resetRunState();
  }

  /**
   * Part des pixels du couloir de fond qui ressemblent à de la glace (clairs et peu saturés).
   * Une image sans piste (salle, mur, mire, main devant l'objectif) donne une valeur faible.
   */
  private computeIceFraction(): number {
    const idxs = this.corridorIndices;
    if (!idxs || idxs.length === 0 || !this.bgR || !this.bgG || !this.bgB || !this.bgLuma) return 1;
    const step = Math.max(1, Math.floor(idxs.length / 3000));
    const lumas: number[] = [];
    for (let k = 0; k < idxs.length; k += step) lumas.push(this.bgLuma[idxs[k]]);
    lumas.sort((a, b) => a - b);
    const p90 = lumas[Math.floor(lumas.length * 0.9)];
    const minIceLuma = Math.max(85, p90 * 0.62);
    let ice = 0;
    let total = 0;
    for (let k = 0; k < idxs.length; k += step) {
      const i = idxs[k];
      const r = this.bgR[i];
      const g = this.bgG[i];
      const b = this.bgB[i];
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const sat = max > 0 ? (max - min) / max : 0;
      total++;
      if (this.bgLuma[i] >= minIceLuma && sat < 0.3) ice++;
    }
    return total > 0 ? ice / total : 1;
  }

  private sceneLooksLikeIce(): boolean {
    return !this.opts.requireIceScene || this.iceFraction >= this.opts.minIceFraction;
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
    this.readyTrack = [];
    this.timingConfirmed = false;
    this.timingTrack = [];
    this.staleSince = null;
    this.state = !this.bgR ? 'NO_BG' : this.sceneLooksLikeIce() ? 'READY' : 'NO_ICE';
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
    if (this.bgR) {
      this.iceFraction = this.computeIceFraction();
      this.resetRunState();
    }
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

    // Pas de glace reconnue dans le couloir : aucune détection, nouvel essai périodique
    if (this.state === 'NO_ICE') {
      if (timestampSec >= this.iceRetryAt || timestampSec < this.iceRetryAt - 5) {
        this.iceRetryAt = timestampSec + 1.0;
        this.captureBackground(rgba, width, height);
      }
      if (this.state === 'NO_ICE') {
        return {
          state: this.state,
          detection: null,
          liveElapsedSec: null,
          completedSplit: null,
          lastSplit: this.lastSplit,
        };
      }
    }

    let detection = this.detectLeadingStone(rgba, timestampSec);

    // Changement global de l'image (caméra bougée, secousse, saut de lumière) : rien n'est fiable
    if (this.lastGlobalDisturbance) {
      detection = null;
      this.readyTrack = [];
      if (this.state === 'TIMING' && !this.timingConfirmed) {
        this.tBack = null;
        this.state = 'READY';
      }
    }

    if (this.state === 'READY' && !detection && this.opts.bgLearnRate > 0) {
      this.adaptBackground(rgba, this.opts.bgLearnRate);
    }

    // Fond obsolète (téléphone déplacé, éclairage changé) : on réapprend la glace une fois l'image stable
    if (this.state === 'READY' || this.state === 'COOLDOWN') {
      const stale =
        this.lastDiffFraction > STALE_BG_DIFF_FRACTION && this.lastMotionFraction < 0.04;
      if (!stale) {
        this.staleSince = null;
      } else if (this.staleSince === null) {
        this.staleSince = timestampSec;
      } else if (timestampSec - this.staleSince >= STALE_BG_STABLE_SEC) {
        this.captureBackground(rgba, width, height);
        return {
          state: this.state,
          detection: null,
          liveElapsedSec: null,
          completedSplit: null,
          lastSplit: this.lastSplit,
        };
      }
    } else {
      this.staleSince = null;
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
    const thumb = this.buildThumb(rgba);
    this.lastGlobalDisturbance = refFrame ? this.isGlobalDisturbance(thumb, refFrame.thumb) : false;
    this.recentFrames.push({ t, luma: curLuma, rg: curRG, rb: curRB, thumb });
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

    // Mesure globale : part du couloir qui diffère du fond et part qui bouge (échantillonnée)
    {
      const step = Math.max(1, Math.floor(corridorLen / 2500));
      let diffN = 0;
      let motionN = 0;
      let n = 0;
      for (let k = 0; k < corridorLen; k += step) {
        const i = corridorIndices[k];
        n++;
        const l = curLuma[k];
        if (Math.abs(bgLuma[i] * gain - l) > darkThresh) diffN++;
        if (refFrame && Math.abs(refFrame.luma[k] * recentGain - l) > 16) motionN++;
      }
      this.lastDiffFraction = n > 0 ? diffN / n : 0;
      this.lastMotionFraction = n > 0 && refFrame ? motionN / n : 0;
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

  /** Ajoute une détection brute à la piste courante, ou en démarre une nouvelle si elle est incohérente. */
  private pushReadyTrack(det: StoneDetection, t: number): void {
    SplitTracker.pushTrack(this.readyTrack, det, t, this.getMetersPerPxY(det.sheetY));
  }

  private static pushTrack(track: TrackPoint[], det: StoneDetection, t: number, mpp: number): void {
    const last = track.length > 0 ? track[track.length - 1] : null;
    if (last) {
      const dt = t - last.t;
      const maxDy = Math.max(0.6, 6.0 * dt + 4 * mpp);
      if (
        dt <= 0 ||
        dt > 0.35 ||
        Math.abs(det.sheetX - last.x) > 0.25 + 0.8 * dt ||
        Math.abs(det.sheetY - last.y) > maxDy
      ) {
        track.length = 0;
      }
    }
    track.push({ t, x: det.sheetX, y: det.sheetY });
    while (track.length > 0 && t - track[0].t > TRACK_WINDOW_SEC) {
      track.shift();
    }
  }

  /**
   * Une pierre lancée glisse vers la hog line : détections nombreuses et rapprochées,
   * progression régulière vers l'avant, trajectoire quasi rectiligne en X.
   * Les pieds d'un joueur immobile, un balai agité ou du bruit ne satisfont pas ces critères.
   */
  private isReadyTrackConfirmed(): boolean {
    return this.isTrackConfirmed(this.readyTrack, this.opts.confirmTimingSpeedMps, 0, 0.3);
  }

  private isTrackConfirmed(
    track: TrackPoint[],
    minSpeed: number,
    maxBackSteps: number,
    minSpan: number,
  ): boolean {
    const n = track.length;
    if (n < this.opts.confirmMinObservations) return false;
    const first = track[0];
    const last = track[n - 1];
    const span = last.t - first.t;
    if (span < minSpan) return false;
    // Densité : au moins ~60% des images de la fenêtre portent une détection
    const meanDt = span / (n - 1);
    if (meanDt > 0.12) return false;

    let st = 0;
    let sy = 0;
    for (const p of track) {
      st += p.t;
      sy += p.y;
    }
    const mt = st / n;
    const my = sy / n;
    let num = 0;
    let den = 0;
    for (const p of track) {
      num += (p.t - mt) * (p.y - my);
      den += (p.t - mt) ** 2;
    }
    if (den <= 0) return false;
    const vy = num / den;
    if (vy < minSpeed) return false;

    const mpp = this.getMetersPerPxY(last.y);
    if (last.y - first.y < Math.max(0.3, 3 * mpp)) return false;

    let resid = 0;
    let backSteps = 0;
    let xMin = Infinity;
    let xMax = -Infinity;
    for (let k = 0; k < n; k++) {
      const p = track[k];
      const e = p.y - (my + vy * (p.t - mt));
      resid += e * e;
      if (p.x < xMin) xMin = p.x;
      if (p.x > xMax) xMax = p.x;
      if (k > 0 && p.y < track[k - 1].y - Math.max(0.12, 1.5 * mpp)) backSteps++;
    }
    const rms = Math.sqrt(resid / n);
    if (rms > Math.max(0.2, 2.5 * mpp)) return false;
    if (backSteps > maxBackSteps) return false;
    if (xMax - xMin > 0.45) return false;
    // Un lancer part du hack, sur la ligne centrale : entre back line et hog line la pierre reste près du centre
    // (la visée ne l'écarte que de quelques dizaines de cm). Un joueur longeant le bord de la piste est rejeté.
    if (Math.abs(last.x) > MAX_THROW_OFFSET_M) return false;
    return true;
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

    // Détection publiée (affichée) : seulement une piste validée, jamais une tache isolée
    let published: StoneDetection | null = null;

    if (this.state === 'READY') {
      if (validDet) {
        this.pushReadyTrack(validDet, t);
      } else if (this.readyTrack.length > 0 && t - this.readyTrack[this.readyTrack.length - 1].t > 0.35) {
        this.readyTrack = [];
      }
      const confirmed = validDet !== null && this.isReadyTrackConfirmed();
      if (confirmed) {
        published = validDet;
      }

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
            // Chronométrage interne lancé, mais invisible tant que la glisse n'est pas validée
            this.tBack = crossBack;
            this.trackX = validDet.sheetX;
            this.maxTimingY = validDet.sheetY;
            this.lastProgressTime = t;
            this.state = 'TIMING';
            this.timingConfirmed = false;
            this.timingTrack = this.readyTrack.slice();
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

        SplitTracker.pushTrack(this.timingTrack, validDet, t, this.getMetersPerPxY(validDet.sheetY));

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
            if (
              this.timingConfirmed &&
              splitSec >= this.opts.minSplitSec &&
              splitSec <= this.opts.maxSplitSec
            ) {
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

      // Validation : la pierre a nettement dépassé la back line en glissant régulièrement vers la hog line
      if (
        this.state === 'TIMING' &&
        !this.timingConfirmed &&
        this.maxTimingY >= Y_BACK_M + TIMING_CONFIRM_DIST_M &&
        this.isTrackConfirmed(this.timingTrack, this.opts.confirmTimingSpeedMps, 0, 0.4)
      ) {
        this.timingConfirmed = true;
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

      // Seule la pierre qui vient d'être chronométrée (au-delà de la hog line, dans son couloir) reste affichée
      if (
        validDet !== null &&
        validDet.sheetY >= Y_HOG_M - 0.6 &&
        Math.abs(validDet.sheetX - this.trackX) <= 0.6
      ) {
        published = validDet;
      }

      if (newStoneAtHack || clearedZone || pastHogAndClear) {
        this.state = 'READY';
        this.cooldownSince = null;
        this.smoothVy = 0;
        this.smoothVx = 0;
        this.readyTrack = [];
      }
    }

    if (this.state !== 'TIMING') {
      this.timingConfirmed = false;
      this.timingTrack = [];
    }

    // Un chronométrage non validé reste invisible : l'interface affiche toujours « prêt »
    const visibleTiming = this.state === 'TIMING' && this.timingConfirmed;
    if (visibleTiming && validDet) {
      published = validDet;
    }

    if (validDet) {
      this.prevObs = { y: validDet.sheetY, x: validDet.sheetX, t };
    } else if (this.prevObs && t - this.prevObs.t > 0.7) {
      this.prevObs = null;
      this.smoothVy = 0;
      this.smoothVx = 0;
    }

    return {
      state: this.state === 'TIMING' && !visibleTiming ? 'READY' : this.state,
      detection: published,
      liveElapsedSec: visibleTiming && this.tBack !== null ? Math.max(0, t - this.tBack) : null,
      completedSplit,
      lastSplit: this.lastSplit,
    };
  }
}
