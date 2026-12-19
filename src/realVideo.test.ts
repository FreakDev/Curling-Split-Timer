import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { autoCalibrateFromFrame } from './autoCalibrate';
import { SplitTracker } from './tracker';

const samplePath = resolve(__dirname, '../samples/kH2LHNt6rzA.mp4');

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
