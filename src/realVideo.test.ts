import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { autoCalibrateFromFrame } from './autoCalibrate';
import type { CalibrationPoints } from './geometry';
import { SplitTracker } from './tracker';

const samplePath = resolve(__dirname, '../samples/kH2LHNt6rzA.mp4');
const pxl2047Path = resolve(__dirname, '../samples/PXL_20261219_204707942_throw_01.mp4');
const pxl2054Throws = [1, 2, 3, 4, 5].map((i) =>
  resolve(__dirname, `../samples/PXL_20261219_205449468_throw_0${i}.mp4`),
);

const CAL_PXL_2047: CalibrationPoints = {
  backCenter: { x: 0.388, y: 0.412 },
  houseLeft: { x: 0.200, y: 0.431 },
  houseRight: { x: 0.632, y: 0.421 },
  hogCenter: { x: 0.793, y: 0.553 },
};

const CAL_PXL_2054: CalibrationPoints = {
  backCenter: { x: 0.644, y: 0.487 },
  houseLeft: { x: 0.433, y: 0.498 },
  houseRight: { x: 0.817, y: 0.501 },
  hogCenter: { x: 0.362, y: 0.579 },
};

function decodeScaledVideo(
  videoPath: string,
  width: number,
  height: number,
): Uint8ClampedArray[] {
  const raw = execFileSync(
    'ffmpeg',
    [
      '-v', 'error',
      '-i', videoPath,
      '-vf', `scale=${width}:${height}`,
      '-vsync', '0',
      '-f', 'rawvideo',
      '-pix_fmt', 'rgba',
      'pipe:1',
    ],
    { maxBuffer: 400 * 1024 * 1024 },
  );
  const frameBytes = width * height * 4;
  const numFrames = Math.floor(raw.length / frameBytes);
  const frames: Uint8ClampedArray[] = [];
  for (let i = 0; i < numFrames; i++) {
    frames.push(new Uint8ClampedArray(raw.buffer, raw.byteOffset + i * frameBytes, frameBytes));
  }
  return frames;
}

function runTrackerOnFrames(
  frames: Uint8ClampedArray[],
  width: number,
  height: number,
  fps: number,
  cal: CalibrationPoints,
  bgFrameIdx: number,
) {
  const bgFrame = frames[bgFrameIdx < 0 ? frames.length + bgFrameIdx : bgFrameIdx];
  const tracker = new SplitTracker({ bgLearnRate: 0 });
  tracker.setCalibration(cal);
  tracker.captureBackground(bgFrame, width, height);

  const splits: Array<{ splitSec: number; tBack: number; tHog: number }> = [];
  let prematureResets = 0;
  let maxStepDx = 0;
  let prevX: number | null = null;
  let prevState = tracker.getState();

  for (let i = 0; i < frames.length; i++) {
    const res = tracker.processFrame(frames[i], width, height, i / fps);
    if (prevState === 'TIMING' && res.state === 'READY') {
      prematureResets++;
    }
    if (res.state === 'TIMING' && res.detection) {
      if (prevX !== null) {
        maxStepDx = Math.max(maxStepDx, Math.abs(res.detection.sheetX - prevX));
      }
      prevX = res.detection.sheetX;
    } else if (res.state !== 'TIMING') {
      prevX = null;
    }
    if (res.completedSplit) {
      splits.push({
        splitSec: res.completedSplit.splitSec,
        tBack: res.completedSplit.tBack,
        tHog: res.completedSplit.tHog,
      });
    }
    prevState = res.state;
  }

  return { splits, prematureResets, maxStepDx };
}

describe.skipIf(!existsSync(samplePath))('real curling video validation (kH2LHNt6rzA)', () => {
  it('auto-calibrates and measures the split time on real footage', () => {
    const W = 204;
    const H = 360;
    const FPS = 30;
    const raw = execFileSync(
      'ffmpeg',
      ['-v', 'error', '-i', samplePath, '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'],
      { maxBuffer: 200 * 1024 * 1024 },
    );

    const frameBytes = W * H * 4;
    const numFrames = Math.floor(raw.length / frameBytes);
    const frame0 = new Uint8ClampedArray(raw.buffer, raw.byteOffset, frameBytes);

    const auto = autoCalibrateFromFrame(frame0, W, H);
    const tracker = new SplitTracker({ bgLearnRate: 0 });
    tracker.setCalibration(auto.points);
    tracker.captureBackground(frame0, W, H);

    const splits: number[] = [];
    for (let i = 0; i < numFrames; i++) {
      const f = new Uint8ClampedArray(raw.buffer, raw.byteOffset + i * frameBytes, frameBytes);
      const res = tracker.processFrame(f, W, H, i / FPS);
      if (res.completedSplit) {
        splits.push(res.completedSplit.splitSec);
      }
    }

    expect(auto.confidence).toBeGreaterThan(0.7);
    expect(splits.length).toBe(1);
    expect(splits[0]).toBeGreaterThan(3.1);
    expect(splits[0]).toBeLessThan(3.7);
  });
});

describe.skipIf(!existsSync(pxl2047Path))(
  'real side-angle video validation (PXL_20261219_204707942_throw_01)',
  () => {
    it('auto-calibrates and tracks the stone without broom jumps or premature resets', () => {
      const W = 270;
      const H = 480;
      const frames = decodeScaledVideo(pxl2047Path, W, H);
      const emptyIce = frames[frames.length - 15];

      const auto = autoCalibrateFromFrame(emptyIce, W, H);
      expect(auto.confidence).toBeGreaterThan(0.7);
      // Vérifie que la maison n'est pas fusionnée avec la piste adjacente et que la hog line est bien placée
      expect(auto.points.houseRight.x).toBeLessThan(0.72);
      expect(Math.abs(auto.points.hogCenter.y - CAL_PXL_2047.hogCenter.y)).toBeLessThan(0.03);
      expect(Math.abs(auto.points.hogCenter.x - CAL_PXL_2047.hogCenter.x)).toBeLessThan(0.06);

      // Suivi avec calibration de référence (vérité terrain visuelle ~3.46 s)
      const calRun = runTrackerOnFrames(frames, W, H, 30, CAL_PXL_2047, -15);
      expect(calRun.prematureResets).toBe(0);
      expect(calRun.maxStepDx).toBeLessThan(0.30);
      expect(calRun.splits).toHaveLength(1);
      expect(calRun.splits[0].splitSec).toBeGreaterThan(3.30);
      expect(calRun.splits[0].splitSec).toBeLessThan(3.60);

      // Suivi bout en bout avec auto-calibration seule
      const autoRun = runTrackerOnFrames(frames, W, H, 30, auto.points, -15);
      expect(autoRun.prematureResets).toBe(0);
      expect(autoRun.splits).toHaveLength(1);
      expect(autoRun.splits[0].splitSec).toBeGreaterThan(3.25);
      expect(autoRun.splits[0].splitSec).toBeLessThan(3.70);
    }, 20000);
  },
);

describe.skipIf(!pxl2054Throws.every((p) => existsSync(p)))(
  'real right-side low-angle throws validation (PXL_20261219_205449468_throw_01..05)',
  () => {
    // Vérité terrain visuelle (s) mesurée image par image sur back line -> hog line
    const expectedThrows = [
      { idx: 1, path: pxl2054Throws[0], gtSplit: 3.47, tol: 0.22 },
      { idx: 2, path: pxl2054Throws[1], gtSplit: 3.38, tol: 0.22 },
      { idx: 3, path: pxl2054Throws[2], gtSplit: 3.82, tol: 0.22 },
      { idx: 4, path: pxl2054Throws[3], gtSplit: 3.83, tol: 0.22 },
      { idx: 5, path: pxl2054Throws[4], gtSplit: 4.01, tol: 0.22 },
    ];

    it('auto-calibrates the low-angle oblique sheet accurately', () => {
      const W = 270;
      const H = 480;
      const frames = decodeScaledVideo(pxl2054Throws[0], W, H);
      const auto = autoCalibrateFromFrame(frames[frames.length - 15], W, H);

      expect(auto.confidence).toBeGreaterThan(0.65);
      expect(Math.abs(auto.points.backCenter.y - CAL_PXL_2054.backCenter.y)).toBeLessThan(0.02);
      expect(Math.abs(auto.points.houseLeft.y - CAL_PXL_2054.houseLeft.y)).toBeLessThan(0.02);
      expect(Math.abs(auto.points.houseRight.y - CAL_PXL_2054.houseRight.y)).toBeLessThan(0.02);
      expect(Math.abs(auto.points.hogCenter.y - CAL_PXL_2054.hogCenter.y)).toBeLessThan(0.02);
      expect(Math.abs(auto.points.hogCenter.x - CAL_PXL_2054.hogCenter.x)).toBeLessThan(0.06);
    }, 20000);

    for (const item of expectedThrows) {
      it(`measures throw_0${item.idx} reliably without resets or broom jumps`, () => {
        const W = 270;
        const H = 480;
        const frames = decodeScaledVideo(item.path, W, H);

        // Teste à la fois avec glace vide en référence et avec la 1re image de la vidéo
        for (const bgIdx of [-15, 0]) {
          const run = runTrackerOnFrames(frames, W, H, 30, CAL_PXL_2054, bgIdx);
          expect(run.prematureResets).toBe(0);
          expect(run.maxStepDx).toBeLessThan(0.35);
          expect(run.splits).toHaveLength(1);
          expect(Math.abs(run.splits[0].splitSec - item.gtSplit)).toBeLessThan(item.tol);
        }
      }, 20000);
    }
  },
);

// Prises du 24/12 (portrait, caméra basse près de la hog line côté arrivée, piste en diagonale).
// Copies réduites en 270x480 déposées localement dans samples/ (non versionnées).
const pxl1805 = (suffix: string) => resolve(__dirname, `../samples/PXL_20261224_180502091_${suffix}.mp4`);

// Splits de référence (s) mesurés par l'algorithme avant le filtrage des fausses détections :
// le filtrage ne doit ni perdre ces lancers ni décaler leur temps.
const pxl1805Throws: Array<{ id: string; split: number }> = [
  { id: '02', split: 3.87 },
  { id: '03', split: 4.31 },
  { id: '04', split: 4.19 },
  { id: '05', split: 3.81 },
  { id: '07', split: 3.87 },
  { id: '09', split: 4.2 },
  { id: '10', split: 4.14 },
  { id: '11', split: 4.44 },
  { id: '12', split: 4.07 },
  { id: '13', split: 3.99 },
  { id: '14', split: 4.18 },
  { id: '15', split: 4.11 },
  { id: '16', split: 3.98 },
  { id: '17', split: 3.21 },
];

// Séquences sans lancer : joueurs qui marchent ou piétinent, pierre poussée à la main,
// balai, téléphone déplacé, pierre renvoyée vers le hack.
const pxl1805Negatives = [
  'neg_walk_0009',
  'neg_push_0210',
  'neg_broom_0406',
  'neg_phonemove_0455',
  'neg_sendback_1318',
];

function runLikeApp(frames: Uint8ClampedArray[], width: number, height: number, fps: number) {
  // Comme dans l'application : auto-calibration puis fond capturé automatiquement sur la 1re image
  const tracker = new SplitTracker();
  tracker.setCalibration(autoCalibrateFromFrame(frames[0], width, height).points);
  const splits: number[] = [];
  let published = 0;
  let timingStarts = 0;
  let prevState = '';
  frames.forEach((f, i) => {
    const res = tracker.processFrame(f, width, height, i / fps);
    if (res.detection) published++;
    if (res.state === 'TIMING' && prevState !== 'TIMING') timingStarts++;
    if (res.completedSplit) splits.push(res.completedSplit.splitSec);
    prevState = res.state;
  });
  return { splits, published, timingStarts };
}

describe.skipIf(!pxl1805Throws.every((x) => existsSync(pxl1805(`throw_${x.id}`))))(
  'real low-angle diagonal throws (PXL_20261224_180502091)',
  () => {
    for (const item of pxl1805Throws) {
      it(`still times throw_${item.id}`, () => {
        const frames = decodeScaledVideo(pxl1805(`throw_${item.id}`), 270, 480);
        const run = runLikeApp(frames, 270, 480, 30);
        expect(run.timingStarts).toBe(1);
        expect(run.splits).toHaveLength(1);
        expect(Math.abs(run.splits[0] - item.split)).toBeLessThan(0.15);
      }, 20000);
    }
  },
);

describe.skipIf(!pxl1805Negatives.every((n) => existsSync(pxl1805(n))))(
  'real footage without any throw (PXL_20261224_180502091)',
  () => {
    for (const name of pxl1805Negatives) {
      it(`never starts the timer on ${name}`, () => {
        const frames = decodeScaledVideo(pxl1805(name), 270, 480);
        const run = runLikeApp(frames, 270, 480, 30);
        expect(run.splits).toHaveLength(0);
        expect(run.timingStarts).toBe(0);
        // Avant correction : 25 à 45 % des images affichaient une pierre fantôme
        expect(run.published / frames.length).toBeLessThan(0.03);
      }, 40000);
    }
  },
);
