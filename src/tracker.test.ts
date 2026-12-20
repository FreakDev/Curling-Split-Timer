import { describe, expect, it } from 'vitest';
import { autoCalibrateFromFrame } from './autoCalibrate';
import {
  applyHomography,
  buildSheetHomography,
  scaleCalibration,
  SHEET_CONSTANTS,
  type CalibrationPoints,
  type SheetHomography,
} from './geometry';
import { SplitTracker } from './tracker';

/**
 * Rend une glace de curling synthétique en perspective (vue côté après la hog line vers le hack)
 * avec maison rouge/bleue, hog line rouge, et optionnellement une pierre + lanceur derrière elle.
 */
function renderSyntheticIceFrame(
  width: number,
  height: number,
  homography: SheetHomography,
  options: {
    stone?: { xM: number; yFrontM: number; includeThrower?: boolean };
    broomHead?: { xM: number; yFrontM: number };
    adjacentSheetMotion?: { xM: number; yM: number };
  } = {},
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  const { HOUSE_RADIUS_M, EIGHT_FOOT_RADIUS_M, FOUR_FOOT_RADIUS_M, Y_HOG_M, SHEET_HALF_WIDTH_M } =
    SHEET_CONSTANTS;

  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      const idx = (py * width + px) * 4;
      const s = applyHomography(homography.imageToSheet, { x: px, y: py });

      // Fond glace blanche par défaut
      let r = 235;
      let g = 240;
      let b = 246;

      if (s && Math.abs(s.x) <= SHEET_HALF_WIDTH_M && s.y >= -4 && s.y <= 9) {
        const distHouse = Math.hypot(s.x, s.y);
        if (distHouse <= HOUSE_RADIUS_M && distHouse > EIGHT_FOOT_RADIUS_M) {
          r = 35;
          g = 90;
          b = 200; // Cercle 12 pieds bleu
        } else if (distHouse <= FOUR_FOOT_RADIUS_M && distHouse > 0.15) {
          r = 205;
          g = 40;
          b = 45; // Cercle 4 pieds rouge
        }
        if (Math.abs(s.y - Y_HOG_M) <= 0.10) {
          r = 210;
          g = 35;
          b = 35; // Hog line rouge
        }
      }

      if (options.stone && s) {
        const { xM, yFrontM, includeThrower } = options.stone;
        const radius = SHEET_CONSTANTS.STONE_DIAMETER_M * 0.5;
        const stoneCenterY = yFrontM - radius;
        if (Math.hypot(s.x - xM, s.y - stoneCenterY) <= radius) {
          r = 75;
          g = 80;
          b = 90; // Granit gris foncé
        }
        // Lanceur glissant derrière la pierre (plus petit Y)
        if (includeThrower) {
          if (Math.abs(s.x - xM) <= 0.35 && s.y >= yFrontM - 1.5 && s.y <= yFrontM - 0.32) {
            r = 25;
            g = 30;
            b = 45;
          }
        }
      }

      if (options.broomHead && s) {
        const { xM, yFrontM } = options.broomHead;
        if (Math.abs(s.x - xM) <= 0.12 && s.y >= yFrontM - 0.10 && s.y <= yFrontM) {
          r = 235;
          g = 190;
          b = 25; // Tête de balai jaune vif sur la glace
        }
      }

      if (options.adjacentSheetMotion && s) {
        const adj = options.adjacentSheetMotion;
        if (Math.hypot(s.x - adj.xM, s.y - adj.yM) <= 0.4) {
          r = 20;
          g = 20;
          b = 20;
        }
      }

      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

describe('SplitTracker & autoCalibrate synthetic end-to-end', () => {
  const width = 180;
  const height = 320;
  // Caméra légèrement décalée sur le côté droit, en mode portrait
  const calNorm: CalibrationPoints = {
    backCenter: { x: 0.48, y: 0.22 },
    houseLeft: { x: 0.25, y: 0.32 },
    houseRight: { x: 0.72, y: 0.30 },
    hogCenter: { x: 0.53, y: 0.78 },
  };
  const homography = buildSheetHomography(scaleCalibration(calNorm, width, height))!;

  it('auto-calibrates the 4 landmarks close to ground truth on clean ice', () => {
    const emptyIce = renderSyntheticIceFrame(width, height, homography);
    const auto = autoCalibrateFromFrame(emptyIce, width, height);

    expect(auto.confidence).toBeGreaterThan(0.5);
    expect(Math.abs(auto.points.hogCenter.y - calNorm.hogCenter.y)).toBeLessThan(0.05);
    expect(Math.abs(auto.points.backCenter.y - calNorm.backCenter.y)).toBeLessThan(0.06);
    expect(Math.abs(auto.points.houseLeft.x - calNorm.houseLeft.x)).toBeLessThan(0.06);
    expect(Math.abs(auto.points.houseRight.x - calNorm.houseRight.x)).toBeLessThan(0.06);
  });

  it('measures consecutive throws to within 0.03s at 30 fps with thrower behind stone', () => {
    const tracker = new SplitTracker({ bgLearnRate: 0 });
    tracker.setCalibration(calNorm);

    const emptyIce = renderSyntheticIceFrame(width, height, homography);
    tracker.captureBackground(emptyIce, width, height);

    const fps = 30;
    const dt = 1 / fps;
    let t = 0;

    // Deux lancers consécutifs à deux vitesses différentes (draw ~3.85s puis take-out ~2.40s)
    const targetSplits = [3.85, 2.40];
    const measured: number[] = [];

    for (const expectedSplit of targetSplits) {
      const speed = SHEET_CONSTANTS.SPLIT_DISTANCE_M / expectedSplit;
      // Départ derrière la back line (-2.7 m) jusqu'après la hog line (+7.5 m)
      for (let y = -2.7; y <= 7.5; y += speed * dt) {
        const frame = renderSyntheticIceFrame(width, height, homography, {
          stone: { xM: 0.05, yFrontM: y, includeThrower: y < 4.5 },
          // Mouvement parasite sur la piste voisine (doit être ignoré)
          adjacentSheetMotion: { xM: 3.6, yM: 2.0 },
        });
        const res = tracker.processFrame(frame, width, height, t);
        if (res.completedSplit) {
          measured.push(res.completedSplit.splitSec);
        }
        t += dt;
      }

      // 1 seconde de glace vide entre les deux lancers -> réarmement automatique
      for (let k = 0; k < fps; k++) {
        tracker.processFrame(emptyIce, width, height, t);
        t += dt;
      }
    }

    expect(measured).toHaveLength(2);
    expect(Math.abs(measured[0] - targetSplits[0])).toBeLessThan(0.03);
    expect(Math.abs(measured[1] - targetSplits[1])).toBeLessThan(0.03);
  });

  it('ignores backward stone return and aborted pull-back', () => {
    const tracker = new SplitTracker({ bgLearnRate: 0 });
    tracker.setCalibration(calNorm);
    const emptyIce = renderSyntheticIceFrame(width, height, homography);
    tracker.captureBackground(emptyIce, width, height);

    const dt = 1 / 30;
    let t = 0;
    let splits = 0;

    // Pierre poussée en arrière de la hog line vers le hack -> ne doit pas déclencher
    for (let y = 7.0; y >= -2.5; y -= 0.08) {
      const frame = renderSyntheticIceFrame(width, height, homography, {
        stone: { xM: 0, yFrontM: y },
      });
      const res = tracker.processFrame(frame, width, height, t);
      if (res.completedSplit) splits++;
      t += dt;
    }

    expect(splits).toBe(0);
    expect(tracker.getState()).toBe('READY');
  });

  it('auto-calibrates and tracks accurately from a strongly oblique side-camera angle (~25°)', () => {
    // Caméra décalée nettement sur le côté gauche de la glace :
    // la hog line et la tee line traversent l'image en diagonale (~25°)
    const obliqueCal: CalibrationPoints = {
      backCenter: { x: 0.34, y: 0.20 },
      houseLeft: { x: 0.14, y: 0.30 },
      houseRight: { x: 0.56, y: 0.24 },
      hogCenter: { x: 0.62, y: 0.78 },
    };
    const obliqueH = buildSheetHomography(scaleCalibration(obliqueCal, width, height))!;
    const emptyIce = renderSyntheticIceFrame(width, height, obliqueH);

    const auto = autoCalibrateFromFrame(emptyIce, width, height);
    expect(auto.confidence).toBeGreaterThan(0.5);
    // Vérifie que l'inclinaison latérale des deux bords de la maison est bien captée (gauche plus bas que droite)
    expect(auto.points.houseLeft.y).toBeGreaterThan(auto.points.houseRight.y);
    expect(Math.abs(auto.points.hogCenter.y - obliqueCal.hogCenter.y)).toBeLessThan(0.08);

    const tracker = new SplitTracker({ bgLearnRate: 0 });
    tracker.setCalibration(obliqueCal);
    tracker.captureBackground(emptyIce, width, height);

    const expectedSplit = 3.45;
    const speed = SHEET_CONSTANTS.SPLIT_DISTANCE_M / expectedSplit;
    const dt = 1 / 30;
    let t = 0;
    let measured: number | null = null;

    for (let y = -2.7; y <= 7.5; y += speed * dt) {
      const frame = renderSyntheticIceFrame(width, height, obliqueH, {
        stone: { xM: 0.0, yFrontM: y, includeThrower: y < 4.5 },
      });
      const res = tracker.processFrame(frame, width, height, t);
      if (res.completedSplit) measured = res.completedSplit.splitSec;
      t += dt;
    }

    expect(measured).not.toBeNull();
    expect(Math.abs(measured! - expectedSplit)).toBeLessThan(0.03);
  });

  it('stays locked on the granite stone and ignores a bright yellow broom head sliding ahead beside it', () => {
    const tracker = new SplitTracker({ bgLearnRate: 0 });
    tracker.setCalibration(calNorm);
    const emptyIce = renderSyntheticIceFrame(width, height, homography);
    tracker.captureBackground(emptyIce, width, height);

    const expectedSplit = 3.55;
    const speed = SHEET_CONSTANTS.SPLIT_DISTANCE_M / expectedSplit;
    const dt = 1 / 30;
    let t = 0;
    let measured: number | null = null;
    let maxLateralError = 0;
    let prematureResets = 0;
    let prevState = tracker.getState();

    for (let y = -2.7; y <= 7.5; y += speed * dt) {
      const frame = renderSyntheticIceFrame(width, height, homography, {
        stone: { xM: 0.0, yFrontM: y, includeThrower: y < 5.0 },
        // Balai jaune vif 60 cm sur le côté et légèrement en avance de 15 cm
        broomHead: { xM: 0.60, yFrontM: y + 0.15 },
      });
      const res = tracker.processFrame(frame, width, height, t);
      if (prevState === 'TIMING' && res.state === 'READY') prematureResets++;
      if (res.state === 'TIMING' && res.detection) {
        maxLateralError = Math.max(maxLateralError, Math.abs(res.detection.sheetX - 0.0));
      }
      if (res.completedSplit) measured = res.completedSplit.splitSec;
      prevState = res.state;
      t += dt;
    }

    expect(prematureResets).toBe(0);
    expect(maxLateralError).toBeLessThan(0.20);
    expect(measured).not.toBeNull();
    expect(Math.abs(measured! - expectedSplit)).toBeLessThan(0.04);
  });
});
