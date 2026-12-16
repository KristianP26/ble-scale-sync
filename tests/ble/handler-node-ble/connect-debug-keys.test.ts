import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Adapter, Device } from '../../../src/ble/handler-node-ble/dbus.js';

/**
 * `ble.adapter_debug_keys` inside connectWithRecovery (#566). The setting has
 * to be on before a pairing ends, and bluetoothd's restart tier inside
 * startDiscoverySafe clears it, so the check sits right before every connect
 * that follows one, and once before the first. It never stops the connect.
 */

const calls: string[] = [];
let privacyActive = true;
let fresh: boolean[] = [];
/** What the mocked ensureAdapterDebugKeys reports. */
let ensureResult = true;
/** Runs inside the mocked ensure, to simulate a shutdown during it. */
let duringEnsure: ((signal: AbortSignal | undefined) => void) | undefined;

vi.mock('../../../src/ble/handler-node-ble/discovery.js', () => ({
  removeDevice: async () => {
    calls.push('removeDevice');
  },
  startDiscoverySafe: async () => {
    calls.push('startDiscoverySafe');
    return undefined;
  },
  stopDiscoveryAndQuiesce: async () => {
    calls.push('stopDiscoveryAndQuiesce');
  },
  notifyDiscoveryStopped: () => {},
}));

vi.mock('../../../src/ble/handler-node-ble/freshness.js', () => ({
  startPeerFreshnessTracker: () => ({
    stop: () => {},
    isFresh: async () => fresh.shift() ?? true,
  }),
}));

vi.mock('../../../src/ble/handler-node-ble/device-object.js', () => ({
  isDeviceObjectGone: () => false,
}));

vi.mock('../../../src/ble/handler-node-ble/link-observer.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/ble/handler-node-ble/link-observer.js')>();
  return {
    ...actual,
    observeConnectAttempt: (...args: Parameters<typeof actual.observeConnectAttempt>) => {
      calls.push('observeConnectAttempt');
      return actual.observeConnectAttempt(...args);
    },
  };
});

vi.mock('../../../src/ble/handler-node-ble/privacy.js', async () => {
  const { tagBleFailure } = await import('../../../src/ble/failure-kind.js');
  return {
    requireAdapterPrivacy: async () => {
      calls.push('requireAdapterPrivacy');
      if (!privacyActive) {
        throw tagBleFailure(new Error('LE privacy is not active on hci0'), 'blocked');
      }
    },
  };
});

vi.mock('../../../src/ble/handler-node-ble/debug-keys.js', () => ({
  ensureAdapterDebugKeys: async (_adapter: unknown, signal: AbortSignal | undefined) => {
    calls.push('ensureAdapterDebugKeys');
    duringEnsure?.(signal);
    return ensureResult;
  },
}));

const { connectWithRecovery } = await import('../../../src/ble/handler-node-ble/connect.js');
const { bleFailureKind } = await import('../../../src/ble/failure-kind.js');

/** A device whose connects fail `failures` times, then succeed. */
function makeDevice(failures: number): Device {
  let left = failures;
  return {
    connect: vi.fn(async () => {
      calls.push('device.connect');
      if (left-- > 0) throw new Error('Connection timed out');
    }),
    disconnect: vi.fn(async () => undefined),
    isPaired: vi.fn(async () => true),
  } as unknown as Device;
}

function makeAdapter(device: Device): Adapter {
  return {
    waitDevice: vi.fn(async () => device),
    getDevice: vi.fn(async () => device),
    stopDiscovery: vi.fn(async () => undefined),
  } as unknown as Adapter;
}

async function run(
  device: Device,
  opts: { adapterDebugKeys?: boolean; adapterPrivacy?: boolean; abortSignal?: AbortSignal },
): Promise<unknown> {
  const p = connectWithRecovery({
    btAdapter: makeAdapter(device),
    mac: 'AA:BB:CC:DD:EE:FF',
    initialDevice: device,
    maxRetries: 3,
    ...opts,
  }).then(
    () => 'connected',
    (e: unknown) => e,
  );
  // The retry backoff and the post-discovery quiesce sleep on timers.
  for (let i = 0; i < 40; i++) await vi.advanceTimersByTimeAsync(1000);
  return p;
}

const indexesOf = (name: string): number[] => calls.flatMap((c, i) => (c === name ? [i] : []));

describe('connectWithRecovery with ble.adapter_debug_keys (#566)', () => {
  beforeEach(() => {
    calls.length = 0;
    privacyActive = true;
    fresh = [];
    ensureResult = true;
    duringEnsure = undefined;
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('ensures the setting once before the first connect', async () => {
    expect(await run(makeDevice(0), { adapterDebugKeys: true })).toBe('connected');
    expect(indexesOf('ensureAdapterDebugKeys')).toHaveLength(1);
    expect(calls.indexOf('ensureAdapterDebugKeys')).toBeLessThan(calls.indexOf('device.connect'));
  });

  it('ensures it again after the re-discovery, before the retry connect', async () => {
    expect(await run(makeDevice(1), { adapterDebugKeys: true })).toBe('connected');
    const connects = indexesOf('device.connect');
    const ensures = indexesOf('ensureAdapterDebugKeys');
    expect(connects).toHaveLength(2);
    expect(ensures).toHaveLength(2);
    expect(ensures[0]).toBeLessThan(connects[0]);
    expect(ensures[1]).toBeGreaterThan(calls.indexOf('startDiscoverySafe'));
    expect(ensures[1]).toBeLessThan(connects[1]);
  });

  it('still ensures before the retry connect when getDevice took over from a failed re-discovery', async () => {
    const device = makeDevice(1);
    const adapter = makeAdapter(device);
    // waitDevice rejecting is the path that falls back to getDevice.
    (adapter.waitDevice as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('gone'),
    );
    const p = connectWithRecovery({
      btAdapter: adapter,
      mac: 'AA:BB:CC:DD:EE:FF',
      initialDevice: device,
      maxRetries: 3,
      adapterDebugKeys: true,
    }).then(
      () => 'connected',
      (e: unknown) => e,
    );
    for (let i = 0; i < 40; i++) await vi.advanceTimersByTimeAsync(1000);
    expect(await p).toBe('connected');
    expect(adapter.getDevice).toHaveBeenCalledTimes(1);
    const connects = indexesOf('device.connect');
    const ensures = indexesOf('ensureAdapterDebugKeys');
    expect(connects).toHaveLength(2);
    expect(ensures.at(-1)).toBeGreaterThan(calls.indexOf('startDiscoverySafe'));
    expect(ensures.at(-1)).toBeLessThan(connects[1]);
  });

  it('ensures before the connect that follows an RSSI re-discovery', async () => {
    fresh = [false, true];
    expect(await run(makeDevice(0), { adapterDebugKeys: true })).toBe('connected');
    const ensure = calls.indexOf('ensureAdapterDebugKeys');
    expect(ensure).toBeGreaterThan(calls.indexOf('startDiscoverySafe'));
    expect(ensure).toBeLessThan(calls.indexOf('device.connect'));
  });

  it('never ensures without the option', async () => {
    expect(await run(makeDevice(2), {})).toBe('connected');
    expect(calls).not.toContain('ensureAdapterDebugKeys');
  });

  it('connects anyway when the setting could not be turned on', async () => {
    ensureResult = false;
    expect(await run(makeDevice(0), { adapterDebugKeys: true })).toBe('connected');
    expect(calls).toContain('device.connect');
  });

  it('does not ensure when privacy refuses the connect, and the privacy error passes through', async () => {
    privacyActive = false;
    const device = makeDevice(1);
    const err = await run(device, { adapterDebugKeys: true, adapterPrivacy: true });
    // First attempt has no due check, so privacy is only asked after a re-discovery;
    // the ensure at the first connect already ran, the refused one after it did not.
    expect(bleFailureKind(err)).toBe('blocked');
    expect((err as Error).message).toMatch(/LE privacy is not active/);
    expect(calls.at(-1)).toBe('requireAdapterPrivacy');
    expect(indexesOf('ensureAdapterDebugKeys')).toHaveLength(1);
  });

  it('stops before the probe and the connect when a shutdown comes during the ensure', async () => {
    const controller = new AbortController();
    duringEnsure = () => controller.abort();
    ensureResult = false;
    const device = makeDevice(0);
    const err = await run(device, { adapterDebugKeys: true, abortSignal: controller.signal });
    expect(err).not.toBe('connected');
    expect((err as Error).name).toBe('AbortError');
    expect(device.connect).not.toHaveBeenCalled();
    expect(calls).not.toContain('observeConnectAttempt');
  });

  it('hands the shutdown signal to the ensure', async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    duringEnsure = (s) => {
      seen = s;
    };
    await run(makeDevice(0), { adapterDebugKeys: true, abortSignal: controller.signal });
    expect(seen).toBe(controller.signal);
  });
});
