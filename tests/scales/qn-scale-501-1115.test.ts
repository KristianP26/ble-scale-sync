import { afterEach, describe, expect, it, vi } from 'vitest';
import { bleLog } from '../../src/ble/types.js';
import {
  decodeExtendedResult,
  extendedResultChecks,
  hasValidSumChecksum,
  joinExtendedResultParts,
} from '../../src/scales/qn-scale/frames.js';
import {
  BURSTS_501,
  BURSTS_1201_501,
  LIVE_FINAL_1115_501,
  LIVE_FINAL_1201_501,
} from '../fixtures/qn/cs10g-501-parts.js';
import { katchRounding } from '../fixtures/qn/frames.js';
import {
  SESSION_1115_2046,
  SESSION_1115_2100,
  session as session1115,
} from '../fixtures/qn/cs10g-501-1115.js';
import { freshAdapter, replaySession } from '../helpers/replay/session.js';
import type { Trace } from '../helpers/replay/trace.js';
import type { ScaleCompositionPin } from '../../src/scales/qn-scale/own-composition.js';

/**
 * #501: the two CS10G weigh-ins of the log of 2026-11-15 whose 0xB1 came whole
 * in three parts (fixtures/qn/cs10g-501-1115.ts). The frames are captured; the
 * session runs on the fixture's own profile and with `ble.qn_algorithm` set, so
 * the scale's own composition is judged by the same gate as any other.
 */

const recordOf = (i: number) => {
  const b = BURSTS_501[i];
  const joined = joinExtendedResultParts([b.p1, b.p2, b.p3])!;
  return decodeExtendedResult(joined)!;
};

describe.each([
  ['2026-11-15', BURSTS_501, LIVE_FINAL_1115_501],
  ['2026-12-01', BURSTS_1201_501, LIVE_FINAL_1201_501],
] as const)('the 0xB1 triples of the CS10G log of %s (#501)', (_day, bursts, live) => {
  it.each(bursts.map((b) => [b.at1, b] as const))(
    'came as parts of 45, 45 and 39 bytes with [1] their length and [3] 1 to 3 (%s)',
    (_at, b) => {
      for (const [part, index, length] of [
        [b.p1, 1, 45],
        [b.p2, 2, 45],
        [b.p3, 3, 39],
      ] as const) {
        expect(part).toHaveLength(length);
        expect([part[0], part[1], part[2], part[3]]).toEqual([0xb1, length, 3, index]);
        expect(hasValidSumChecksum(part)).toBe(true);
      }
    },
  );

  it('has parts 2 and 3 that are the same bytes in both, and a part 1 that differs in the measured channels only', () => {
    const [a, b] = bursts;
    expect(a.p2.equals(b.p2)).toBe(true);
    expect(a.p3.equals(b.p3)).toBe(true);
    const differing = [...a.p1.keys()].filter((i) => a.p1[i] !== b.p1[i]);
    expect(differing.length).toBeGreaterThan(0);
    // The payload starts at [4]: [7..26] are the ten measured channels, the last byte is the checksum.
    for (const i of differing) {
      expect(i === a.p1.length - 1 || (i >= 7 && i <= 26)).toBe(true);
    }
    // The weight, the user slot and the corrected channels are the same.
    expect(a.p1.subarray(4, 7).equals(b.p1.subarray(4, 7))).toBe(true);
    expect(a.p1.subarray(27, 44).equals(b.p1.subarray(27, 44))).toBe(true);
  });

  it('has a stable live frame of user slot 2 at the weight of its triples, with a valid checksum', () => {
    for (const b of bursts) {
      const decoded = decodeExtendedResult(joinExtendedResultParts([b.p1, b.p2, b.p3])!)!;
      // The live 0x10 is big-endian at [5..6], the 0xB1 little-endian.
      expect(live.frame.readUInt16BE(5) / 100).toBe(decoded.result.weight);
      expect(decoded.result.slot).toBe(2);
    }
    expect(hasValidSumChecksum(live.frame)).toBe(true);
    expect(live.frame.subarray(2, 4)).toEqual(Buffer.from([0x02, 0x01]));
  });
});

describe('the 0xB1 triples of the CS10G log of 2026-11-15, decoded (#501)', () => {
  it.each(BURSTS_501.map((b, i) => [b.at1, i] as const))(
    'holds the relations of the scale record, and a BMI that is not bmiFine (%s)',
    (_at, i) => {
      const decoded = recordOf(i);
      const c = extendedResultChecks(decoded);
      expect(c.leanPlusFat).toBeCloseTo(100, 5);
      expect(Math.abs(c.muscleVsLeanLessBone)).toBeLessThanOrEqual(0.1 + 1e-9);
      const w = decoded.result.weight;
      expect(Math.abs(c.bmrVsKatchMcArdle)).toBeLessThanOrEqual(
        katchRounding(w, decoded.result.fatPercent),
      );
      expect(Math.abs(c.bmrVsKatchMcArdle)).toBeLessThanOrEqual(2);
      // bmiFine is no detector of a mixed record: here it is half a point off a BMI that is
      // right for the whole-cm height (hypothesis, #501), so no check reads it.
      expect(Math.abs(c.bmiVsBmiFine)).toBeGreaterThan(0.5);
      // The BMI of the record fits a whole-cm height.
      const cm = Math.sqrt(w / decoded.composition.bmi) * 100;
      expect(Math.abs(cm - Math.round(cm))).toBeLessThan(0.3);
    },
  );
});

describe('the two CS10G sessions of 2026-11-15 through the session (#501, D103)', () => {
  const fixture = session1115;
  const trace = (name: string): Trace => fixture.traces[name];
  const run = async (name: string) => {
    const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
    const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
    try {
      const adapter = freshAdapter(fixture);
      const result = await replaySession(adapter, trace(name), fixture);
      return {
        result,
        debug: debug.mock.calls.map((c) => String(c[0])),
        info: info.mock.calls.map((c) => String(c[0])),
      };
    } finally {
      debug.mockRestore();
      info.mockRestore();
    }
  };
  const USED = "QN: using the scale's own body composition for this weigh-in (#331)";

  afterEach(() => vi.restoreAllMocks());

  it('has a 0x12 with the fake MAC and a valid checksum in both sessions', () => {
    for (const lines of [SESSION_1115_2046, SESSION_1115_2100]) {
      const info = Buffer.from(lines[0][2].replace(/ /g, ''), 'hex');
      expect(info[0]).toBe(0x12);
      expect([...info.subarray(3, 9)]).toEqual([0x01, 0x00, 0x00, 0x00, 0x00, 0x02]);
      expect(hasValidSumChecksum(info)).toBe(true);
    }
  });

  it("puts the 20:46 weigh-in together and exports the scale's own composition", async () => {
    const { result, debug, info } = await run('501-cs10g-1115-live-then-b1');
    const { result: R, composition: C } = recordOf(0);
    expect(result.settled.by).toBe('reading');
    expect(result.reading).toMatchObject({ weight: R.weight, impedance: 0 });
    expect(result.reading).toHaveProperty('scaleComposition');
    expect(debug.some((l) => l.startsWith('QN: 0xb1 put together from 3 parts (45, 45, 39'))).toBe(
      true,
    );
    expect(info).toContain(USED);
    expect(info.filter((l) => l.includes('not exported yet'))).toEqual([]);
    // Every value of the set comes from the bytes of the three parts.
    expect(result.payload).toMatchObject({
      bodyFatPercent: R.fatPercent,
      waterPercent: C.water,
      visceralFat: C.visceral,
      bmr: C.bmr,
      metabolicAge: C.bodyAge,
      skeletalMusclePercent: C.skeletalMuscle,
    });
    expect(result.payload!.muscleMass).toBeCloseTo((C.muscle * R.weight) / 100, 2);
    expect(result.payload!.boneMass).toBeCloseTo((C.bone * R.weight) / 100, 2);
  });

  // The scale was woken by the person stepping on: no live frame on the link,
  // the 0xB1 about 13 s after the acceptance, the length of its BIA (#501).
  it("puts the 21:00 weigh-in together and exports the scale's own composition without a live frame", async () => {
    const { result, debug, info } = await run('501-cs10g-1115-b1-without-live');
    const { result: R, composition: C } = recordOf(1);
    expect(result.settled.by).toBe('reading');
    expect(result.reading).toMatchObject({ weight: R.weight, impedance: 0 });
    const pin = result.reading!.scaleComposition as ScaleCompositionPin;
    expect(pin.measuredAfterVisit).toBe(false);
    expect(pin.resultAfterVisitMs).toBeGreaterThanOrEqual(12_000);
    expect(debug.filter((l) => l.startsWith('QN: the 0xb1 came '))).toEqual([
      `QN: the 0xb1 came ${(pin.resultAfterVisitMs! / 1000).toFixed(1)} s after the scale ` +
        'accepted the profile (#501)',
    ]);
    expect(info).toContain(USED);
    expect(result.payload).toMatchObject({
      bodyFatPercent: R.fatPercent,
      waterPercent: C.water,
      skeletalMusclePercent: C.skeletalMuscle,
    });
  });

  it('sends the same visit in both: user slot 2, key 1000, the algorithm option', async () => {
    for (const name of ['501-cs10g-1115-live-then-b1', '501-cs10g-1115-b1-without-live']) {
      const { result } = await run(name);
      const visit = result.writes.find((w) => w.hex.startsWith('a00d02'))!;
      const frame = Buffer.from(visit.hex, 'hex');
      expect([frame[3], frame.readUInt16BE(4), frame[10]]).toEqual([2, 1000, 4]);
    }
  });

  it('gives the weight of the first part when the third never comes, after the hold', async () => {
    const { result } = await run('501-cs10g-1115-parts-1-2-then-silence');
    expect(result.settled.by).toBe('reading');
    expect(result.reading).toEqual({ weight: recordOf(0).result.weight, impedance: 0 });
    expect(result.reading).not.toHaveProperty('scaleComposition');
  });

  it('gives the weight of the first part when the link drops after the second', async () => {
    const { result } = await run('501-cs10g-1115-parts-1-2-then-link-drop');
    expect(result.settled.by).toBe('disconnect');
    expect(result.reading).toEqual({ weight: recordOf(0).result.weight, impedance: 0 });
    expect(result.reading).not.toHaveProperty('scaleComposition');
  });
});
