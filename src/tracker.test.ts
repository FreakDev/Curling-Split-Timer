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
  it('stays silent when the calibrated corridor does not show a curling sheet', () => {
    // Scène sans piste (couleurs vives, motif animé) avec une tache sombre qui traverse l'image
    const tracker = new SplitTracker();
    tracker.setCalibration(calNorm);
    const dt = 1 / 30;
    let published = 0;
    let splits = 0;
    let timing = 0;
    for (let f = 0; f < 150; f++) {
      const rgba = new Uint8ClampedArray(width * height * 4);
      for (let py = 0; py < height; py++) {
        for (let px = 0; px < width; px++) {
          const o = (py * width + px) * 4;
          const band = Math.floor((px + py + f * 3) / 20) % 4;
          rgba[o] = [200, 40, 60, 120][band];
          rgba[o + 1] = [60, 160, 50, 90][band];
          rgba[o + 2] = [40, 60, 190, 30][band];
          rgba[o + 3] = 255;
        }
      }
      const cy = Math.round(height * 0.2 + f * 1.5);
      for (let py = cy; py < cy + 8 && py < height; py++) {
        for (let px = 80; px < 90; px++) {
          const o = (py * width + px) * 4;
          rgba[o] = 20;
          rgba[o + 1] = 20;
          rgba[o + 2] = 20;
        }
      }
      const res = tracker.processFrame(rgba, width, height, f * dt);
      if (res.detection) published++;
      if (res.state === 'TIMING') timing++;
      if (res.completedSplit) splits++;
    }
    expect(tracker.getState()).toBe('NO_ICE');
    expect(published).toBe(0);
    expect(timing).toBe(0);
    expect(splits).toBe(0);
  });

  it('ignores a player shuffling back and forth across the back line', () => {
    // Pieds d'un joueur qui piétine autour de la back line : franchissements rapides vers l'avant,
    // mais aucune glisse régulière vers la hog line -> ni détection affichée ni chrono
    const tracker = new SplitTracker({ bgLearnRate: 0 });
    tracker.setCalibration(calNorm);
    const emptyIce = renderSyntheticIceFrame(width, height, homography);
    tracker.captureBackground(emptyIce, width, height);
    const dt = 1 / 30;
    let published = 0;
    let timing = 0;
    let splits = 0;
    for (let f = 0; f < 240; f++) {
      const t = f * dt;
      const y = SHEET_CONSTANTS.Y_BACK_M + 0.45 * Math.sin((2 * Math.PI * t) / 1.2);
      const frame = renderSyntheticIceFrame(width, height, homography, {
        stone: { xM: 0.1, yFrontM: y, includeThrower: true },
      });
      const res = tracker.processFrame(frame, width, height, t);
      if (res.detection) published++;
      if (res.state === 'TIMING') timing++;
      if (res.completedSplit) splits++;
    }
    expect(published).toBe(0);
    expect(timing).toBe(0);
    expect(splits).toBe(0);
  });

  it('ignores camera shake, then still times the next real throw', () => {
    const tracker = new SplitTracker({ bgLearnRate: 0 });
    tracker.setCalibration(calNorm);
    const emptyIce = renderSyntheticIceFrame(width, height, homography);
    tracker.captureBackground(emptyIce, width, height);
    // Pierre immobile près du hack pendant que le téléphone tremble
    const restingStone = renderSyntheticIceFrame(width, height, homography, {
      stone: { xM: 0.2, yFrontM: -2.4, includeThrower: true },
    });
    const shift = (src: Uint8ClampedArray, dx: number, dy: number): Uint8ClampedArray => {
      const out = new Uint8ClampedArray(src.length);
      for (let py = 0; py < height; py++) {
        const sy = Math.min(height - 1, Math.max(0, py - dy));
        for (let px = 0; px < width; px++) {
          const sx = Math.min(width - 1, Math.max(0, px - dx));
          const o = (py * width + px) * 4;
          const so = (sy * width + sx) * 4;
          out[o] = src[so];
          out[o + 1] = src[so + 1];
          out[o + 2] = src[so + 2];
          out[o + 3] = 255;
        }
      }
      return out;
    };
    const dt = 1 / 30;
    let t = 0;
    let shakePublished = 0;
    let shakeTiming = 0;
    for (let f = 0; f < 120; f++) {
      const dx = Math.round(7 * Math.sin(f * 0.5));
      const dy = Math.round(9 * Math.sin(f * 0.37 + 1));
      const res = tracker.processFrame(shift(restingStone, dx, dy), width, height, t);
      if (res.detection) shakePublished++;
      if (res.state === 'TIMING' || res.completedSplit) shakeTiming++;
      t += dt;
    }
    expect(shakePublished).toBe(0);
    expect(shakeTiming).toBe(0);

    // Caméra de nouveau stable : un vrai lancer doit être chronométré normalement
    for (let k = 0; k < 45; k++) {
      tracker.processFrame(restingStone, width, height, t);
      t += dt;
    }
    const expectedSplit = 3.7;
    const speed = SHEET_CONSTANTS.SPLIT_DISTANCE_M / expectedSplit;
    let measured: number | null = null;
    for (let y = -2.4; y <= 7.5; y += speed * dt) {
      const frame = renderSyntheticIceFrame(width, height, homography, {
        stone: { xM: 0.2, yFrontM: y, includeThrower: y < 4.5 },
      });
      const res = tracker.processFrame(frame, width, height, t);
      if (res.completedSplit) measured = res.completedSplit.splitSec;
      t += dt;
    }
    expect(measured).not.toBeNull();
    expect(Math.abs(measured! - expectedSplit)).toBeLessThan(0.03);
  });
});
