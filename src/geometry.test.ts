import { describe, expect, it } from 'vitest';
import {
  applyHomography,
  buildSheetHomography,
  interpolateForwardCrossing,
  SHEET_CONSTANTS,
  SHEET_WORLD_ANCHORS,
  type CalibrationPoints,
} from './geometry';

describe('geometry homography & sub-frame interpolation', () => {
  const sampleCal: CalibrationPoints = {
    backCenter: { x: 160, y: 110 },
    houseLeft: { x: 96, y: 162 },
    houseRight: { x: 224, y: 162 },
    hogCenter: { x: 158, y: 420 },
  };

  it('maps the 4 curling anchors accurately round-trip', () => {
    const h = buildSheetHomography(sampleCal);
    expect(h).not.toBeNull();

    for (const key of ['backCenter', 'hogCenter', 'houseLeft', 'houseRight'] as const) {
      const projected = applyHomography(h!.sheetToImage, SHEET_WORLD_ANCHORS[key]);
      expect(projected).not.toBeNull();
      expect(projected!.x).toBeCloseTo(sampleCal[key].x, 4);
      expect(projected!.y).toBeCloseTo(sampleCal[key].y, 4);

      const inverted = applyHomography(h!.imageToSheet, projected!);
      expect(inverted).not.toBeNull();
      expect(inverted!.x).toBeCloseTo(SHEET_WORLD_ANCHORS[key].x, 4);
      expect(inverted!.y).toBeCloseTo(SHEET_WORLD_ANCHORS[key].y, 4);
    }
  });

  it('rejects degenerate collinear points', () => {
    const degenerate: CalibrationPoints = {
      backCenter: { x: 100, y: 100 },
      houseLeft: { x: 100, y: 200 },
      houseRight: { x: 100, y: 300 },
      hogCenter: { x: 100, y: 400 },
    };
    expect(buildSheetHomography(degenerate)).toBeNull();
  });

  it('interpolates forward crossing to sub-millisecond accuracy', () => {
    // Vitesse 2.15 m/s entre frame t=1.000 et t=1.0333 (30 fps)
    const speed = 2.15;
    const tTrue = 1.019;
    const t0 = 1.0;
    const t1 = 1.0 + 1 / 30;
    const y0 = SHEET_CONSTANTS.Y_BACK_M - speed * (tTrue - t0);
    const y1 = SHEET_CONSTANTS.Y_BACK_M + speed * (t1 - tTrue);

    const tEst = interpolateForwardCrossing(y0, t0, y1, t1, SHEET_CONSTANTS.Y_BACK_M);
    expect(tEst).not.toBeNull();
    expect(Math.abs(tEst! - tTrue)).toBeLessThan(0.0005);
  });

  it('returns null on backward crossing', () => {
    const tEst = interpolateForwardCrossing(
      SHEET_CONSTANTS.Y_BACK_M + 0.1,
      1.0,
      SHEET_CONSTANTS.Y_BACK_M - 0.1,
      1.033,
      SHEET_CONSTANTS.Y_BACK_M,
    );
    expect(tEst).toBeNull();
  });
});
