import { describe, it, expect, vi } from 'vitest';
import {
  AuraCurveAdapter,
  auraChecksum,
  auraProfileBytes,
  isAuraPacket,
} from '../../src/scales/aura-curve.js';
import { adapters } from '../../src/scales/index.js';
import { uuid16 } from '../../src/scales/body-comp-helpers.js';
import type { ScaleReading } from '../../src/interfaces/scale-adapter.js';
import { FAKE_ADDRESS } from '../helpers/replay/session.js';
import {
  AURA_CURVE_MSD,
  BSS_AURA_RESENT_A3,
  BSS_AURA_UNACKED_A3,
  BSS_ROBI_BAREFOOT,
  FITDAYS_HISTORY_SYNC,
  FITDAYS_LIVE_WEIGH_IN,
} from '../helpers/aura-curve-captures.js';
import {
  defaultProfile,
  expectMatches,
  expectValidMetrics,
  makeConnectionContext,
  mockPeripheral,
} from '../helpers/scale-test-utils.js';

const hex = (h: string): Buffer => Buffer.from(h, 'hex');

/** Frames copied from tests/helpers/aura-curve-captures.ts (checked below). */
const A1 = 'd10a00a1337116230019010a190000000000001b';
const A2_SETTLING = '450700a2011901b88c0000000000000000000021';
const A2_SETTLED = '5e0700a2031901bb70000000000000000000002a';
const A3_PART0 = 'd61a00a31901bb700000f50c350bd109ce097e38';
const A3_PART1 = 'd61a0100e60acd0a5f0898086600000000000034';
const A4_SOCKS_PART0 = 'd21e00a46b22dd621901bdc80000000005000519';
const A4_SOCKS_PART1 = 'd21e01000500050000000500050005000500001e';
const A4_BAREFOOT_PART0 = 'd31e00a46b22dde81901bbac0000f20c620bcc2e';
const A4_BAREFOOT_PART1 = 'd31e0109dd098d00e80af00a46089d086b000026';
const A0 = '3f0300a001000000000000000000000000000021';
/** Fitdays' writes on FFB1 in connection 2, clock 0x6b22e083 (redacted profile). */
const FITDAYS_B1 = '011000b16b22e08381e001ac1770983f13880028';
const FITDAYS_B2 = '020600b201ac177098000000000000000000003e';

const CAPTURED = new Set(
  [...FITDAYS_HISTORY_SYNC, ...FITDAYS_LIVE_WEIGH_IN, ...BSS_ROBI_BAREFOOT].map((l) => l[3]),
);

function feed(adapter: AuraCurveAdapter, ...frames: string[]): (ScaleReading | null)[] {
  return frames.map((f) => adapter.parseNotification(hex(f)));
}

describe('AuraCurveAdapter', () => {
  it('uses frames from the captures byte for byte', () => {
    for (const f of [A1, A2_SETTLING, A2_SETTLED, A3_PART0, A3_PART1, A0]) {
      expect(CAPTURED.has(f), f).toBe(true);
    }
    for (const f of [A4_BAREFOOT_PART0, A4_BAREFOOT_PART1, A4_SOCKS_PART0, A4_SOCKS_PART1]) {
      expect(CAPTURED.has(f), f).toBe(true);
    }
    expect(CAPTURED.has(FITDAYS_B1) && CAPTURED.has(FITDAYS_B2)).toBe(true);
  });

  describe('matches()', () => {
    const adapter = new AuraCurveAdapter();
    const echo = { ...AURA_CURVE_MSD };

    it('claims the name, the MAC echo and the company id with FFB0', () => {
      expectMatches(adapter, {
        yes: [
          'Aura Curve',
          { localName: '', address: FAKE_ADDRESS, serviceUuids: [], manufacturerData: echo },
          { localName: '', serviceUuids: ['ffb0'], manufacturerData: echo },
        ],
        no: [
          'Robi S9',
          { localName: '', address: '02:00:00:00:28:AC', serviceUuids: [], manufacturerData: echo },
          {
            localName: '',
            serviceUuids: ['ffb0'],
            manufacturerData: { id: 0x27ac, data: echo.data },
          },
        ],
      });
    });

    it('wins over Robi S9 and MGB after discovery', () => {
      const info = {
        ...mockPeripheral('Aura Curve', [uuid16(0xffb0)], AURA_CURVE_MSD, [
          uuid16(0xffb1),
          uuid16(0xffb2),
          uuid16(0xffb3),
        ]),
        address: FAKE_ADDRESS,
      };
      const claimants = adapters.filter((a) => a.matches(info)).map((a) => a.name);
      expect(claimants).toContain('Robi S9');
      const top = adapters
        .filter((a) => a.matches(info))
        .sort((a, b) => (b.match?.priority ?? 0) - (a.match?.priority ?? 0))[0];
      expect(top.name).toBe('Aura Curve');
    });
  });

  describe('packets', () => {
    it('checks the low five bits of the trailer only', () => {
      expect(isAuraPacket(hex(A1))).toBe(true);
      // Upper trailer bits set in connection 2 (`3b` for the same body as `1b`).
      expect(isAuraPacket(hex('d50a00a1337116230019010a190000000000003b'))).toBe(true);
      // A1 with byte 19 changed from 1b to 1c.
      expect(isAuraPacket(hex(A1.slice(0, 38) + '1c'))).toBe(false);
      expect(auraChecksum(hex(A3_PART1))).toBe(0x14);
    });

    it('packs the profile as Fitdays does', () => {
      const p = defaultProfile({ height: 172, age: 24, gender: 'male', lastKnownWeight: 60 });
      expect(auraProfileBytes(p).toString('hex')).toBe('ac177098');
      expect(auraProfileBytes(defaultProfile({ gender: 'female', age: 30 }))[3]).toBe(0x1e);
    });
  });

  describe('onConnected()', () => {
    it('writes B1, B2, B1 like Fitdays', async () => {
      vi.useFakeTimers({ now: 0x6b22e083 * 1000 });
      try {
        const adapter = new AuraCurveAdapter();
        adapter.onSessionStart();
        const writes: string[] = [];
        const ctx = makeConnectionContext({
          profile: defaultProfile({ height: 172, age: 24, gender: 'male', lastKnownWeight: 60 }),
          write: vi.fn(async (_u: string, d: Buffer | number[]) => {
            writes.push(Buffer.from(d).toString('hex'));
          }),
        });
        await adapter.onConnected(ctx);
        // Fitdays numbers them 01..03 because its A1 ack went first.
        expect(writes.map((w) => w.slice(2))).toEqual([
          FITDAYS_B1.slice(2),
          FITDAYS_B2.slice(2),
          '1000b16b22e08381e001ac1770982f13880038',
        ]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('buildAck()', () => {
    it('acknowledges A1 and the last part of A3 and A4, nothing else', () => {
      const adapter = new AuraCurveAdapter();
      adapter.onSessionStart();
      expect(adapter.buildAck(hex(A1))?.toString('hex')).toBe(
        '000300b0d1000000000000000000000000000001',
      );
      expect(adapter.buildAck(hex(A2_SETTLED))).toBeNull();
      expect(adapter.buildAck(hex(A0))).toBeNull();
      expect(adapter.buildAck(hex(A3_PART0))).toBeNull();
      expect(adapter.buildAck(hex(A3_PART1))?.toString('hex').slice(2)).toBe(
        '0300b0d6000000000000000000000000000006',
      );
      expect(adapter.buildAck(hex(A4_BAREFOOT_PART0))).toBeNull();
      expect(adapter.buildAck(hex(A4_BAREFOOT_PART1))?.subarray(3, 5).toString('hex')).toBe('b0d3');
    });
  });

  describe('parseNotification()', () => {
    it('decodes the two-part A3 with Fitdays order and frequencies', () => {
      const adapter = new AuraCurveAdapter();
      adapter.onSessionStart();
      const [first, result] = feed(adapter, A2_SETTLED, A3_PART0, A3_PART1).slice(1);
      expect(first).toBeNull();
      expect(result).toMatchObject({
        weight: 113.52,
        impedance: 0,
        scaleComposition: {
          trunk: { at20kHz: 24.5, at100kHz: 23 },
          leftArm: { at20kHz: 312.5, at100kHz: 276.5 },
          rightArm: { at20kHz: 302.5, at100kHz: 265.5 },
          leftLeg: { at20kHz: 243, at100kHz: 215 },
          rightLeg: { at20kHz: 251, at100kHz: 220 },
        },
      });
      expect(adapter.isComplete(result!)).toBe(true);
      expect(adapter.isFinal(result!)).toBe(true);
    });

    it('keeps reassembling across an A0 between the parts', () => {
      // Derived: captured frames, A0 placed between the two A3 parts.
      const adapter = new AuraCurveAdapter();
      adapter.onSessionStart();
      const [, , result] = feed(adapter, A2_SETTLED, A3_PART0, A0, A3_PART1).slice(1);
      expect(result?.weight).toBe(113.52);
    });

    it('acks but skips an A3 resent before any live weight', () => {
      const lines = (l: readonly (readonly string[])[]): string[] => l.map((x) => x[3]);
      const first = new AuraCurveAdapter();
      first.onSessionStart();
      const exported = feed(first, ...lines(BSS_AURA_UNACKED_A3)).at(-1);
      expect(exported?.weight).toBe(113.2);

      const next = new AuraCurveAdapter();
      next.onSessionStart();
      const [part0, part1] = lines(BSS_AURA_RESENT_A3);
      expect(part1).toBe(lines(BSS_AURA_UNACKED_A3).at(-1));
      expect(feed(next, part0, part1)).toEqual([null, null]);
      next.buildAck(hex(part0));
      expect(next.buildAck(hex(part1))?.subarray(3, 5).toString('hex')).toBe('b0eb');
      expect(next.isCompositionPending()).toBe(false);
    });

    it('skips a resent A3 even when an A2 lands between its parts', () => {
      // Derived: captured frames, a settled A2 placed between the two resent A3 parts.
      const adapter = new AuraCurveAdapter();
      adapter.onSessionStart();
      const [part0, part1] = BSS_AURA_RESENT_A3.map((l) => l[3]);
      const [, , resent] = feed(adapter, part0, A2_SETTLED, part1);
      expect(resent).toBeNull();
      adapter.buildAck(hex(part0));
      expect(adapter.buildAck(hex(part1))?.subarray(3, 5).toString('hex')).toBe('b0eb');
      expect(adapter.isCompositionPending()).toBe(true);
      const [, result] = feed(adapter, A3_PART0, A3_PART1);
      expect(result?.weight).toBe(113.52);
      expect(adapter.isFinal(result!)).toBe(true);
    });

    it('matches Fitdays on a stored A4 record', () => {
      const adapter = new AuraCurveAdapter();
      adapter.onSessionStart();
      const [, rec] = feed(adapter, A4_BAREFOOT_PART0, A4_BAREFOOT_PART1);
      // Fitdays: 113.58 kg at 1797447144, [24.2, 317.0, 302.0, 252.5, 244.5, 23.2, 280.0, 263.0, 220.5, 215.5]
      expect(rec).toMatchObject({
        weight: 113.58,
        fromMemory: true,
        timestamp: new Date(1797447144 * 1000),
        scaleComposition: {
          trunk: { at20kHz: 24.2, at100kHz: 23.2 },
          leftArm: { at20kHz: 317, at100kHz: 280 },
          rightArm: { at20kHz: 302, at100kHz: 263 },
          leftLeg: { at20kHz: 244.5, at100kHz: 215.5 },
          rightLeg: { at20kHz: 252.5, at100kHz: 220.5 },
        },
      });
    });

    it('drops the impedances of a weigh-in in socks', () => {
      const adapter = new AuraCurveAdapter();
      adapter.onSessionStart();
      const [, rec] = feed(adapter, A4_SOCKS_PART0, A4_SOCKS_PART1);
      expect(rec?.weight).toBe(114.12);
      expect(rec?.scaleComposition).toBeUndefined();
    });

    it('holds a settled A2 for the A3', () => {
      const adapter = new AuraCurveAdapter();
      adapter.onSessionStart();
      const [settling, settled] = feed(adapter, A2_SETTLING, A2_SETTLED);
      expect(adapter.isComplete(settling!)).toBe(false);
      expect(adapter.isComplete(settled!)).toBe(true);
      expect(adapter.isFinal(settled!)).toBe(false);
      expect(adapter.isCompositionPending()).toBe(true);
      feed(adapter, A3_PART0, A3_PART1);
      expect(adapter.isCompositionPending()).toBe(false);
    });
  });

  describe('computeMetrics()', () => {
    it('exports the segment impedances next to the estimate', () => {
      const adapter = new AuraCurveAdapter();
      adapter.onSessionStart();
      const [, , result] = feed(adapter, A2_SETTLED, A3_PART0, A3_PART1);
      const payload = expectValidMetrics(adapter, result!);
      expect(payload).toMatchObject({
        impedanceTrunk20kHz: 24.5,
        impedanceLeftArm100kHz: 276.5,
        impedanceRightLeg20kHz: 251,
      });
    });
  });
});
