import { describe, it, expect, vi } from 'vitest';
import { RenphoScaleAdapter } from '../../src/scales/renpho.js';
import type { ConnectionContext } from '../../src/interfaces/scale-adapter.js';
import { uuid16 } from '../../src/scales/body-comp-helpers.js';
import { isHistoricalReading } from '../../src/interfaces/reading-time.js';
import { bleLog } from '../../src/ble/types.js';
import { QnScaleAdapter } from '../../src/scales/qn-scale/index.js';
import {
  mockPeripheral,
  defaultProfile,
  assertPayloadRanges,
} from '../helpers/scale-test-utils.js';
import {
  ADVERT_569,
  AR003_ADVERT,
  AR003_ADVERT_NODE_BLE,
  AR003_CHARS,
  AR003_COMPOSITION,
  AR003_LIVE,
  AR003_MSD,
  AR003_SERVICES,
  AR003_WEIGH_IN,
  AR003_WEIGH_IN_NOW,
  ar003CharsWithout,
} from '../helpers/renpho-a-r003.js';
import { ADVERT_501 } from '../fixtures/qn/cs10g-501.js';
import { session as ar003 } from '../fixtures/renpho/a-r003.js';
import { session as wbe28510 } from '../fixtures/renpho/es-wbe28-510.js';
import { replaySession } from '../helpers/replay/session.js';

const CHR_WEIGHT = uuid16(0x2a9d);
const CHR_BODYCOMP = uuid16(0x2a9c);
const CHR_UCP = uuid16(0x2a9f);
const CHR_VENDOR_NOTIFY = uuid16(0xffe1);
const CHR_VENDOR_WRITE = uuid16(0xffe2);
const CHR_GENDER = uuid16(0x2a8c);
const CHR_HEIGHT = uuid16(0x2a8e);
const CHR_DOB = uuid16(0x2a85);
const CHR_AGE = uuid16(0x2a80);
const CHR_VENDOR_2AFF = uuid16(0x2aff);

// Live frames decoded from the physical-device btsnoop capture.
// Weight frame 1374: flags 0x4E, raw 0x076A = 1898 → 94.9 kg (×0.05).
const WSS_FRAME = Buffer.from('4e6a07ea0707040c1a06aa00000000', 'hex');
// Body-comp packet 2 (frame 1477), in Renpho's own layout, not SIG (#507): its
// first two bytes are the body water. Read as flags 0x020C they put an
// "impedance" at [7..8], 0x0D00 → 332.8 Ω, from the wrong offset.
const BCS_PACKET2 = Buffer.from('0c02f901f70144000dec00a500290091020600', 'hex');
// Frame 1374 without its flags' time bit: 94.9 kg, no SIG Date Time.
const WSS_NO_TIME = Buffer.from('006a07', 'hex');
// Made up: a single SIG packet (flags 0x0202, no bit 12) whose fields fill it,
// Time Stamp 2026-07-04 12:26:08 and impedance 0x0D00 (tests/fixtures/renpho/es-wbe28.ts).
const BCS_SINGLE_SIG = Buffer.from('0202f901ea0707040c1a08000d', 'hex');

const hex = (h: string): Buffer => Buffer.from(h, 'hex');

// Frames of the #510 DEBUG log (tests/fixtures/renpho/es-wbe28-510.ts), from a
// scale clock on UTC: the 0x4E stamped 2026-10-31 13:51:24, the final 0x2E and
// 0x2A9C packet 1 stamped 13:47:19.
const WBE28_510 = {
  measuring: hex('4e9c04ea070a1f0d3318aa00000000'),
  final: hex('2e9c04ea070a1f0d2f13aaba00b200'),
  bcsPacket1: hex('7e535b00ea070a1f0d2f13aaf8054b02fc033004'),
};
const MEASURING_510 = Date.UTC(2026, 9, 31, 13, 51, 24);
const FINAL_510 = Date.UTC(2026, 9, 31, 13, 47, 19);
/** When the first #510 0x4E arrived. */
const RECEIVED_510 = Date.UTC(2026, 9, 31, 13, 46, 56, 47);
const HOUR = 60 * 60 * 1000;

function makeAdapter() {
  return new RenphoScaleAdapter();
}

function atClock(now: Date | number, fn: () => void): void {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  try {
    fn();
  } finally {
    vi.useRealTimers();
  }
}

/** Run on a host in `timeZone` at `now`; the suite runs in UTC. */
function inZoneAt(timeZone: string, now: number, fn: () => void): void {
  const saved = process.env.TZ;
  process.env.TZ = timeZone;
  try {
    atClock(now, fn);
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
}

/** Run at the time the capture's weight frame is stamped, so it reads as live. */
const atCaptureTime = (fn: () => void): void => atClock(new Date(2026, 6, 4, 12, 26, 10), fn);
/** Run just after the A-R003 weigh-in (tests/helpers/renpho-a-r003.ts), so it reads as live. */
const atAr003Time = (fn: () => void): void => atClock(AR003_WEIGH_IN_NOW, fn);

const ALL_CHARS = new Set([
  CHR_WEIGHT,
  CHR_BODYCOMP,
  CHR_UCP,
  CHR_VENDOR_NOTIFY,
  CHR_VENDOR_WRITE,
  CHR_GENDER,
  CHR_HEIGHT,
  CHR_DOB,
  CHR_AGE,
  CHR_VENDOR_2AFF,
]);

function makeCtx(over: Partial<ConnectionContext> = {}): ConnectionContext {
  return {
    profile: defaultProfile(),
    deviceAddress: '',
    availableChars: ALL_CHARS,
    write: vi.fn().mockResolvedValue(undefined),
    read: vi.fn().mockResolvedValue(Buffer.alloc(0)),
    subscribe: vi.fn().mockResolvedValue(undefined),
    ...over,
  } as ConnectionContext;
}

describe('RenphoScaleAdapter', () => {
  describe('matches()', () => {
    it('matches a real ES-WBE28 advert (renpho + SIG WSS/BCS, no QN UUID)', () => {
      expect(makeAdapter().matches(mockPeripheral('Renpho-Scale', ['181b', '181d']))).toBe(true);
    });
    it('matches case-insensitively without QN services', () => {
      expect(makeAdapter().matches(mockPeripheral('RENPHO', []))).toBe(true);
    });
    it.each(['ffe0', 'fff0', '0000ffe000001000800000805f9b34fb'])(
      'rejects renpho advertising QN service %s',
      (svc) => {
        expect(makeAdapter().matches(mockPeripheral('Renpho Scale', [svc]))).toBe(false);
      },
    );
    it('does not match an unrelated name', () => {
      expect(makeAdapter().matches(mockPeripheral('Yunmai ISM', []))).toBe(false);
    });

    // D-04: after GATT discovery the device carries the 0xFFE0 service that
    // hosts its vendor pair, which the service rule reads as QN. Its
    // characteristics (ALL_CHARS, from the #267 capture) say otherwise: the SIG
    // consent pair, and no QN write characteristic (0xFFF2 / 0xFFE3).
    it('claims the discovered ES-WBE28 on its characteristics, and QN declines it', () => {
      const discovered = {
        localName: 'Renpho-Scale',
        serviceUuids: [0x181b, 0x181d, 0x181c, 0xffe0].map(uuid16),
        characteristicUuids: [...ALL_CHARS],
      };
      expect(makeAdapter().matches(discovered)).toBe(true);
      expect(new QnScaleAdapter().matches(discovered)).toBe(false);
    });

    it('leaves a renpho device with the QN characteristic pair to QN', () => {
      const qn = {
        localName: 'Renpho',
        serviceUuids: [uuid16(0xfff0)],
        characteristicUuids: [0xfff1, 0xfff2, 0x2a9d, 0x2a9f].map(uuid16),
      };
      expect(makeAdapter().matches(qn)).toBe(false);
      expect(new QnScaleAdapter().matches(qn)).toBe(true);
    });

    // #507, #569: the A-R003 advertises no name (tests/helpers/renpho-a-r003.ts)
    // and has the QN pair next to the SIG stack, so QN claims it. The shape of the
    // scale of #569 is the same; the claim itself is pinned on QN's side below
    // and in qn-scale.test.ts. What stays Renpho's is the nameless device with
    // the six characteristics and no QN pair (the ES-WBE28 of #267).
    describe('nameless (Renpho A-R003, #507, #569)', () => {
      const qn = new QnScaleAdapter();
      const withMsd = (data: Buffer) => ({
        ...AR003_ADVERT,
        manufacturerData: { id: 0xffff, data },
      });

      it('declines the advertisement, with 0x181D or with no services reported (node-ble)', () => {
        expect(makeAdapter().matches(AR003_ADVERT)).toBe(false);
        expect(makeAdapter().matches(AR003_ADVERT_NODE_BLE)).toBe(false);
        expect(makeAdapter().matches(ADVERT_569)).toBe(false);
      });

      it('declines the six characteristics when the QN pair is there too', () => {
        const a = makeAdapter();
        expect(a.matches({ ...AR003_ADVERT, characteristicUuids: AR003_CHARS })).toBe(false);
        expect(
          a.matches({
            ...AR003_ADVERT,
            serviceUuids: ['181d', ...AR003_SERVICES],
            characteristicUuids: AR003_CHARS,
          }),
        ).toBe(false);
        // mqtt-proxy autonomous connect without a cached advertisement.
        expect(
          a.matches({ localName: '', serviceUuids: [], characteristicUuids: AR003_CHARS }),
        ).toBe(false);
      });

      // The QN pair is notify 0xFFF1 or 0xFFE1 and write 0xFFF2 or 0xFFE3; 0xFFE1
      // is one of the six, so a write half completes it.
      it.each([
        ['fff1 / fff2', [0xfff1, 0xfff2]],
        ['fff1 / ffe3', [0xfff1, 0xffe3]],
        ['ffe1 / fff2', [0xffe1, 0xfff2]],
        ['ffe1 / ffe3', [0xffe1, 0xffe3]],
      ])('declines the six characteristics with the QN pair %s, and QN claims them', (_l, pair) => {
        const six = [0x2a9f, 0x2a9d, 0x2a9c, 0xffe1, 0xffe2, 0x2aff];
        const device = {
          localName: '',
          serviceUuids: [],
          characteristicUuids: [...new Set([...six, ...pair])].map(uuid16),
        };
        expect(makeAdapter().matches(device)).toBe(false);
        expect(qn.matches(device)).toBe(true);
      });

      // A transport can report the UUIDs dashed and in any case.
      it('reads dashed, upper case characteristic UUIDs the same way', () => {
        const dashed = AR003_CHARS.map((u) =>
          `${u.slice(0, 8)}-${u.slice(8, 12)}-${u.slice(12, 16)}-${u.slice(16, 20)}-${u.slice(20)}`.toUpperCase(),
        );
        const device = { localName: '', serviceUuids: [], characteristicUuids: dashed };
        expect(makeAdapter().matches(device)).toBe(false);
        expect(qn.matches(device)).toBe(true);
      });

      it('claims a nameless ES-WBE28 on the #267 characteristics, and QN declines it', () => {
        const device = { localName: '', serviceUuids: [], characteristicUuids: [...ALL_CHARS] };
        expect(makeAdapter().matches(device)).toBe(true);
        expect(qn.matches(device)).toBe(false);
      });

      it('hands the A-R003 to QN: its advertisement and every shape after discovery', () => {
        expect(qn.matches(AR003_ADVERT)).toBe(true);
        expect(qn.matches(AR003_ADVERT_NODE_BLE)).toBe(true);
        expect(qn.matches({ ...AR003_ADVERT, serviceUuids: [uuid16(0x181d)] })).toBe(true);
        // The proxies: characteristics only.
        expect(qn.matches({ ...AR003_ADVERT, characteristicUuids: AR003_CHARS })).toBe(true);
        // noble: advertised and discovered services together.
        expect(
          qn.matches({
            ...AR003_ADVERT,
            serviceUuids: ['181d', ...AR003_SERVICES],
            characteristicUuids: AR003_CHARS,
          }),
        ).toBe(true);
        // node-ble: discovered services only.
        expect(
          qn.matches({
            ...AR003_ADVERT_NODE_BLE,
            serviceUuids: AR003_SERVICES,
            characteristicUuids: AR003_CHARS,
          }),
        ).toBe(true);
      });

      it('hands the scale of #569 to QN, the same shape with other manufacturer data', () => {
        expect(qn.matches(ADVERT_569)).toBe(true);
        expect(qn.matches({ ...ADVERT_569, characteristicUuids: AR003_CHARS })).toBe(true);
        expect(qn.matches({ ...ADVERT_569, serviceUuids: [] })).toBe(true);
      });

      it.each([
        ['another address', { address: '02:00:00:00:00:02' }],
        ['no address', { address: undefined }],
        ['an address that is not a MAC (macOS)', { address: '<unknown>' }],
        ['services without 0x181D', { serviceUuids: ['181b'] }],
      ])('QN declines the advertisement heard with %s', (_label, over) => {
        expect(qn.matches({ ...AR003_ADVERT, ...over })).toBe(false);
      });

      it('QN declines the payload under another company id, or one byte longer or shorter', () => {
        expect(
          qn.matches({ ...AR003_ADVERT, manufacturerData: { id: 0x1a10, data: AR003_MSD } }),
        ).toBe(false);
        expect(qn.matches(withMsd(Buffer.concat([AR003_MSD, Buffer.from([0x00])])))).toBe(false);
        expect(qn.matches(withMsd(AR003_MSD.subarray(0, 16)))).toBe(false);
        expect(qn.matches({ ...AR003_ADVERT, manufacturerData: undefined })).toBe(false);
      });

      it('QN declines the address echoed in the forward order or at another offset', () => {
        const forward = Buffer.from(AR003_MSD);
        Buffer.from('020000000001', 'hex').copy(forward, 9);
        expect(qn.matches(withMsd(forward))).toBe(false);
        // The QN layout: the address little-endian at [5..10].
        const qnOffset = Buffer.from(AR003_MSD);
        qnOffset.fill(0, 9, 15);
        Buffer.from('010000000002', 'hex').copy(qnOffset, 5);
        expect(qn.matches(withMsd(qnOffset))).toBe(false);
      });

      // #501: a QN CS10G advertises 17 bytes under 0xFFFF too, its address at
      // [5..10] (tests/fixtures/qn/cs10g-501.ts).
      it.each([[[]], [['ffe0']], [['181d']]])(
        'both decline the 17-byte CS10G advertisement without a name, services %j',
        (serviceUuids) => {
          const cs10g = { ...ADVERT_501, localName: '', serviceUuids };
          expect(makeAdapter().matches(cs10g)).toBe(false);
          // With 0xFFE0 QN claims it on its vendor service, as before.
          expect(qn.matches(cs10g)).toBe(serviceUuids.includes('ffe0'));
        },
      );

      // With the QN pair present, a nameless device that misses one of the six is
      // left to whatever claims the rest: QN's advertisement rule does not step in
      // once the characteristics are known.
      it.each([0x2a9f, 0x2a9d, 0x2a9c, 0xffe1, 0xffe2, 0x2aff].map((c) => [c.toString(16), c]))(
        'neither claims the characteristics without 0x%s, even with the A-R003 advertisement',
        (_hex, code) => {
          const device = { ...AR003_ADVERT, characteristicUuids: ar003CharsWithout(code) };
          expect(makeAdapter().matches(device)).toBe(false);
          expect(qn.matches(device)).toBe(false);
        },
      );

      // The shapes of false-match-resolution.test.ts: a nameless BF788 (#229) and
      // the BF950 characteristics (#255), both without 0xFFE1 / 0xFFE2 / 0x2AFF
      // and without a QN pair, which is what keeps QN's claim off them.
      it('declines nameless Beurer BF788 and BF950 characteristics', () => {
        const bf788 = {
          localName: '',
          serviceUuids: [0x181b, 0x181d, 0x181c, 0xfff0].map(uuid16),
          characteristicUuids: [0x2a9d, 0x2a9c, 0x2a9f, 0x2a9b].map(uuid16),
        };
        const bf950 = {
          localName: '',
          serviceUuids: [0x181b, 0x181d].map(uuid16),
          characteristicUuids: [0x2a9d, 0x2a2f, 0xfaa1, 0xfaa2].map(uuid16),
        };
        for (const device of [bf788, bf950]) {
          expect(makeAdapter().matches(device)).toBe(false);
          expect(qn.matches(device)).toBe(false);
        }
      });

      it('declines an unrelated name with the A-R003 advertisement and characteristics', () => {
        const a = makeAdapter();
        expect(a.matches({ ...AR003_ADVERT, localName: 'Yunmai ISM' })).toBe(false);
        expect(
          a.matches({ ...AR003_ADVERT, localName: 'Yunmai ISM', characteristicUuids: AR003_CHARS }),
        ).toBe(false);
        expect(qn.matches({ ...AR003_ADVERT, localName: 'Yunmai ISM' })).toBe(false);
        expect(
          qn.matches({
            ...AR003_ADVERT,
            localName: 'Yunmai ISM',
            characteristicUuids: AR003_CHARS,
          }),
        ).toBe(false);
      });

      // The name rule is unchanged: the A-R003 characteristics carry the QN
      // pair 0xFFF1 / 0xFFF2, so a "renpho"-named unit of this shape is not
      // claimed on them (registry-collision.test.ts shows where it lands).
      it('declines a "renpho"-named device with the A-R003 characteristics', () => {
        expect(
          makeAdapter().matches({
            ...AR003_ADVERT,
            localName: 'Renpho-Scale',
            characteristicUuids: AR003_CHARS,
          }),
        ).toBe(false);
      });
    });
  });

  describe('onConnected()', () => {
    it('replays handshake → consent → profile, then enables measurement notifs LAST', async () => {
      const a = makeAdapter();
      const ctx = makeCtx();
      await a.onConnected(ctx);

      const write = ctx.write as ReturnType<typeof vi.fn>;
      const subscribe = ctx.subscribe as ReturnType<typeof vi.fn>;

      // Three vendor handshake writes to 0xFFE2 come first.
      expect(write.mock.calls[0]).toEqual([CHR_VENDOR_WRITE, [0x10, 0x01, 0x00, 0x11], true]);
      expect(write.mock.calls[1]).toEqual([CHR_VENDOR_WRITE, [0x03, 0x00, 0x01, 0x04], true]);
      expect(write.mock.calls[2]).toEqual([CHR_VENDOR_WRITE, [0x19, 0x00, 0x19], true]);

      // Consent: opcode 0x02, user 0xAA (170), code 9999 = 0x270F → LE 0F 27.
      expect(write.mock.calls[3]).toEqual([CHR_UCP, [0x02, 0xaa, 0x0f, 0x27], true]);

      // Profile writes follow (gender/height/dob/age/vendor).
      const writtenChars = write.mock.calls.map((c) => c[0]);
      expect(writtenChars).toContain(CHR_GENDER);
      expect(writtenChars).toContain(CHR_HEIGHT);
      expect(writtenChars).toContain(CHR_AGE);

      // Measurement notifications are enabled ONLY after all init writes.
      expect(subscribe).toHaveBeenCalledWith(CHR_WEIGHT);
      expect(subscribe).toHaveBeenCalledWith(CHR_BODYCOMP);
      expect(subscribe).not.toHaveBeenCalledBefore(write);
    });

    it('throws a clear error when consent/vendor chars are missing', async () => {
      const a = makeAdapter();
      await expect(
        a.onConnected(makeCtx({ availableChars: new Set([CHR_WEIGHT]) })),
      ).rejects.toThrow(/discovery race/);
    });

    it('skips profile writes for characteristics the firmware lacks', async () => {
      const a = makeAdapter();
      // Only the essential consent/vendor chars present — profile chars absent.
      const ctx = makeCtx({ availableChars: new Set([CHR_UCP, CHR_VENDOR_WRITE]) });
      await a.onConnected(ctx);
      const writtenChars = (ctx.write as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
      expect(writtenChars).not.toContain(CHR_GENDER);
      // Handshake + consent still happened.
      expect(writtenChars).toContain(CHR_VENDOR_WRITE);
      expect(writtenChars).toContain(CHR_UCP);
    });

    // #267 review (P1): the vendor 0xFFE2 service is not advertised (the matcher
    // rejects devices advertising 0xFFE0), so a firmware variant may not expose
    // it. Consent alone unlocks the stream, so a missing 0xFFE2 must not abort.
    it('consents without throwing when the vendor write char is absent', async () => {
      const a = makeAdapter();
      const ctx = makeCtx({ availableChars: new Set([CHR_UCP]) });
      await expect(a.onConnected(ctx)).resolves.toBeUndefined();
      const writtenChars = (ctx.write as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
      expect(writtenChars).toContain(CHR_UCP);
      expect(writtenChars).not.toContain(CHR_VENDOR_WRITE);
    });
  });

  describe('parseCharNotification()', () => {
    it('decodes a real SIG weight frame (flags byte, not a 0x2E marker)', () => {
      const a = makeAdapter();
      const reading = a.parseCharNotification(CHR_WEIGHT, WSS_FRAME);
      expect(reading).not.toBeNull();
      expect(reading!.weight).toBeCloseTo(94.9, 1);
    });

    // #507: walked as SIG, packet 2 gave 332.8 Ω, and this test confirmed it
    // because the expected value was our own reading of the capture.
    it('reads no impedance from the second body-composition packet, and ends the weigh-in', () => {
      atCaptureTime(() => {
        const a = makeAdapter();
        a.parseCharNotification(CHR_WEIGHT, WSS_FRAME);
        const reading = a.parseCharNotification(CHR_BODYCOMP, BCS_PACKET2);
        expect(reading).not.toBeNull();
        expect(reading!.weight).toBeCloseTo(94.9, 1);
        expect(reading!.impedance).toBe(0);
        expect(reading!.timestamp).toEqual(new Date(2026, 6, 4, 12, 26, 6));
        expect(a.isFinal(reading!)).toBe(true);
      });
    });

    it('ends the A-R003 weigh-in on its second body-composition packet, not the first', () => {
      atAr003Time(() => {
        const a = makeAdapter();
        for (let i = 0; i < 6; i++) {
          a.parseCharNotification(CHR_WEIGHT, hex(AR003_WEIGH_IN.progress));
        }
        a.parseCharNotification(CHR_WEIGHT, hex(AR003_WEIGH_IN.final));
        const first = a.parseCharNotification(CHR_BODYCOMP, hex(AR003_WEIGH_IN.bcsPacket1));
        expect(a.isFinal(first!)).toBe(false);
        const reading = a.parseCharNotification(CHR_BODYCOMP, hex(AR003_WEIGH_IN.bcsPacket2));
        expect(reading!.weight).toBeCloseTo(82.3, 2);
        expect(reading!.impedance).toBe(0);
        expect(a.isFinal(reading!)).toBe(true);
      });
    });

    // Packet 1 is SIG (flag bit 12) and its Time Stamp still dates a weight
    // that came without one.
    it('dates a weight without a time by the Time Stamp of the A-R003 packet 1', () => {
      atAr003Time(() => {
        const a = makeAdapter();
        a.parseCharNotification(CHR_WEIGHT, WSS_NO_TIME);
        const reading = a.parseCharNotification(CHR_BODYCOMP, hex(AR003_WEIGH_IN.bcsPacket1));
        expect(reading!.timestamp).toEqual(new Date(2026, 9, 28, 10, 53, 41));
        expect(reading!.impedance).toBe(0);
      });
    });

    // Recognition by body water: in both packets, 42 of the values 25.0-79.9 %
    // give flags whose fields fill 19 bytes and claim a Time Stamp, which the
    // Time Stamp test rejects ([4..5] is a resistance, a year before 1582);
    // every other value fails the length test.
    it.each([
      ['#267 frame 1477', BCS_PACKET2],
      ['the A-R003 packet 2', hex(AR003_WEIGH_IN.bcsPacket2)],
    ])('reads %s as the vendor packet for every body water in [0..1]', (_label, packet) => {
      const misread: number[] = [];
      for (let water = 250; water <= 799; water++) {
        const a = makeAdapter();
        a.parseCharNotification(CHR_WEIGHT, WSS_NO_TIME);
        const p = Buffer.from(packet);
        p.writeUInt16LE(water, 0);
        const reading = a.parseCharNotification(CHR_BODYCOMP, p)!;
        if (reading.impedance !== 0 || !a.isFinal(reading)) misread.push(water);
      }
      expect(misread).toEqual([]);
    });

    it.each([
      ['#267 frame 1477', BCS_PACKET2],
      [
        'frame 1477 with [0] odd (the SIG imperial bit)',
        Buffer.from([0x0d, ...BCS_PACKET2.subarray(1)]),
      ],
      ['the A-R003 packet 2', hex(AR003_WEIGH_IN.bcsPacket2)],
    ])('leaves the weight and its missing time as the 0x2A9D gave them: %s', (_label, packet) => {
      const a = makeAdapter();
      a.parseCharNotification(CHR_WEIGHT, WSS_NO_TIME);
      const reading = a.parseCharNotification(CHR_BODYCOMP, packet);
      expect(reading!.weight).toBeCloseTo(94.9, 2);
      expect(reading!.timestamp).toBeUndefined();
    });

    it('still walks a single SIG packet whose flags describe it', () => {
      atCaptureTime(() => {
        const a = makeAdapter();
        a.parseCharNotification(CHR_WEIGHT, WSS_NO_TIME);
        const reading = a.parseCharNotification(CHR_BODYCOMP, BCS_SINGLE_SIG);
        expect(reading!.impedance).toBeCloseTo(332.8, 1);
        expect(reading!.timestamp).toEqual(new Date(2026, 6, 4, 12, 26, 8));
      });
    });

    // D-11 / D027: the captured live weight frame has flags 0x4E, so it carries
    // a SIG Date Time (2026-07-04 12:26:06) that the adapter used to drop.
    it('carries the time stamp of the weight frame', () => {
      atCaptureTime(() => {
        const reading = makeAdapter().parseCharNotification(CHR_WEIGHT, WSS_FRAME);
        expect(reading!.timestamp).toEqual(new Date(2026, 6, 4, 12, 26, 6));
        expect(isHistoricalReading(reading!)).toBe(false);
      });
    });

    // D-11: the impedance is held across frames ("first impedance seen"), so a
    // weigh-in's impedance completed the NEXT weight's hold too: a stored record
    // replayed after the consent lent its impedance to the live weigh-in.
    it('does not carry one weigh-in impedance onto the next weight', () => {
      atCaptureTime(() => {
        const a = makeAdapter();
        a.parseCharNotification(CHR_WEIGHT, WSS_FRAME);
        expect(a.parseCharNotification(CHR_BODYCOMP, BCS_SINGLE_SIG)!.impedance).toBeCloseTo(
          332.8,
          1,
        );
        const next = a.parseCharNotification(CHR_WEIGHT, WSS_FRAME);
        expect(next!.impedance).toBe(0);
        expect(a.isFinal(next!)).toBe(false);
      });
    });

    // The same for the second packet. On the A-R003 frames only that packet
    // can make isFinal true; on the ES-WBE28 ones this passed with the 332.8 Ω
    // misread before #507 too.
    it('does not carry one weigh-in second body-composition packet onto the next weight', () => {
      atAr003Time(() => {
        const a = makeAdapter();
        a.parseCharNotification(CHR_WEIGHT, hex(AR003_WEIGH_IN.final));
        a.parseCharNotification(CHR_BODYCOMP, hex(AR003_WEIGH_IN.bcsPacket1));
        const done = a.parseCharNotification(CHR_BODYCOMP, hex(AR003_WEIGH_IN.bcsPacket2));
        expect(a.isFinal(done!)).toBe(true);
        const next = a.parseCharNotification(CHR_WEIGHT, hex(AR003_WEIGH_IN.final));
        expect(a.isFinal(next!)).toBe(false);
      });
    });

    // A stored record is buffered as history the moment it is emitted, so a
    // later 0x2A9C of it joins that reading instead of becoming a second export.
    it('emits a stored record once: its second packet adds nothing, a later impedance joins it', () => {
      // Real clock: the July capture stamp is a stored record by now.
      const a = makeAdapter();
      const stored = a.parseCharNotification(CHR_WEIGHT, WSS_FRAME);
      expect(isHistoricalReading(stored!)).toBe(true);
      expect(a.parseCharNotification(CHR_BODYCOMP, BCS_PACKET2)).toBeNull();
      expect(stored!.impedance).toBe(0);
      expect(a.parseCharNotification(CHR_BODYCOMP, BCS_SINGLE_SIG)).toBeNull();
      expect(stored!.impedance).toBeCloseTo(332.8, 1);
    });

    it('parses imperial (lb) weight frames to kg', () => {
      const a = makeAdapter();
      const buf = Buffer.alloc(3);
      buf[0] = 0x01; // flags: imperial, no optional fields
      buf.writeUInt16LE(2000, 1); // 2000 × 0.1 lb = 200 lb → ~90.72 kg
      const reading = a.parseCharNotification(CHR_WEIGHT, buf);
      expect(reading!.weight).toBeCloseTo(200 * 0.45359237, 1);
    });

    it('ignores User Control Point responses without emitting a reading', () => {
      const a = makeAdapter();
      expect(a.parseCharNotification(CHR_UCP, Buffer.from([0x20, 0x02, 0x01]))).toBeNull();
      expect(a.parseCharNotification(CHR_UCP, Buffer.from([0x20, 0x02, 0x05]))).toBeNull();
    });

    it('does not throw on a truncated body-comp frame that over-claims via flags', () => {
      const a = makeAdapter();
      a.parseCharNotification(CHR_WEIGHT, WSS_NO_TIME);
      // flags 0x0300 claim body-water + impedance, but only fat% fits.
      const truncated = Buffer.from([0x00, 0x03, 0x12, 0x01]);
      let reading: ReturnType<typeof a.parseCharNotification> = null;
      expect(() => {
        reading = a.parseCharNotification(CHR_BODYCOMP, truncated);
      }).not.toThrow();
      // Neither SIG nor the 19-byte vendor packet: nothing is read, nothing ends the weigh-in.
      expect(reading!.impedance).toBe(0);
      expect(a.isFinal(reading!)).toBe(false);
    });
  });

  describe('isComplete() / isFinal()', () => {
    it('is complete once weight is positive', () => {
      const a = makeAdapter();
      expect(a.isComplete({ weight: 80, impedance: 0 })).toBe(true);
      expect(a.isComplete({ weight: 0, impedance: 0 })).toBe(false);
    });
    it('is not final on a weight alone, and final with an impedance', () => {
      const a = makeAdapter();
      expect(a.isFinal({ weight: 80, impedance: 0 })).toBe(false);
      expect(a.isFinal({ weight: 80, impedance: 332.8 })).toBe(true);
    });
  });

  // #507: the hold arms on the first weight above 0. On a step-on long after
  // the connection the scale was still measuring (0x4E) when the 8 s ran out.
  describe('isCompositionPending()', () => {
    it('keeps the link through a step-on after the connection until the second packet', async () => {
      const trace = ar003.traces['ar003-507-step-on-after-connect'];
      const r = await replaySession(makeAdapter(), trace, ar003);
      // t0 = 1000 ms: the hold ran out at t0 + 8.0 s, the second 0x2A9C packet lands at t0 + 8.6 s.
      expect(r.settled).toEqual({ by: 'reading', atMs: 9600 });
    });

    it('is pending while the scale measures or reports final, and not once it is done', () => {
      atAr003Time(() => {
        const a = makeAdapter();
        const send = (uuid: string, h: string) => a.parseCharNotification(uuid, hex(h));
        send(CHR_WEIGHT, AR003_LIVE.settled);
        expect(a.isCompositionPending()).toBe(false);
        send(CHR_WEIGHT, AR003_LIVE.measuring);
        expect(a.isCompositionPending()).toBe(true);
        send(CHR_WEIGHT, AR003_WEIGH_IN.final);
        expect(a.isCompositionPending()).toBe(true);
        send(CHR_BODYCOMP, AR003_COMPOSITION.bcsPacket1);
        expect(a.isCompositionPending()).toBe(true);
        send(CHR_BODYCOMP, AR003_COMPOSITION.bcsPacket2);
        expect(a.isCompositionPending()).toBe(false);
        // The next weigh-in measures, then its weight moves again.
        send(CHR_WEIGHT, AR003_LIVE.measuring);
        expect(a.isCompositionPending()).toBe(true);
        send(CHR_WEIGHT, AR003_LIVE.settled);
        expect(a.isCompositionPending()).toBe(false);
      });
    });

    // A 0 kg frame with bit 6 still set must end the wait as well. No capture has
    // one: the frame is AR003_LIVE.empty with the flags byte set to 0x4e.
    it('is not pending after a 0 kg frame that still has the measuring flag', () => {
      atAr003Time(() => {
        const a = makeAdapter();
        a.parseCharNotification(CHR_WEIGHT, hex(AR003_LIVE.measuring));
        expect(a.isCompositionPending()).toBe(true);
        a.parseCharNotification(CHR_WEIGHT, hex('4e' + AR003_LIVE.empty.slice(2)));
        expect(a.isCompositionPending()).toBe(false);
      });
    });

    it('is not pending once the user steps off while the scale measures', () => {
      atAr003Time(() => {
        const a = makeAdapter();
        a.parseCharNotification(CHR_WEIGHT, hex(AR003_LIVE.measuring));
        expect(a.isCompositionPending()).toBe(true);
        a.parseCharNotification(CHR_WEIGHT, hex(AR003_LIVE.empty));
        expect(a.isCompositionPending()).toBe(false);
      });
    });
  });

  // #510: the ES-WBE28's clock keeps UTC, and read as local time in Madrid every
  // live weigh-in was a stored record almost an hour old.
  describe('scale clock', () => {
    const at = (r: ReturnType<RenphoScaleAdapter['parseCharNotification']>) =>
      r!.timestamp!.getTime();

    it.each(['Europe/Madrid', 'UTC'])(
      'replays the #510 weigh-in as live on a host in %s',
      async (timeZone) => {
        const trace = wbe28510.traces['wbe28-510-weigh-in'];
        const r = await replaySession(makeAdapter(), trace, { ...wbe28510, timeZone });
        expect(r.settled).toEqual({ by: 'reading', atMs: 3327 });
        expect(r.history).toEqual([]);
        expect(r.reading!.timestamp!.getTime()).toBe(FINAL_510);
      },
    );

    it.each([
      [900, 'UTC', MEASURING_510],
      [901, 'local time', MEASURING_510 - HOUR],
    ])('reads a 0x4E stamped %i s ahead of its receipt in Madrid as %s', (ahead, _as, ts) => {
      inZoneAt('Europe/Madrid', MEASURING_510 - ahead * 1000, () => {
        expect(at(makeAdapter().parseCharNotification(CHR_WEIGHT, WBE28_510.measuring))).toBe(ts);
      });
    });

    it('reads a clock on UTC west of UTC too', () => {
      inZoneAt('America/New_York', RECEIVED_510, () => {
        expect(at(makeAdapter().parseCharNotification(CHR_WEIGHT, WBE28_510.measuring))).toBe(
          MEASURING_510,
        );
      });
    });

    it('keeps a clock on local time local in Bratislava (A-R003 frames)', () => {
      inZoneAt('Europe/Bratislava', Date.UTC(2026, 9, 28, 9, 53, 45), () => {
        const a = makeAdapter();
        for (let i = 0; i < 6; i++) {
          a.parseCharNotification(CHR_WEIGHT, hex(AR003_WEIGH_IN.progress));
        }
        const reading = a.parseCharNotification(CHR_WEIGHT, hex(AR003_WEIGH_IN.final));
        expect(at(reading)).toBe(Date.UTC(2026, 9, 28, 9, 53, 41));
        expect(isHistoricalReading(reading!)).toBe(false);
      });
    });

    it('does not place the clock on a 0x2E on its own', () => {
      inZoneAt('Europe/Madrid', Date.UTC(2026, 9, 31, 13, 46, 58, 475), () => {
        const reading = makeAdapter().parseCharNotification(CHR_WEIGHT, WBE28_510.final);
        expect(at(reading)).toBe(FINAL_510 - HOUR);
        expect(isHistoricalReading(reading!)).toBe(true);
      });
    });

    it('does not place it on a 0x2E after another 0x2E', () => {
      inZoneAt('Europe/Madrid', Date.UTC(2026, 9, 31, 13, 46, 58, 475), () => {
        const a = makeAdapter();
        a.parseCharNotification(CHR_WEIGHT, WBE28_510.final);
        expect(at(a.parseCharNotification(CHR_WEIGHT, WBE28_510.final))).toBe(FINAL_510 - HOUR);
      });
    });

    // The 0x4E stamp is 16 min ahead here, too far to place the clock.
    it('places it on the 0x2E after a 0x4E that placed nothing', () => {
      inZoneAt('Europe/Madrid', Date.UTC(2026, 9, 31, 13, 35), () => {
        const a = makeAdapter();
        expect(at(a.parseCharNotification(CHR_WEIGHT, WBE28_510.measuring))).toBe(
          MEASURING_510 - HOUR,
        );
        const reading = a.parseCharNotification(CHR_WEIGHT, WBE28_510.final);
        expect(at(reading)).toBe(FINAL_510);
        expect(isHistoricalReading(reading!)).toBe(false);
      });
    });

    // The A-R003 frames, stamped 2026-10-28 10:53:30, read as a clock on UTC.
    const AR003_STAMP_UTC = Date.UTC(2026, 9, 28, 10, 53, 30);

    it('does not place it on a 0x0E with a weight, and does on the 0x4E after it', () => {
      inZoneAt('Europe/Madrid', AR003_STAMP_UTC + 5000, () => {
        const a = makeAdapter();
        expect(at(a.parseCharNotification(CHR_WEIGHT, hex(AR003_LIVE.settled)))).toBe(
          AR003_STAMP_UTC - HOUR,
        );
        expect(at(a.parseCharNotification(CHR_WEIGHT, hex(AR003_LIVE.measuring)))).toBe(
          AR003_STAMP_UTC,
        );
      });
    });

    it('places it on a 0 kg frame', () => {
      inZoneAt('Europe/Madrid', AR003_STAMP_UTC + 5000, () => {
        const a = makeAdapter();
        expect(a.parseCharNotification(CHR_WEIGHT, hex(AR003_LIVE.empty))).toBeNull();
        expect(at(a.parseCharNotification(CHR_WEIGHT, hex(AR003_LIVE.settled)))).toBe(
          AR003_STAMP_UTC,
        );
      });
    });

    it('does not move a clock placed on local time', () => {
      inZoneAt('Europe/Bratislava', AR003_STAMP_UTC - HOUR + 5000, () => {
        const a = makeAdapter();
        const progress = hex(AR003_WEIGH_IN.progress);
        expect(at(a.parseCharNotification(CHR_WEIGHT, progress))).toBe(AR003_STAMP_UTC - HOUR);
        // An hour later the stamp would fit a clock on UTC.
        vi.setSystemTime(AR003_STAMP_UTC + 5000);
        expect(at(a.parseCharNotification(CHR_WEIGHT, progress))).toBe(AR003_STAMP_UTC - HOUR);
      });
    });

    // The runtime has routed it by then; dated anew, a stored record could turn live (D027).
    it('keeps the time a stored record was read with before the clock was placed', () => {
      inZoneAt('Europe/Madrid', RECEIVED_510, () => {
        const a = makeAdapter();
        const stored = a.parseCharNotification(CHR_WEIGHT, WSS_FRAME);
        expect(isHistoricalReading(stored!)).toBe(true);
        expect(at(a.parseCharNotification(CHR_WEIGHT, WBE28_510.measuring))).toBe(MEASURING_510);
        expect(stored!.timestamp).toEqual(new Date(2026, 6, 4, 12, 26, 6));
      });
    });

    it('starts every session with the clock not placed', () => {
      inZoneAt('Europe/Madrid', Date.UTC(2026, 9, 31, 13, 46, 58, 475), () => {
        const a = makeAdapter();
        expect(at(a.parseCharNotification(CHR_WEIGHT, WBE28_510.measuring))).toBe(MEASURING_510);
        a.onSessionStart();
        expect(at(a.parseCharNotification(CHR_WEIGHT, WBE28_510.final))).toBe(FINAL_510 - HOUR);
      });
    });

    it('reads the 0x2A9C Time Stamp on the clock placed', () => {
      inZoneAt('Europe/Madrid', Date.UTC(2026, 9, 31, 13, 46, 58, 520), () => {
        const a = makeAdapter();
        a.parseCharNotification(CHR_WEIGHT, WBE28_510.measuring);
        a.parseCharNotification(CHR_WEIGHT, WSS_NO_TIME);
        expect(at(a.parseCharNotification(CHR_BODYCOMP, WBE28_510.bcsPacket1))).toBe(FINAL_510);
      });
    });

    it('logs the clock placed, and once a frame that placed nothing, without the weight', () => {
      const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
      const lines = (): string[] =>
        debug.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('scale clock'));
      try {
        inZoneAt('UTC', RECEIVED_510, () => {
          const a = makeAdapter();
          a.parseCharNotification(CHR_WEIGHT, WBE28_510.measuring);
          a.parseCharNotification(CHR_WEIGHT, WBE28_510.measuring);
        });
        expect(lines()).toEqual([
          'Renpho ES-WBE28: scale clock not placed by this frame ' +
            '(stamp +268 s from now read as UTC, +268 s as local time)',
        ]);
        debug.mockClear();
        inZoneAt('Europe/Madrid', RECEIVED_510, () => {
          makeAdapter().parseCharNotification(CHR_WEIGHT, WBE28_510.measuring);
        });
        expect(lines()).toEqual([
          'Renpho ES-WBE28: the scale clock keeps UTC ' +
            '(stamp +268 s from now read as UTC, -3332 s as local time)',
        ]);
        debug.mockClear();
        inZoneAt('Europe/Madrid', MEASURING_510 - HOUR, () => {
          makeAdapter().parseCharNotification(CHR_WEIGHT, WBE28_510.measuring);
        });
        expect(lines()).toEqual([
          'Renpho ES-WBE28: the scale clock keeps local time ' +
            '(stamp +3600 s from now read as UTC, +0 s as local time)',
        ]);
      } finally {
        debug.mockRestore();
      }
    });
  });

  // #569: a weigh-in finished before the connection comes as a lone final 0x2E,
  // no live frame places the clock, and on a clock on UTC the reading was an
  // hour old in Berlin. The Current Time read places it before that frame.
  describe('scale clock from Current Time (#569)', () => {
    const CHR_CURRENT_TIME = uuid16(0x2a2b);
    const WITH_CTS = new Set([...ALL_CHARS, CHR_CURRENT_TIME]);
    const FINAL_569 = hex('2e9e06ea070c0c122616aaf500ba00');
    /** The final frame's stamp, 2026-12-12 18:38:22, read as UTC. */
    const STAMP_569 = Date.UTC(2026, 11, 12, 18, 38, 22);
    const CONNECTED_569 = Date.UTC(2026, 11, 12, 18, 38, 24, 362);
    /** Current Time 2026-12-12 18:38:24, Saturday. */
    const CTS_UTC = hex('ea070c0c122618060000');
    /** The same wall time an hour later: the clock keeps Berlin time. */
    const CTS_BERLIN = hex('ea070c0c132618060000');

    function inBerlin<T>(fn: () => Promise<T>): Promise<T> {
      const saved = process.env.TZ;
      process.env.TZ = 'Europe/Berlin';
      vi.useFakeTimers({ now: CONNECTED_569 });
      return fn().finally(() => {
        vi.useRealTimers();
        if (saved === undefined) delete process.env.TZ;
        else process.env.TZ = saved;
      });
    }

    const ctsCtx = (read: ConnectionContext['read']): ConnectionContext =>
      makeCtx({ availableChars: WITH_CTS, read: vi.fn(read) });

    it('dates the lone final frame on a clock on UTC as live', () =>
      inBerlin(async () => {
        const a = makeAdapter();
        await a.onConnected(ctsCtx(async () => CTS_UTC));
        const reading = a.parseCharNotification(CHR_WEIGHT, FINAL_569);
        expect(reading!.timestamp!.getTime()).toBe(STAMP_569);
        expect(isHistoricalReading(reading!)).toBe(false);
      }));

    it('keeps local time when the Current Time reads as local time', () =>
      inBerlin(async () => {
        const a = makeAdapter();
        await a.onConnected(ctsCtx(async () => CTS_BERLIN));
        const reading = a.parseCharNotification(CHR_WEIGHT, FINAL_569);
        expect(reading!.timestamp!.getTime()).toBe(STAMP_569 - HOUR);
      }));

    it.each([
      ['a failed read', async (): Promise<Buffer> => Promise.reject(new Error('GATT error'))],
      ['a short answer', async (): Promise<Buffer> => hex('ea070c')],
      ['an empty answer', async (): Promise<Buffer> => Buffer.alloc(0)],
    ])('leaves the clock unplaced after %s and still enables the measurements', (_c, read) =>
      inBerlin(async () => {
        const a = makeAdapter();
        const ctx = ctsCtx(read);
        await a.onConnected(ctx);
        expect(ctx.subscribe).toHaveBeenCalledWith(CHR_WEIGHT);
        expect(ctx.subscribe).toHaveBeenCalledWith(CHR_BODYCOMP);
        const reading = a.parseCharNotification(CHR_WEIGHT, FINAL_569);
        expect(reading!.timestamp!.getTime()).toBe(STAMP_569 - HOUR);
      }),
    );

    it('places nothing on a host in UTC, where both readings fit', async () => {
      vi.useFakeTimers({ now: CONNECTED_569 });
      const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
      try {
        await makeAdapter().onConnected(ctsCtx(async () => CTS_UTC));
        // Both zones date a frame alike here, so only the log tells the clock apart.
        expect(
          debug.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('Current Time')),
        ).toEqual([
          'Renpho ES-WBE28: Current Time ea070c0c122618060000 did not place the scale clock ' +
            '(0 s from now read as UTC, 0 s as local time)',
        ]);
      } finally {
        debug.mockRestore();
        vi.useRealTimers();
      }
    });

    it('does not read when a new session started during the init writes', () =>
      inBerlin(async () => {
        const a = makeAdapter();
        const ctx = ctsCtx(async () => CTS_UTC);
        let first = true;
        vi.mocked(ctx.write).mockImplementation(async () => {
          if (first) {
            first = false;
            a.onSessionStart();
          }
        });
        await a.onConnected(ctx);
        expect(ctx.read).not.toHaveBeenCalled();
        expect(ctx.subscribe).not.toHaveBeenCalled();
        const reading = a.parseCharNotification(CHR_WEIGHT, FINAL_569);
        expect(reading!.timestamp!.getTime()).toBe(STAMP_569 - HOUR);
      }));

    it('stops waiting for a read that never answers', () =>
      inBerlin(async () => {
        const a = makeAdapter();
        let answer: (b: Buffer) => void = () => {};
        const ctx = ctsCtx(() => new Promise<Buffer>((resolve) => (answer = resolve)));
        const done = a.onConnected(ctx);
        await vi.advanceTimersByTimeAsync(2999);
        expect(ctx.subscribe).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await done;
        expect(ctx.subscribe).toHaveBeenCalledWith(CHR_WEIGHT);
        answer(CTS_UTC); // too late: the clock stays to the live frames
        await Promise.resolve();
        const reading = a.parseCharNotification(CHR_WEIGHT, FINAL_569);
        expect(reading!.timestamp!.getTime()).toBe(STAMP_569 - HOUR);
      }));

    it('does not read without the characteristic', async () => {
      const a = makeAdapter();
      const ctx = makeCtx();
      await a.onConnected(ctx);
      expect(ctx.read).not.toHaveBeenCalled();
    });

    it('drops the answer and the rest of the init when a new session started meanwhile', () =>
      inBerlin(async () => {
        const a = makeAdapter();
        let answer: (b: Buffer) => void = () => {};
        const ctx = ctsCtx(() => new Promise<Buffer>((resolve) => (answer = resolve)));
        const done = a.onConnected(ctx);
        await vi.waitUntil(() => vi.mocked(ctx.read).mock.calls.length > 0);
        a.onSessionStart();
        answer(CTS_UTC);
        await done;
        expect(ctx.subscribe).not.toHaveBeenCalled();
        const reading = a.parseCharNotification(CHR_WEIGHT, FINAL_569);
        expect(reading!.timestamp!.getTime()).toBe(STAMP_569 - HOUR);
      }));

    it('logs the clock it placed with the answer', () =>
      inBerlin(async () => {
        const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
        try {
          await makeAdapter().onConnected(ctsCtx(async () => CTS_UTC));
          expect(
            debug.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('Current Time')),
          ).toEqual([
            'Renpho ES-WBE28: the scale clock keeps UTC (Current Time ea070c0c122618060000, ' +
              '0 s from now read as UTC, -3600 s as local time)',
          ]);
        } finally {
          debug.mockRestore();
        }
      }));
  });

  describe('scale clock off both UTC and local time (#569)', () => {
    const CHR_CURRENT_TIME = uuid16(0x2a2b);
    const WITH_CTS = new Set([...ALL_CHARS, CHR_CURRENT_TIME]);
    /** The #569 log of 2026-12-15: Current Time 2026-12-15 16:58:00, read at 16:28:13.872Z. */
    const CTS_SKEWED = hex('ea070c0f103a00020000');
    const READ_AT = Date.UTC(2026, 11, 15, 16, 28, 13, 872);
    /** The final frame that followed it, stamped 16:58:02 on the same clock. */
    const FINAL_SKEWED = hex('2e7f06ea070c0f103a02aaf000ba00');
    /** How far the clock's fields, read as UTC, ran ahead of the host. */
    const SKEW = Date.UTC(2026, 11, 15, 16, 58, 0) - READ_AT;

    /** FINAL_SKEWED with another stamp: [hour, minute, second] on 2026-12-15. */
    const finalAt = (h: number, m: number, s: number): Buffer => {
      const f = Buffer.from(FINAL_SKEWED);
      f[7] = h;
      f[8] = m;
      f[9] = s;
      return f;
    };

    async function connected(cts = CTS_SKEWED): Promise<RenphoScaleAdapter> {
      const a = makeAdapter();
      await a.onConnected(makeCtx({ availableChars: WITH_CTS, read: vi.fn(async () => cts) }));
      return a;
    }

    function inBerlin<T>(fn: () => Promise<T>): Promise<T> {
      const saved = process.env.TZ;
      process.env.TZ = 'Europe/Berlin';
      vi.useFakeTimers({ now: READ_AT });
      return fn().finally(() => {
        vi.useRealTimers();
        if (saved === undefined) delete process.env.TZ;
        else process.env.TZ = saved;
      });
    }

    it('dates the final frame by the clock offset as live', () =>
      inBerlin(async () => {
        const a = await connected();
        vi.setSystemTime(Date.UTC(2026, 11, 15, 16, 28, 16, 840));
        const reading = a.parseCharNotification(CHR_WEIGHT, FINAL_SKEWED);
        expect(reading!.timestamp!.getTime()).toBe(Date.UTC(2026, 11, 15, 16, 28, 15, 872));
        expect(isHistoricalReading(reading!)).toBe(false);
      }));

    it('logs the offset it dates the session by', () =>
      inBerlin(async () => {
        const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
        try {
          await connected();
          expect(
            debug.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('Current Time')),
          ).toEqual([
            'Renpho ES-WBE28: Current Time ea070c0f103a00020000 fits neither UTC nor local time ' +
              "(+1786 s from now read as UTC, -1814 s as local time); dating this session's " +
              "stamps by the scale clock's offset",
          ]);
        } finally {
          debug.mockRestore();
        }
      }));

    it('keeps an older stamp a stored record, moved by the offset', () =>
      inBerlin(async () => {
        const a = await connected();
        const reading = a.parseCharNotification(CHR_WEIGHT, finalAt(16, 0, 0));
        expect(reading!.timestamp!.getTime()).toBe(Date.UTC(2026, 11, 15, 16, 0, 0) - SKEW);
        expect(isHistoricalReading(reading!)).toBe(true);
      }));

    it('reads a stamp the offset moves into the future as local time', () =>
      inBerlin(async () => {
        // 17:00:00 is two minutes ahead of the clock's 16:58, so the offset does not hold for it.
        const a = await connected();
        const reading = a.parseCharNotification(CHR_WEIGHT, finalAt(17, 0, 0));
        expect(reading!.timestamp!.getTime()).toBe(Date.UTC(2026, 11, 15, 16, 0, 0));
        expect(isHistoricalReading(reading!)).toBe(true);
      }));

    it('does not let a live frame place a clock over the offset', () =>
      inBerlin(async () => {
        const a = await connected();
        // A 0x4E stamped on Berlin time a few seconds ahead would place local time.
        const live = finalAt(17, 28, 20);
        live[0] = 0x4e;
        a.parseCharNotification(CHR_WEIGHT, live);
        const reading = a.parseCharNotification(CHR_WEIGHT, FINAL_SKEWED);
        expect(reading!.timestamp!.getTime()).toBe(Date.UTC(2026, 11, 15, 16, 58, 2) - SKEW);
      }));

    it('dates by an offset behind the host as well', () =>
      inBerlin(async () => {
        // Current Time 15:58:00: 30 min behind UTC, 90 min behind Berlin.
        const a = await connected(hex('ea070c0f0f3a00020000'));
        const reading = a.parseCharNotification(CHR_WEIGHT, finalAt(15, 58, 2));
        expect(reading!.timestamp!.getTime()).toBe(Date.UTC(2026, 11, 15, 16, 28, 15, 872));
        expect(isHistoricalReading(reading!)).toBe(false);
      }));

    it('dates by the offset of a clock that was never set', () =>
      inBerlin(async () => {
        // Current Time 2000-01-01 00:00:00 and a stamp two seconds later on that clock.
        const a = await connected(hex('d0070101000000060000'));
        const unset = Buffer.from(FINAL_SKEWED);
        unset.set([0xd0, 0x07, 1, 1, 0, 0, 2], 3);
        const reading = a.parseCharNotification(CHR_WEIGHT, unset);
        expect(reading!.timestamp!.getTime()).toBe(Date.UTC(2026, 11, 15, 16, 28, 15, 872));
      }));

    it('dates the weigh-in by the first 0x2A9C packet when the weight frame has no time', () =>
      inBerlin(async () => {
        const a = await connected();
        // The captured final frame without its Date Time (flags bit 1 cleared), derived.
        a.parseCharNotification(CHR_WEIGHT, hex('2c7f06aaf000ba00'));
        const reading = a.parseCharNotification(
          CHR_BODYCOMP,
          hex('7e53c600ea070c0f103a02aa12070602f2043605'),
        );
        expect(reading!.timestamp!.getTime()).toBe(Date.UTC(2026, 11, 15, 16, 28, 15, 872));
        expect(isHistoricalReading(reading!)).toBe(false);
      }));

    it('drops the offset with the session', () =>
      inBerlin(async () => {
        const a = await connected();
        a.onSessionStart();
        const reading = a.parseCharNotification(CHR_WEIGHT, FINAL_SKEWED);
        expect(reading!.timestamp!.getTime()).toBe(Date.UTC(2026, 11, 15, 15, 58, 2));
      }));
  });

  describe('computeMetrics()', () => {
    it('uses impedance (BIA) for body fat when present', () => {
      const a = makeAdapter();
      const profile = defaultProfile();
      const withImp = a.computeMetrics({ weight: 80, impedance: 500 }, profile);
      const noImp = a.computeMetrics({ weight: 80, impedance: 0 }, profile);
      assertPayloadRanges(withImp);
      assertPayloadRanges(noImp);
      expect(withImp.impedance).toBe(500);
      // BIA-derived fat should differ from the BMI-only estimate.
      expect(withImp.bodyFatPercent).not.toBe(noImp.bodyFatPercent);
    });
  });
});
