import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  evaluateAdvertisement,
  GraceTimers,
  DedupWindow,
  ConnectHold,
  ManufacturerDataCache,
  readsFromAdvertisement,
  identifiedAsAdvertisementRead,
} from '../../src/ble/advertisement.js';
import { MiScale2Adapter } from '../../src/scales/mi-scale-2.js';
import { QnScaleAdapter } from '../../src/scales/qn-scale/index.js';
import { applyForcedAdapter } from '../../src/scales/force.js';
import { adapters as registry } from '../../src/scales/index.js';
import { resolveAdapter } from '../../src/scales/resolve.js';
import { MI2_537_REMOVED } from '../helpers/mi-scale-2-537.js';
import type { RawReading } from '../../src/ble/shared.js';
import type {
  ScaleAdapter,
  ScaleReading,
  BleDeviceInfo,
} from '../../src/interfaces/scale-adapter.js';

// ─── Minimal adapter builders ─────────────────────────────────────────────────

const baseAdapter = (over: Partial<ScaleAdapter>): ScaleAdapter =>
  ({
    name: 'Test',
    charNotifyUuid: '',
    charWriteUuid: '',
    unlockCommand: [],
    unlockIntervalMs: 0,
    matches: () => true,
    parseNotification: () => null,
    isComplete: (r: ScaleReading) => r.weight > 0 && r.impedance > 0,
    computeMetrics: () => ({}) as never,
    ...over,
  }) as ScaleAdapter;

const MFG = (weight: number, impedance: number): BleDeviceInfo => ({
  localName: 'x',
  serviceUuids: [],
  manufacturerData: { id: 0xffff, data: encode(weight, impedance) },
});

const SVC = (weight: number, impedance: number): BleDeviceInfo => ({
  localName: 'x',
  serviceUuids: [],
  serviceData: [{ uuid: '181b', data: encode(weight, impedance) }],
});

function encode(weight: number, impedance: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt16LE(Math.round(weight * 100), 0);
  b.writeUInt16LE(impedance, 2);
  return b;
}

const parseMfg = (data: Buffer): ScaleReading => ({
  weight: data.readUInt16LE(0) / 100,
  impedance: data.readUInt16LE(2),
});

describe('evaluateAdvertisement', () => {
  it('treats an advertisement the parser throws on as unparseable', () => {
    const adapter = baseAdapter({
      parseBroadcast: () => {
        throw new RangeError('out of range');
      },
    });
    expect(() => evaluateAdvertisement(adapter, MFG(75, 0))).not.toThrow();
    expect(evaluateAdvertisement(adapter, MFG(75, 0)).kind).not.toBe('complete');
  });

  it('returns complete for a non-passive adapter on any non-null reading', () => {
    const adapter = baseAdapter({ parseBroadcast: parseMfg });
    const d = evaluateAdvertisement(adapter, MFG(75, 0));
    expect(d).toEqual({ kind: 'complete', reading: { weight: 75, impedance: 0 } });
  });

  it('returns complete for a passive adapter only when isComplete is true', () => {
    const adapter = baseAdapter({
      preferPassive: true,
      parseServiceData: () => parseMfg(encode(70, 500)),
    });
    const d = evaluateAdvertisement(adapter, SVC(70, 500));
    expect(d.kind).toBe('complete');
  });

  it('returns partial for a passive adapter when the frame is weight-only', () => {
    const adapter = baseAdapter({
      preferPassive: true,
      parseServiceData: () => parseMfg(encode(70, 0)),
    });
    const d = evaluateAdvertisement(adapter, SVC(70, 0));
    expect(d).toEqual({ kind: 'partial', reading: { weight: 70, impedance: 0 } });
  });

  it('prefers parseBroadcast over parseServiceData', () => {
    const adapter = baseAdapter({
      parseBroadcast: () => parseMfg(encode(80, 0)),
      parseServiceData: () => parseMfg(encode(99, 0)),
    });
    const info: BleDeviceInfo = {
      ...MFG(80, 0),
      serviceData: [{ uuid: '181b', data: encode(99, 0) }],
    };
    const d = evaluateAdvertisement(adapter, info);
    expect(d.kind === 'complete' && d.reading.weight).toBe(80);
  });

  it('iterates serviceData entries and breaks on the first non-null', () => {
    const seen: string[] = [];
    const adapter = baseAdapter({
      parseServiceData: (uuid: string, data: Buffer) => {
        seen.push(uuid);
        return uuid === 'match' ? parseMfg(data) : null;
      },
    });
    const info: BleDeviceInfo = {
      localName: 'x',
      serviceUuids: [],
      serviceData: [
        { uuid: 'miss', data: encode(0, 0) },
        { uuid: 'match', data: encode(60, 0) },
        { uuid: 'after', data: encode(0, 0) },
      ],
    };
    const d = evaluateAdvertisement(adapter, info);
    expect(d.kind).toBe('complete');
    expect(seen).toEqual(['miss', 'match']); // stopped after the match
  });

  it('returns wait when no reading but a parseable broadcast source is present', () => {
    const adapter = baseAdapter({
      charNotifyUuid: 'fff4',
      parseBroadcast: () => null,
    });
    const d = evaluateAdvertisement(adapter, MFG(0, 0));
    expect(d).toEqual({ kind: 'wait' });
  });

  it('returns gatt when no reading, no broadcast source, but a notify char exists', () => {
    const adapter = baseAdapter({ charNotifyUuid: 'fff4' });
    const info: BleDeviceInfo = { localName: 'x', serviceUuids: [] };
    expect(evaluateAdvertisement(adapter, info)).toEqual({ kind: 'gatt' });
  });

  it('returns none when no reading, no broadcast source, and no notify char', () => {
    const adapter = baseAdapter({ charNotifyUuid: '' });
    const info: BleDeviceInfo = { localName: 'x', serviceUuids: [] };
    expect(evaluateAdvertisement(adapter, info)).toEqual({ kind: 'none' });
  });

  it('with waitForBroadcast=false, a parseable broadcast source falls through to gatt', () => {
    const adapter = baseAdapter({
      charNotifyUuid: 'fff4',
      parseBroadcast: () => null,
    });
    const d = evaluateAdvertisement(adapter, MFG(0, 0), { waitForBroadcast: false });
    expect(d).toEqual({ kind: 'gatt' });
  });

  it('with waitForBroadcast=false and no notify char, returns none', () => {
    const adapter = baseAdapter({ charNotifyUuid: '', parseBroadcast: () => null });
    const d = evaluateAdvertisement(adapter, MFG(0, 0), { waitForBroadcast: false });
    expect(d).toEqual({ kind: 'none' });
  });

  describe('isBroadcastFrame (#569)', () => {
    it('connects when the adapter says the manufacturer data is not a broadcast frame', () => {
      const adapter = baseAdapter({
        charNotifyUuid: 'fff4',
        parseBroadcast: () => null,
        isBroadcastFrame: () => false,
      });
      expect(evaluateAdvertisement(adapter, MFG(0, 0))).toEqual({ kind: 'gatt' });
    });

    it('waits when the adapter says it is a broadcast frame that holds no reading yet', () => {
      const adapter = baseAdapter({
        charNotifyUuid: 'fff4',
        parseBroadcast: () => null,
        isBroadcastFrame: () => true,
      });
      expect(evaluateAdvertisement(adapter, MFG(0, 0))).toEqual({ kind: 'wait' });
    });

    it('waits for any manufacturer data when the adapter has no such hook', () => {
      const adapter = baseAdapter({ charNotifyUuid: 'fff4', parseBroadcast: () => null });
      expect(adapter.isBroadcastFrame).toBeUndefined();
      expect(evaluateAdvertisement(adapter, MFG(0, 0))).toEqual({ kind: 'wait' });
    });

    it('hands the hook the manufacturer data without the company id', () => {
      const isBroadcastFrame = vi.fn(() => false);
      const adapter = baseAdapter({
        charNotifyUuid: 'fff4',
        parseBroadcast: () => null,
        isBroadcastFrame,
      });
      evaluateAdvertisement(adapter, MFG(0, 0));
      expect(isBroadcastFrame).toHaveBeenCalledWith(encode(0, 0));
    });

    it('still counts service data as a broadcast source when the hook declines the manufacturer data', () => {
      const adapter = baseAdapter({
        charNotifyUuid: 'fff4',
        parseBroadcast: () => null,
        parseServiceData: () => null,
        isBroadcastFrame: () => false,
      });
      const info: BleDeviceInfo = {
        ...MFG(0, 0),
        serviceData: [{ uuid: '181b', data: encode(0, 0) }],
      };
      expect(evaluateAdvertisement(adapter, info)).toEqual({ kind: 'wait' });
    });
  });
});

const sharedAdapter = baseAdapter({});
const raw = (weight: number): RawReading =>
  ({ reading: { weight, impedance: 0 }, adapter: sharedAdapter }) as RawReading;

describe('readsFromAdvertisement (#422)', () => {
  it('is true for the real Mi Scale 2, which also carries GATT wiring', () => {
    const mi = new MiScale2Adapter();
    expect(mi.charNotifyUuid).toBeTruthy();
    expect(readsFromAdvertisement(mi)).toBe(true);
  });

  it('is true for a forced Mi Scale 2 (ble.force_scale_adapter)', () => {
    const [forced] = applyForcedAdapter([new MiScale2Adapter()], 'Xiaomi Mi Scale 2');
    expect(readsFromAdvertisement(forced)).toBe(true);
  });

  it('is false for the dual-mode QN adapter, which parses broadcasts but prefers GATT', () => {
    const qn = new QnScaleAdapter();
    expect(typeof qn.parseBroadcast).toBe('function');
    expect(readsFromAdvertisement(qn)).toBe(false);
  });

  it('is false for preferPassive without any advertisement parser', () => {
    const odd = baseAdapter({ preferPassive: true } as Partial<ScaleAdapter>);
    expect(readsFromAdvertisement(odd)).toBe(false);
  });
});

describe('identifiedAsAdvertisementRead (#537)', () => {
  const BCS = '0000181b00001000800000805f9b34fb';
  const removed = Buffer.from(MI2_537_REMOVED, 'hex');
  const mi = registry.find((a) => a.name === 'Xiaomi Mi Scale 2')!;

  it('is true for a nameless frame that carries the 0x181B service data', () => {
    const info: BleDeviceInfo = {
      localName: '',
      serviceUuids: [BCS],
      serviceData: [{ uuid: BCS, data: removed }],
    };
    expect(resolveAdapter(info, registry)).toBe(mi);
    expect(identifiedAsAdvertisementRead(mi, info, registry)).toBe(true);
  });

  it('is true for the named scan response, which has no service data', () => {
    const info: BleDeviceInfo = { localName: 'MIBFS', serviceUuids: [BCS] };
    expect(identifiedAsAdvertisementRead(mi, info, registry)).toBe(true);
  });

  it('is false when the pick rests on the advertised 0x181B service alone', () => {
    // A nameless Beurer BF950 or Huawei CH100 looks like this until its
    // characteristics are known, so it still has to be connected (D021, D031).
    const info: BleDeviceInfo = { localName: '', serviceUuids: [BCS] };
    expect(resolveAdapter(info, registry)).toBe(mi);
    expect(identifiedAsAdvertisementRead(mi, info, registry)).toBe(false);
  });

  it('is false for an adapter that is not read from advertisements', () => {
    const qn = registry.find((a) => a.name === 'QN Scale')!;
    const info: BleDeviceInfo = { localName: 'QN-Scale', serviceUuids: [] };
    expect(resolveAdapter(info, registry)).toBe(qn);
    expect(identifiedAsAdvertisementRead(qn, info, registry)).toBe(false);
  });

  it('is true for a forced Mi Scale 2 shown a bare advertisement', () => {
    const forced = applyForcedAdapter(registry, 'Xiaomi Mi Scale 2');
    const info: BleDeviceInfo = { localName: '', serviceUuids: [BCS] };
    expect(identifiedAsAdvertisementRead(forced[0], info, forced)).toBe(true);
  });
});

describe('GraceTimers', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('fires onElapsed with the held reading after graceMs', () => {
    const onElapsed = vi.fn();
    const g = new GraceTimers(1000, onElapsed);
    g.hold('AA', raw(70));
    expect(onElapsed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(999);
    expect(onElapsed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onElapsed).toHaveBeenCalledTimes(1);
    expect(onElapsed).toHaveBeenCalledWith('AA', raw(70));
  });

  it('arms once per address: a second hold refreshes the reading without resetting the clock', () => {
    const onElapsed = vi.fn();
    const g = new GraceTimers(1000, onElapsed);
    g.hold('AA', raw(70));
    vi.advanceTimersByTime(800);
    g.hold('AA', raw(71)); // refresh, clock not reset
    vi.advanceTimersByTime(200); // 1000 total since first hold
    expect(onElapsed).toHaveBeenCalledTimes(1);
    expect(onElapsed).toHaveBeenCalledWith('AA', raw(71));
  });

  it('isHolding is true only while a reading waits out its grace (#357)', () => {
    const g = new GraceTimers(1000, vi.fn());
    expect(g.isHolding()).toBe(false);
    g.hold('AA', raw(70));
    expect(g.isHolding()).toBe(true);
    g.cancel('AA');
    expect(g.isHolding()).toBe(false);
    g.hold('BB', raw(80));
    vi.advanceTimersByTime(1000);
    expect(g.isHolding()).toBe(false);
  });

  it('cancel stops a pending timer and drops the stored reading', () => {
    const onElapsed = vi.fn();
    const g = new GraceTimers(1000, onElapsed);
    g.hold('AA', raw(70));
    g.cancel('AA');
    vi.advanceTimersByTime(2000);
    expect(onElapsed).not.toHaveBeenCalled();
  });

  it('tracks independent timers per address', () => {
    const onElapsed = vi.fn();
    const g = new GraceTimers(1000, onElapsed);
    g.hold('AA', raw(70));
    g.hold('BB', raw(80));
    g.cancel('AA');
    vi.advanceTimersByTime(1000);
    expect(onElapsed).toHaveBeenCalledTimes(1);
    expect(onElapsed).toHaveBeenCalledWith('BB', raw(80));
  });

  it('clear cancels all pending timers', () => {
    const onElapsed = vi.fn();
    const g = new GraceTimers(1000, onElapsed);
    g.hold('AA', raw(70));
    g.hold('BB', raw(80));
    g.clear();
    vi.advanceTimersByTime(2000);
    expect(onElapsed).not.toHaveBeenCalled();
  });

  it('a clear() called from inside onElapsed does not throw or double-fire', () => {
    const onElapsed = vi.fn(() => g.clear());
    const g = new GraceTimers(1000, onElapsed);
    g.hold('AA', raw(70));
    vi.advanceTimersByTime(1000);
    expect(onElapsed).toHaveBeenCalledTimes(1);
  });
});

describe('DedupWindow', () => {
  it('emits a new (address, weight) and suppresses a repeat within the window', () => {
    let t = 1000;
    const d = new DedupWindow(30_000, () => t);
    expect(d.shouldEmit('AA', 70.0)).toBe(true);
    t = 5000;
    expect(d.shouldEmit('AA', 70.0)).toBe(false);
  });

  it('re-emits after the window elapses', () => {
    let t = 1000;
    const d = new DedupWindow(30_000, () => t);
    expect(d.shouldEmit('AA', 70.0)).toBe(true);
    t = 1000 + 30_000;
    expect(d.shouldEmit('AA', 70.0)).toBe(true);
  });

  it('keys on weight rounded to one decimal', () => {
    let t = 1000;
    const d = new DedupWindow(30_000, () => t);
    expect(d.shouldEmit('AA', 70.04)).toBe(true);
    t = 2000;
    expect(d.shouldEmit('AA', 70.0)).toBe(false); // 70.04 -> "70.0"
    expect(d.shouldEmit('AA', 70.1)).toBe(true); // different rounded key
  });

  it('treats different addresses independently', () => {
    const t = 1000;
    const d = new DedupWindow(30_000, () => t);
    expect(d.shouldEmit('AA', 70.0)).toBe(true);
    expect(d.shouldEmit('BB', 70.0)).toBe(true);
  });

  it('prunes expired entries so the map does not grow unbounded', () => {
    let t = 1000;
    const d = new DedupWindow(30_000, () => t);
    d.shouldEmit('AA', 70.0);
    t = 1000 + 30_000;
    d.shouldEmit('BB', 80.0); // triggers prune of AA
    // AA is gone, so it re-emits as new rather than being suppressed
    expect(d.shouldEmit('AA', 70.0)).toBe(true);
  });

  it('defaults now to Date.now when not injected', () => {
    const d = new DedupWindow(30_000);
    expect(d.shouldEmit('AA', 70.0)).toBe(true);
    expect(d.shouldEmit('AA', 70.0)).toBe(false);
  });

  it('keys a stored record by its own time, apart from live readings of the same weight', () => {
    const t = 1000;
    const d = new DedupWindow(30_000, () => t);
    const at = '2026-10-07T19:57:25.000Z';
    expect(d.shouldEmit('AA', 76.55, at)).toBe(true);
    // A live weigh-in in the same 0.1 kg bucket is not that record.
    expect(d.shouldEmit('AA', 76.52)).toBe(true);
    // The same record handed over again still is a repeat.
    expect(d.shouldEmit('AA', 76.55, at)).toBe(false);
    expect(d.shouldEmit('AA', 76.55, '2026-10-07T18:00:00.000Z')).toBe(true);
  });
});

// Shared by the ESPHome proxy and node-ble for the GATT session handoff only
// (#461, #463, D071).
describe('ManufacturerDataCache', () => {
  const md = (b: number) => ({ id: 0xffff, data: Buffer.from([b]) });
  const empty = { id: 0xffff, data: Buffer.alloc(0) };

  it("gives the frame's own data first, else the last one remembered for the address", () => {
    const c = new ManufacturerDataCache();
    c.remember({ manufacturerData: md(1) }, 'a');
    expect(c.forSession({ manufacturerData: md(2) }, 'a')).toEqual(md(2));
    expect(c.forSession({}, 'a')).toEqual(md(1));
    expect(c.forSession({}, 'b')).toBeUndefined();
  });

  it('neither remembers nor prefers an entry without bytes', () => {
    const c = new ManufacturerDataCache();
    c.remember({ manufacturerData: md(1) }, 'a');
    c.remember({ manufacturerData: empty }, 'a');
    expect(c.forSession({ manufacturerData: empty }, 'a')).toEqual(md(1));
    // With nothing remembered there is none to hand over, not an empty one.
    expect(c.forSession({ manufacturerData: empty }, 'b')).toBeUndefined();
  });

  it('keeps the newest addresses up to its bound', () => {
    const c = new ManufacturerDataCache(2);
    c.remember({ manufacturerData: md(1) }, 'a');
    c.remember({ manufacturerData: md(2) }, 'b');
    c.remember({ manufacturerData: md(3) }, 'a');
    c.remember({ manufacturerData: md(4) }, 'c');
    expect(c.forSession({}, 'b')).toBeUndefined();
    expect(c.forSession({}, 'a')).toEqual(md(3));
    expect(c.forSession({}, 'c')).toEqual(md(4));
  });
});

// #577: the deadline of a scale the mqtt-proxy watcher leaves alone for a while,
// driven by a clock the test moves.
describe('ConnectHold', () => {
  const MAC = 'AA:BB:CC:DD:EE:FF';
  let nowMs = 1_000_000;
  const hold = () => new ConnectHold(() => nowMs);

  beforeEach(() => {
    nowMs = 1_000_000;
  });

  it('is active from its start until its time is up, by address and in either case', () => {
    const h = hold();
    expect(h.active(MAC)).toBe(false);
    h.start(MAC, 900_000);
    expect(h.active(MAC)).toBe(true);
    expect(h.active(MAC.toLowerCase())).toBe(true);
    expect(h.active('11:22:33:44:55:66')).toBe(false);
    nowMs += 899_999;
    expect(h.active(MAC)).toBe(true);
    nowMs += 1;
    expect(h.active(MAC)).toBe(false);
  });

  it('keeps an entry whose time is up as expired until it is released', () => {
    const h = hold();
    expect(h.expired(MAC)).toBe(false);
    h.start(MAC, 1000);
    expect(h.expired(MAC)).toBe(false);
    nowMs += 1000;
    expect(h.expired(MAC)).toBe(true);
    h.release(MAC);
    expect(h.expired(MAC)).toBe(false);
    expect(h.active(MAC)).toBe(false);
  });

  it('restarts a hold that is already running', () => {
    const h = hold();
    h.start(MAC, 1000);
    nowMs += 900;
    h.start(MAC, 1000);
    nowMs += 900;
    expect(h.active(MAC)).toBe(true);
    nowMs += 100;
    expect(h.active(MAC)).toBe(false);
  });

  it('treats a clock that stepped back as the end of the hold, not as a longer one', () => {
    const h = hold();
    h.start(MAC, 900_000);
    nowMs -= 3_600_000;
    expect(h.active(MAC)).toBe(false);
    expect(h.expired(MAC)).toBe(true);
  });

  it('announces once per hold, and again for the next one', () => {
    const h = hold();
    expect(h.announce(MAC)).toBe(false);
    h.start(MAC, 1000);
    expect(h.announce(MAC)).toBe(true);
    expect(h.announce(MAC)).toBe(false);
    h.start(MAC, 1000);
    expect(h.announce(MAC)).toBe(true);
  });

  it('clear() drops every hold', () => {
    const h = hold();
    h.start(MAC, 1000);
    h.start('11:22:33:44:55:66', 1000);
    h.clear();
    expect(h.active(MAC)).toBe(false);
    expect(h.active('11:22:33:44:55:66')).toBe(false);
    expect(h.expired(MAC)).toBe(false);
  });

  it('holds at most 64 scales, oldest out', () => {
    const h = hold();
    const mac = (i: number) => `AA:BB:CC:DD:00:${i.toString(16).padStart(2, '0')}`;
    for (let i = 0; i < 65; i++) h.start(mac(i), 1000);
    expect(h.active(mac(0))).toBe(false);
    expect(h.active(mac(64))).toBe(true);
    expect(Array.from({ length: 65 }, (_, i) => mac(i)).filter((m) => h.active(m))).toHaveLength(
      64,
    );
  });
});
