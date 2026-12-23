import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';
import type {
  ScaleAdapter,
  ScaleReading,
  BodyComposition,
  UserProfile,
  BleDeviceInfo,
} from '../../src/interfaces/scale-adapter.js';
import type { MqttProxyConfig } from '../../src/config/schema.js';
import { adapters as realAdapters } from '../../src/scales/index.js';
import { MiScale2Adapter } from '../../src/scales/mi-scale-2.js';
import { applyForcedAdapter } from '../../src/scales/force.js';
import { bleLog, POST_READING_RECONNECT_MS, SessionTimeoutError } from '../../src/ble/types.js';
import { _resetPeerInput } from '../../src/ble/peer-input.js';
import { topics } from '../../src/ble/handler-mqtt-proxy/topics.js';
import { bleFailureKind } from '../../src/ble/failure-kind.js';
import type { NoReadingHold } from '../../src/ble/reading-source.js';
import { M1690_PROTOCOL_VERSION_REPLY } from '../helpers/yunmai-m1690.js';
import {
  MI2_422_CHAR_UUIDS,
  MI2_422_NOTIFY_CHAR,
  MI2_LIGHT_STABLE,
  MI2_WEIGH_IN,
} from '../helpers/mi-scale-2-422.js';
import { AR003_ADDRESS, AR003_MSD, MSD_569, ar003MqttChars } from '../helpers/renpho-a-r003.js';

// Suppress log output during tests
vi.spyOn(console, 'log').mockImplementation(() => {});
vi.spyOn(console, 'error').mockImplementation(() => {});
vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

// ─── Mock MQTT client ────────────────────────────────────────────────────────

/** The slice of an MQTT publish packet the handlers look at. */
interface MockPacket {
  retain?: boolean;
}

interface MockMqttClient {
  connected: boolean;
  on: Mock;
  removeListener: Mock;
  subscribe: Mock;
  subscribeAsync: Mock;
  unsubscribe: Mock;
  unsubscribeAsync: Mock;
  publish: Mock;
  publishAsync: Mock;
  endAsync: Mock;
  _listeners: Map<string, Array<(topic: string, payload: Buffer, packet?: MockPacket) => void>>;
  _simulateMessage: (topic: string, payload: string | Buffer, packet?: MockPacket) => void;
}

function createMockMqttClient(): MockMqttClient {
  const listeners = new Map<
    string,
    Array<(topic: string, payload: Buffer, packet?: MockPacket) => void>
  >();

  const client: MockMqttClient = {
    connected: true,
    _listeners: listeners,
    on: vi.fn(
      (event: string, handler: (topic: string, payload: Buffer, packet?: MockPacket) => void) => {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event)!.push(handler);
        return client;
      },
    ),
    removeListener: vi.fn(
      (event: string, handler: (topic: string, payload: Buffer, packet?: MockPacket) => void) => {
        const handlers = listeners.get(event);
        if (handlers) {
          const idx = handlers.indexOf(handler);
          if (idx >= 0) handlers.splice(idx, 1);
        }
        return client;
      },
    ),
    subscribe: vi.fn(() => client),
    subscribeAsync: vi.fn(async () => []),
    unsubscribe: vi.fn(() => client),
    unsubscribeAsync: vi.fn(async () => undefined),
    publish: vi.fn(() => client),
    publishAsync: vi.fn(async () => undefined),
    endAsync: vi.fn(async () => undefined),
    _simulateMessage(topic: string, payload: string | Buffer, packet?: MockPacket) {
      const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
      const handlers = listeners.get('message') ?? [];
      for (const handler of [...handlers]) {
        handler(topic, buf, packet);
      }
    },
  };

  return client;
}

// ─── Mock mqtt module ────────────────────────────────────────────────────────

let mockClient: MockMqttClient;

vi.mock('mqtt', () => ({
  connectAsync: vi.fn(async () => mockClient),
}));

// ─── Test data ───────────────────────────────────────────────────────────────

const MQTT_PROXY_CONFIG: MqttProxyConfig = {
  broker_url: 'mqtt://localhost:1883',
  device_id: 'esp32-test',
  topic_prefix: 'ble-proxy',
  username: null,
  password: null,
  embedded_broker_port: 1883,
  embedded_broker_bind: '0.0.0.0',
  auto_connect: true,
};

const PREFIX = 'ble-proxy/esp32-test';

const PROFILE: UserProfile = { height: 180, age: 30, gender: 'male', isAthlete: false };

const BODY_COMP: BodyComposition = {
  weight: 75.5,
  impedance: 500,
  bmi: 23.3,
  bodyFatPercent: 18.2,
  waterPercent: 55.1,
  boneMass: 3.1,
  muscleMass: 58.4,
  visceralFat: 5,
  physiqueRating: 5,
  bmr: 1650,
  metabolicAge: 28,
};

function createBroadcastAdapter(name = 'BroadcastScale'): ScaleAdapter {
  return {
    name,
    charNotifyUuid: '',
    charWriteUuid: '',
    unlockCommand: [],
    unlockIntervalMs: 0,
    matches: vi.fn((info: BleDeviceInfo) => info.manufacturerData?.id === 0xffff),
    parseBroadcast: vi.fn((data: Buffer) => {
      const weight = data.readUInt16LE(0) / 100;
      return { weight, impedance: 0 };
    }),
    parseNotification: vi.fn(() => null),
    isComplete: vi.fn(() => true),
    computeMetrics: vi.fn(() => BODY_COMP),
  };
}

/** Passive-scan adapter analogous to Mi Scale 2 (preferPassive + parseServiceData). */
function createPassiveAdapter(
  mode: 'complete' | 'partial-then-complete' | 'always-partial',
  name = 'PassiveScale',
): ScaleAdapter {
  let frameIdx = 0;
  return {
    name,
    charNotifyUuid: '',
    charWriteUuid: '',
    unlockCommand: [],
    unlockIntervalMs: 0,
    preferPassive: true,
    matches: vi.fn(
      (info: BleDeviceInfo) => Array.isArray(info.serviceData) && info.serviceData.length > 0,
    ),
    parseServiceData: vi.fn((_uuid: string, _data: Buffer) => {
      const i = frameIdx++;
      switch (mode) {
        case 'complete':
          return { weight: 70.0, impedance: 500 };
        case 'partial-then-complete':
          return i === 0 ? { weight: 70.0, impedance: 0 } : { weight: 70.0, impedance: 500 };
        case 'always-partial':
          return { weight: 70.0, impedance: 0 };
      }
    }),
    parseNotification: vi.fn(() => null),
    isComplete: vi.fn((r: ScaleReading) => r.weight > 0 && r.impedance > 0),
    computeMetrics: vi.fn(() => BODY_COMP),
  } as unknown as ScaleAdapter;
}

/** GATT-only adapter: matches by name, no parseBroadcast, uses notifications. */
const GATT_NOTIFY_UUID = '0000fff400001000800000805f9b34fb';
const GATT_WRITE_UUID = '0000fff100001000800000805f9b34fb';

function createGattAdapter(name = 'GattScale'): ScaleAdapter {
  let reading: ScaleReading | null = null;
  return {
    name,
    charNotifyUuid: GATT_NOTIFY_UUID,
    charWriteUuid: GATT_WRITE_UUID,
    unlockCommand: [0xa5, 0x01],
    unlockIntervalMs: 2000,
    matches: vi.fn((info: BleDeviceInfo) => info.localName === 'GattScale'),
    parseNotification: vi.fn((data: Buffer) => {
      // Simple protocol: 2-byte LE weight in centikg, 2-byte LE impedance
      if (data.length >= 4) {
        reading = { weight: data.readUInt16LE(0) / 100, impedance: data.readUInt16LE(2) };
        return reading;
      }
      return null;
    }),
    isComplete: vi.fn(() => reading !== null && reading.impedance > 0),
    computeMetrics: vi.fn(() => BODY_COMP),
  };
}

/**
 * Notify-kickoff adapter modeling the #231 QN/Renpho ES-CS20M failure mode: the
 * scale emits its spontaneous 0x12 kickoff frame the instant its notify CCCD is
 * written, with NO central-initiated write. No unlockCommand means legacy mode
 * sends no write, so the ONLY way a frame can arrive in the test is the
 * host-ordered subscribe/<uuid> command driving the firmware notify enable.
 */
function createNotifyKickoffAdapter(name = 'KickoffScale'): ScaleAdapter {
  let reading: ScaleReading | null = null;
  return {
    name,
    charNotifyUuid: GATT_NOTIFY_UUID,
    charWriteUuid: GATT_WRITE_UUID, // must exist for legacy resolution, but no unlock is sent
    matches: vi.fn((info: BleDeviceInfo) => info.localName === name),
    parseNotification: vi.fn((data: Buffer) => {
      if (data.length >= 4) {
        reading = { weight: data.readUInt16LE(0) / 100, impedance: data.readUInt16LE(2) };
        return reading;
      }
      return null;
    }),
    isComplete: vi.fn(() => reading !== null && reading.impedance > 0),
    computeMetrics: vi.fn(() => BODY_COMP),
  };
}

/**
 * Dual-mode adapter analogous to the real QN Scale: declares `parseBroadcast`
 * (for the AABB broadcast variant) AND exposes a GATT notify/write path. A
 * matched device that carries no broadcast data must fall through to GATT
 * rather than being silently skipped (#201).
 */
function createDualModeAdapter(name = 'DualScale'): ScaleAdapter {
  let gattReading: ScaleReading | null = null;
  return {
    name,
    charNotifyUuid: GATT_NOTIFY_UUID,
    charWriteUuid: GATT_WRITE_UUID,
    unlockCommand: [0xa5, 0x01],
    unlockIntervalMs: 2000,
    matches: vi.fn(
      (info: BleDeviceInfo) =>
        info.localName === 'DualScale' || info.manufacturerData?.id === 0xffff,
    ),
    parseBroadcast: vi.fn((data: Buffer) => ({
      weight: data.readUInt16LE(0) / 100,
      impedance: 0,
    })),
    parseNotification: vi.fn((data: Buffer) => {
      if (data.length >= 4) {
        gattReading = { weight: data.readUInt16LE(0) / 100, impedance: data.readUInt16LE(2) };
        return gattReading;
      }
      return null;
    }),
    isComplete: vi.fn((r: ScaleReading) => (r.impedance === 0 ? r.weight > 0 : r.impedance > 0)),
    computeMetrics: vi.fn(() => BODY_COMP),
  };
}

// ─── Import the module under test ────────────────────────────────────────────

// Must import AFTER vi.mock
const {
  scanAndReadRaw,
  scanDevices,
  publishConfig,
  publishBeep,
  registerScaleMac,
  publishDisplayReading,
  publishDisplayResult,
  setDisplayUsers,
  AsyncQueue,
  ReadingWatcher,
  _resetProxyState,
} = await import('../../src/ble/handler-mqtt-proxy/index.js');

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Build a manufacturer data hex string with weight encoded at offset 0. */
function mfrHex(weightCentkg: number): string {
  const buf = Buffer.alloc(4);
  buf.writeUInt16LE(weightCentkg, 0);
  return buf.toString('hex');
}

/**
 * Wire up the mock client to simulate ESP32 online + scan results with
 * broadcast manufacturer data.
 */
function wireBroadcastFlow(
  scanResults: Array<{
    address: string;
    name: string;
    rssi: number;
    services: string[];
    manufacturer_id?: number;
    manufacturer_data?: string;
  }>,
) {
  mockClient.subscribeAsync = vi.fn(async (topic: string) => {
    if (topic === `${PREFIX}/status`) {
      queueMicrotask(() => mockClient._simulateMessage(`${PREFIX}/status`, 'online'));
    }
    if (topic === `${PREFIX}/scan/results`) {
      queueMicrotask(() =>
        mockClient._simulateMessage(`${PREFIX}/scan/results`, JSON.stringify(scanResults)),
      );
    }
    return [];
  });
}

// ─── Tests ───────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  _resetProxyState();
  mockClient = createMockMqttClient();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('handler-mqtt-proxy', () => {
  describe('scanAndReadRaw', () => {
    it('broadcast happy path: scan → match → extract reading', async () => {
      const adapter = createBroadcastAdapter();

      wireBroadcastFlow([
        {
          address: 'AA:BB:CC:DD:EE:FF',
          name: '',
          rssi: -50,
          services: [],
          manufacturer_id: 0xffff,
          manufacturer_data: mfrHex(7550), // 75.50 kg
        },
      ]);

      const result = await scanAndReadRaw({
        adapters: [adapter],
        profile: PROFILE,
        mqttProxy: MQTT_PROXY_CONFIG,
      });

      expect(result.reading.weight).toBe(75.5);
      expect(result.adapter.name).toBe('BroadcastScale');
      expect(adapter.matches).toHaveBeenCalled();
      expect(adapter.parseBroadcast).toHaveBeenCalled();

      // Should NOT have published any connect command
      const connectCalls = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: unknown[]) => c[0] === `${PREFIX}/connect`,
      );
      expect(connectCalls).toHaveLength(0);

      // Should have torn down MQTT client
      expect(mockClient.endAsync).toHaveBeenCalled();
    });

    it('rejects when ESP32 is offline', async () => {
      mockClient.subscribeAsync = vi.fn(async (topic: string) => {
        if (topic === `${PREFIX}/status`) {
          queueMicrotask(() => mockClient._simulateMessage(`${PREFIX}/status`, 'offline'));
        }
        return [];
      });

      await expect(
        scanAndReadRaw({
          adapters: [createBroadcastAdapter()],
          profile: PROFILE,
          mqttProxy: MQTT_PROXY_CONFIG,
        }),
      ).rejects.toThrow('ESP32 proxy is offline');

      expect(mockClient.endAsync).toHaveBeenCalled();
    });

    it('rejects when mqttProxy config is missing', async () => {
      await expect(
        scanAndReadRaw({
          adapters: [createBroadcastAdapter()],
          profile: PROFILE,
        }),
      ).rejects.toThrow('mqtt_proxy config is required');
    });

    it('falls back to GATT when adapter matches but no broadcast data', async () => {
      const adapter = createGattAdapter();

      // Wire up: online → scan results (no mfr data) → GATT connect response → notification
      // Key: connected response must be triggered by publishAsync(connect), not subscribeAsync(connected),
      // because mqttGattConnect registers the handler AFTER subscribing but BEFORE publishing.
      mockClient.subscribeAsync = vi.fn(async (topic: string) => {
        if (topic === `${PREFIX}/status`) {
          queueMicrotask(() => mockClient._simulateMessage(`${PREFIX}/status`, 'online'));
        }
        if (topic === `${PREFIX}/scan/results`) {
          queueMicrotask(() =>
            mockClient._simulateMessage(
              `${PREFIX}/scan/results`,
              JSON.stringify([
                {
                  address: 'AA:BB:CC:DD:EE:FF',
                  name: 'GattScale',
                  rssi: -50,
                  services: [],
                  addr_type: 0,
                },
              ]),
            ),
          );
        }
        return [];
      });

      // Intercept publishAsync to simulate ESP32 GATT responses
      const origPublish = mockClient.publishAsync;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/connect`) {
          queueMicrotask(() =>
            mockClient._simulateMessage(
              `${PREFIX}/connected`,
              JSON.stringify({
                chars: [
                  { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
                  { uuid: GATT_WRITE_UUID, properties: ['write'] },
                ],
              }),
            ),
          );
        }
        // When unlock command is written, simulate a notification
        if (topic === `${PREFIX}/write/${GATT_WRITE_UUID}`) {
          queueMicrotask(() => {
            const buf = Buffer.alloc(4);
            buf.writeUInt16LE(7550, 0); // 75.50 kg
            buf.writeUInt16LE(500, 2); // impedance 500
            mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, buf);
          });
        }
        return origPublish(topic, payload);
      });

      const result = await scanAndReadRaw({
        adapters: [adapter],
        profile: PROFILE,
        mqttProxy: MQTT_PROXY_CONFIG,
      });

      expect(result.reading.weight).toBe(75.5);
      expect(result.reading.impedance).toBe(500);
      expect(result.adapter.name).toBe('GattScale');

      // Should have published connect command
      const connectCalls = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: unknown[]) => c[0] === `${PREFIX}/connect`,
      );
      expect(connectCalls).toHaveLength(1);
      expect(JSON.parse(connectCalls[0][1] as string)).toEqual({
        address: 'AA:BB:CC:DD:EE:FF',
        addr_type: 0,
      });

      // Should have published disconnect
      const disconnectCalls = (
        mockClient.publishAsync as ReturnType<typeof vi.fn>
      ).mock.calls.filter((c: unknown[]) => c[0] === `${PREFIX}/disconnect`);
      expect(disconnectCalls).toHaveLength(1);
    });

    it('dual-mode adapter with no broadcast data falls back to GATT (#201)', async () => {
      // Regression: a QN-Scale-style adapter declares parseBroadcast but the
      // matched device advertises only a name + service UUID (no manufacturer
      // data). It must still reach the GATT path instead of being skipped.
      const adapter = createDualModeAdapter();

      mockClient.subscribeAsync = vi.fn(async (topic: string) => {
        if (topic === `${PREFIX}/status`) {
          queueMicrotask(() => mockClient._simulateMessage(`${PREFIX}/status`, 'online'));
        }
        if (topic === `${PREFIX}/scan/results`) {
          queueMicrotask(() =>
            mockClient._simulateMessage(
              `${PREFIX}/scan/results`,
              JSON.stringify([
                {
                  address: 'AA:BB:CC:DD:EE:FF',
                  name: 'DualScale',
                  rssi: -80,
                  services: ['ffe0'],
                  addr_type: 0,
                },
              ]),
            ),
          );
        }
        return [];
      });

      const origPublish = mockClient.publishAsync;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/connect`) {
          queueMicrotask(() =>
            mockClient._simulateMessage(
              `${PREFIX}/connected`,
              JSON.stringify({
                chars: [
                  { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
                  { uuid: GATT_WRITE_UUID, properties: ['write'] },
                ],
              }),
            ),
          );
        }
        if (topic === `${PREFIX}/write/${GATT_WRITE_UUID}`) {
          queueMicrotask(() => {
            const buf = Buffer.alloc(4);
            buf.writeUInt16LE(7550, 0); // 75.50 kg
            buf.writeUInt16LE(500, 2); // impedance 500
            mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, buf);
          });
        }
        return origPublish(topic, payload);
      });

      const result = await scanAndReadRaw({
        adapters: [adapter],
        profile: PROFILE,
        mqttProxy: MQTT_PROXY_CONFIG,
      });

      expect(result.reading.weight).toBe(75.5);
      expect(result.reading.impedance).toBe(500);

      const connectCalls = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: unknown[]) => c[0] === `${PREFIX}/connect`,
      );
      expect(connectCalls).toHaveLength(1);
    });

    it('dual-mode adapter uses broadcast when manufacturer data is present', async () => {
      // The same adapter, when the device DOES broadcast a parseable frame,
      // must take the passive path and never open a GATT connection.
      const adapter = createDualModeAdapter();

      wireBroadcastFlow([
        {
          address: 'AA:BB:CC:DD:EE:FF',
          name: '',
          rssi: -50,
          services: [],
          manufacturer_id: 0xffff,
          manufacturer_data: mfrHex(7550),
        },
      ]);

      const result = await scanAndReadRaw({
        adapters: [adapter],
        profile: PROFILE,
        mqttProxy: MQTT_PROXY_CONFIG,
      });

      expect(result.reading.weight).toBe(75.5);
      expect(adapter.parseBroadcast).toHaveBeenCalled();

      const connectCalls = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: unknown[]) => c[0] === `${PREFIX}/connect`,
      );
      expect(connectCalls).toHaveLength(0);
    });

    it('filters scan results by targetMac', async () => {
      const adapter = createBroadcastAdapter();

      wireBroadcastFlow([
        {
          address: '11:22:33:44:55:66',
          name: '',
          rssi: -50,
          services: [],
          manufacturer_id: 0xffff,
          manufacturer_data: mfrHex(6000), // 60.00 kg — wrong device
        },
        {
          address: 'AA:BB:CC:DD:EE:FF',
          name: '',
          rssi: -60,
          services: [],
          manufacturer_id: 0xffff,
          manufacturer_data: mfrHex(7550), // 75.50 kg — target device
        },
      ]);

      const result = await scanAndReadRaw({
        targetMac: 'AA:BB:CC:DD:EE:FF',
        adapters: [adapter],
        profile: PROFILE,
        mqttProxy: MQTT_PROXY_CONFIG,
      });

      expect(result.reading.weight).toBe(75.5);
    });

    it('rejects when targetMac is not found in scan results', async () => {
      const adapter = createBroadcastAdapter();

      wireBroadcastFlow([
        {
          address: '11:22:33:44:55:66',
          name: '',
          rssi: -50,
          services: [],
          manufacturer_id: 0xffff,
          manufacturer_data: mfrHex(6000),
        },
      ]);

      await expect(
        scanAndReadRaw({
          targetMac: 'AA:BB:CC:DD:EE:FF',
          adapters: [adapter],
          profile: PROFILE,
          mqttProxy: MQTT_PROXY_CONFIG,
        }),
      ).rejects.toThrow('Target device AA:BB:CC:DD:EE:FF not found');
    });

    it('rejects when no scale is recognized', async () => {
      const adapter = createBroadcastAdapter();

      wireBroadcastFlow([
        {
          address: 'AA:BB:CC:DD:EE:FF',
          name: 'SomeOtherDevice',
          rssi: -50,
          services: [],
          // No manufacturer_id matching 0xffff
        },
      ]);

      await expect(
        scanAndReadRaw({
          adapters: [adapter],
          profile: PROFILE,
          mqttProxy: MQTT_PROXY_CONFIG,
        }),
      ).rejects.toThrow('No recognized scale found via ESP32 proxy');
    });
  });

  describe('scanDevices', () => {
    it('parses results and matches adapters', async () => {
      const adapter = createBroadcastAdapter();

      mockClient.subscribeAsync = vi.fn(async (topic: string) => {
        if (topic === `${PREFIX}/status`) {
          queueMicrotask(() => mockClient._simulateMessage(`${PREFIX}/status`, 'online'));
        }
        if (topic === `${PREFIX}/scan/results`) {
          queueMicrotask(() =>
            mockClient._simulateMessage(
              `${PREFIX}/scan/results`,
              JSON.stringify([
                {
                  address: 'AA:BB:CC:DD:EE:FF',
                  name: '',
                  rssi: -50,
                  services: [],
                  manufacturer_id: 0xffff,
                  manufacturer_data: mfrHex(7550),
                },
                { address: '11:22:33:44:55:66', name: 'Unknown', rssi: -80, services: [] },
              ]),
            ),
          );
        }
        return [];
      });

      const results = await scanDevices([adapter], undefined, MQTT_PROXY_CONFIG);

      expect(results).toHaveLength(2);
      expect(results[0].address).toBe('AA:BB:CC:DD:EE:FF');
      expect(results[0].matchedAdapter).toBe('BroadcastScale');
      expect(results[1].address).toBe('11:22:33:44:55:66');
      expect(results[1].matchedAdapter).toBeUndefined();
      expect(mockClient.endAsync).toHaveBeenCalled();
    });

    it('rejects when mqttProxy config is missing', async () => {
      await expect(scanDevices([createBroadcastAdapter()])).rejects.toThrow(
        'mqtt_proxy config is required',
      );
    });
  });

  describe('cleanup', () => {
    it('MQTT client always disconnected in finally', async () => {
      mockClient.subscribeAsync = vi.fn(async (topic: string) => {
        if (topic === `${PREFIX}/status`) {
          queueMicrotask(() => mockClient._simulateMessage(`${PREFIX}/status`, 'offline'));
        }
        return [];
      });

      await expect(
        scanAndReadRaw({
          adapters: [createBroadcastAdapter()],
          profile: PROFILE,
          mqttProxy: MQTT_PROXY_CONFIG,
        }),
      ).rejects.toThrow();

      expect(mockClient.endAsync).toHaveBeenCalled();
    });

    it('cleans up message listeners on timeout', async () => {
      // Don't respond to status — let it timeout
      const result = scanAndReadRaw({
        adapters: [createBroadcastAdapter()],
        profile: PROFILE,
        mqttProxy: MQTT_PROXY_CONFIG,
      });

      await expect(result).rejects.toThrow('ESP32 proxy did not respond');

      // All message listeners should be cleaned up
      const remaining = mockClient._listeners.get('message') ?? [];
      expect(remaining).toHaveLength(0);
    }, 35_000);
  });

  describe('publishConfig', () => {
    it('publishes scale MACs with retain flag', async () => {
      await publishConfig(MQTT_PROXY_CONFIG, ['ED:67:39:4B:27:FC']);

      expect(mockClient.publishAsync).toHaveBeenCalledWith(
        `${PREFIX}/config`,
        JSON.stringify({ scales: ['ED:67:39:4B:27:FC'], lazy_notify: true }),
        { retain: true },
      );
      expect(mockClient.endAsync).toHaveBeenCalled();
    });

    it('publishes empty scales array', async () => {
      await publishConfig(MQTT_PROXY_CONFIG, []);

      expect(mockClient.publishAsync).toHaveBeenCalledWith(
        `${PREFIX}/config`,
        JSON.stringify({ scales: [], lazy_notify: true }),
        { retain: true },
      );
    });

    it('includes autoConnect:false when auto_connect is disabled', async () => {
      await publishConfig({ ...MQTT_PROXY_CONFIG, auto_connect: false }, ['AA:BB:CC:DD:EE:FF']);

      expect(mockClient.publishAsync).toHaveBeenCalledWith(
        `${PREFIX}/config`,
        JSON.stringify({ scales: ['AA:BB:CC:DD:EE:FF'], autoConnect: false, lazy_notify: true }),
        { retain: true },
      );
    });

    it('omits autoConnect field when auto_connect is true (default)', async () => {
      await publishConfig({ ...MQTT_PROXY_CONFIG, auto_connect: true }, ['AA:BB:CC:DD:EE:FF']);

      const payload = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls[0][1];
      const parsed = JSON.parse(payload);
      expect(parsed).not.toHaveProperty('autoConnect');
      expect(parsed.lazy_notify).toBe(true);
    });

    it('always advertises lazy_notify:true for #231 host-ordered notify', async () => {
      await publishConfig(MQTT_PROXY_CONFIG, ['AA:BB:CC:DD:EE:FF']);
      const payload = JSON.parse(
        (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls[0][1] as string,
      );
      expect(payload.lazy_notify).toBe(true);
    });
  });

  describe('registerScaleMac', () => {
    it('publishes discovered MAC to config topic', async () => {
      await registerScaleMac(MQTT_PROXY_CONFIG, 'FF:EE:DD:CC:BB:AA');

      expect(mockClient.publishAsync).toHaveBeenCalledWith(
        `${PREFIX}/config`,
        expect.stringContaining('FF:EE:DD:CC:BB:AA'),
        { retain: true },
      );
    });

    it('deduplicates MACs (case-insensitive)', async () => {
      // Register once
      await registerScaleMac(MQTT_PROXY_CONFIG, 'FF:EE:DD:CC:BB:AA');
      expect(mockClient.publishAsync).toHaveBeenCalledTimes(1);

      // Reset mock call count, then register same MAC in different case
      (mockClient.publishAsync as ReturnType<typeof vi.fn>).mockClear();
      await registerScaleMac(MQTT_PROXY_CONFIG, 'ff:ee:dd:cc:bb:aa');

      // Should not publish again — same MAC already known
      expect(mockClient.publishAsync).not.toHaveBeenCalled();
    });
  });

  // #422: the ESP32 connects to every MAC in `scales`. It has to learn which of
  // them are read from advertisements, and firmware that predates `passive`
  // has to be told to stop connecting at all when nothing needs a connection.
  describe('advertisement-only scales in the ESP32 config (#422)', () => {
    const configPayloads = (): Array<Record<string, unknown>> =>
      (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls
        .filter((c: unknown[]) => c[0] === `${PREFIX}/config`)
        .map((c: unknown[]) => JSON.parse(c[1] as string) as Record<string, unknown>);
    const lastConfig = () => configPayloads().at(-1)!;

    it('all passive: lists them and opts out of autoConnect', async () => {
      await publishConfig(MQTT_PROXY_CONFIG, ['AA:AA:AA:AA:AA:AA'], undefined, [
        'AA:AA:AA:AA:AA:AA',
      ]);
      expect(lastConfig()).toMatchObject({
        scales: ['AA:AA:AA:AA:AA:AA'],
        passive: ['AA:AA:AA:AA:AA:AA'],
        autoConnect: false,
      });
    });

    it('mixed: lists the passive subset and keeps autoConnect for the GATT scale', async () => {
      await publishConfig(
        MQTT_PROXY_CONFIG,
        ['AA:AA:AA:AA:AA:AA', 'BB:BB:BB:BB:BB:BB'],
        [],
        ['AA:AA:AA:AA:AA:AA'],
      );
      const p = lastConfig();
      expect(p.passive).toEqual(['AA:AA:AA:AA:AA:AA']);
      expect(p).not.toHaveProperty('autoConnect');
    });

    it('none passive: sends neither key', async () => {
      await publishConfig(MQTT_PROXY_CONFIG, ['BB:BB:BB:BB:BB:BB'], undefined, []);
      const p = lastConfig();
      expect(p).not.toHaveProperty('passive');
      expect(p).not.toHaveProperty('autoConnect');
    });

    it('drops a passive MAC that is not in scales, so it cannot imply all-passive', async () => {
      await publishConfig(MQTT_PROXY_CONFIG, ['BB:BB:BB:BB:BB:BB'], undefined, [
        'AA:AA:AA:AA:AA:AA',
      ]);
      const p = lastConfig();
      expect(p).not.toHaveProperty('passive');
      expect(p).not.toHaveProperty('autoConnect');
    });

    it('empty scales never counts as all passive', async () => {
      await publishConfig(MQTT_PROXY_CONFIG, [], undefined, []);
      expect(lastConfig()).not.toHaveProperty('autoConnect');
    });

    it('auto_connect false still opts out with a mixed set', async () => {
      await publishConfig(
        { ...MQTT_PROXY_CONFIG, auto_connect: false },
        ['AA:AA:AA:AA:AA:AA', 'BB:BB:BB:BB:BB:BB'],
        undefined,
        ['AA:AA:AA:AA:AA:AA'],
      );
      expect(lastConfig()).toMatchObject({ autoConnect: false, passive: ['AA:AA:AA:AA:AA:AA'] });
    });

    it('registerScaleMac with a passive adapter marks a new MAC passive', async () => {
      await registerScaleMac(
        MQTT_PROXY_CONFIG,
        'aa:aa:aa:aa:aa:aa',
        createPassiveAdapter('complete'),
      );
      expect(lastConfig()).toMatchObject({
        scales: ['AA:AA:AA:AA:AA:AA'],
        passive: ['AA:AA:AA:AA:AA:AA'],
        autoConnect: false,
      });
    });

    it('registerScaleMac re-publishes a known MAC that turns out to be passive', async () => {
      await registerScaleMac(MQTT_PROXY_CONFIG, 'AA:AA:AA:AA:AA:AA');
      expect(configPayloads()).toHaveLength(1);
      await registerScaleMac(
        MQTT_PROXY_CONFIG,
        'AA:AA:AA:AA:AA:AA',
        createPassiveAdapter('complete'),
      );
      expect(configPayloads()).toHaveLength(2);
      expect(lastConfig()).toMatchObject({ passive: ['AA:AA:AA:AA:AA:AA'], autoConnect: false });
    });

    it('registerScaleMac does not re-publish when nothing changed', async () => {
      await registerScaleMac(
        MQTT_PROXY_CONFIG,
        'AA:AA:AA:AA:AA:AA',
        createPassiveAdapter('complete'),
      );
      await registerScaleMac(
        MQTT_PROXY_CONFIG,
        'AA:AA:AA:AA:AA:AA',
        createPassiveAdapter('complete'),
      );
      // Without an adapter the flag is left alone, so this is not a change either.
      await registerScaleMac(MQTT_PROXY_CONFIG, 'AA:AA:AA:AA:AA:AA');
      expect(configPayloads()).toHaveLength(1);
    });

    it('registerScaleMac clears the flag when a GATT adapter reads the MAC', async () => {
      await registerScaleMac(
        MQTT_PROXY_CONFIG,
        'AA:AA:AA:AA:AA:AA',
        createPassiveAdapter('complete'),
      );
      await registerScaleMac(MQTT_PROXY_CONFIG, 'AA:AA:AA:AA:AA:AA', createGattAdapter());
      expect(configPayloads()).toHaveLength(2);
      const p = lastConfig();
      expect(p).not.toHaveProperty('passive');
      expect(p).not.toHaveProperty('autoConnect');
    });
  });

  describe('publishBeep', () => {
    it('publishes beep with freq, duration, and repeat', async () => {
      await publishBeep(MQTT_PROXY_CONFIG, 1200, 200, 2);

      expect(mockClient.publishAsync).toHaveBeenCalledWith(
        `${PREFIX}/beep`,
        JSON.stringify({ freq: 1200, duration: 200, repeat: 2 }),
      );
      expect(mockClient.endAsync).toHaveBeenCalled();
    });

    it('publishes empty payload for default beep', async () => {
      await publishBeep(MQTT_PROXY_CONFIG);

      expect(mockClient.publishAsync).toHaveBeenCalledWith(`${PREFIX}/beep`, '');
    });

    it('publishes partial params (freq only)', async () => {
      await publishBeep(MQTT_PROXY_CONFIG, 600);

      expect(mockClient.publishAsync).toHaveBeenCalledWith(
        `${PREFIX}/beep`,
        JSON.stringify({ freq: 600 }),
      );
    });
  });

  describe('publishConfig with users', () => {
    it('includes users in config payload when provided', async () => {
      const users = [
        { slug: 'alice', name: 'Alice', weight_range: { min: 55, max: 65 } },
        { slug: 'bob', name: 'Bob', weight_range: { min: 75, max: 85 } },
      ];
      await publishConfig(MQTT_PROXY_CONFIG, ['AA:BB:CC:DD:EE:FF'], users);

      const call = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(call[0]).toBe(`${PREFIX}/config`);
      expect(call[2]).toEqual({ retain: true });
      const parsed = JSON.parse(call[1] as string);
      expect(parsed.scales).toEqual(['AA:BB:CC:DD:EE:FF']);
      expect(parsed.users).toEqual(users);
      expect(parsed.lazy_notify).toBe(true);
    });

    it('omits users key when users array is empty', async () => {
      await publishConfig(MQTT_PROXY_CONFIG, ['AA:BB:CC:DD:EE:FF'], []);

      expect(mockClient.publishAsync).toHaveBeenCalledWith(
        `${PREFIX}/config`,
        JSON.stringify({ scales: ['AA:BB:CC:DD:EE:FF'], lazy_notify: true }),
        { retain: true },
      );
    });

    it('omits users key when not provided', async () => {
      await publishConfig(MQTT_PROXY_CONFIG, ['AA:BB:CC:DD:EE:FF']);

      const payload = JSON.parse(
        (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls[0][1] as string,
      );
      expect(payload).not.toHaveProperty('users');
      expect(payload.lazy_notify).toBe(true);
    });
  });

  describe('setDisplayUsers', () => {
    it('stores users for inclusion in registerScaleMac config publishes', async () => {
      setDisplayUsers([{ slug: 'alice', name: 'Alice', weight_range: { min: 55, max: 65 } }]);

      // registerScaleMac with a new MAC should include users in the config publish
      await registerScaleMac(MQTT_PROXY_CONFIG, '11:22:33:44:55:66');

      const payload = JSON.parse(
        (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls[0][1] as string,
      );
      expect(payload.users).toEqual([
        { slug: 'alice', name: 'Alice', weight_range: { min: 55, max: 65 } },
      ]);

      // Clean up
      setDisplayUsers([]);
    });
  });

  describe('publishDisplayReading', () => {
    it('publishes reading to display/reading topic', async () => {
      await publishDisplayReading(MQTT_PROXY_CONFIG, 'alice', 'Alice', 58.23, 512, [
        'Garmin Connect',
        'MQTT',
      ]);

      expect(mockClient.publishAsync).toHaveBeenCalledWith(
        `${PREFIX}/display/reading`,
        JSON.stringify({
          slug: 'alice',
          name: 'Alice',
          weight: 58.23,
          exporters: ['Garmin Connect', 'MQTT'],
          impedance: 512,
        }),
      );
      expect(mockClient.endAsync).toHaveBeenCalled();
    });

    it('omits impedance when undefined', async () => {
      await publishDisplayReading(MQTT_PROXY_CONFIG, 'alice', 'Alice', 58.23, undefined, ['MQTT']);

      const payload = JSON.parse(
        (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls[0][1] as string,
      );
      expect(payload).not.toHaveProperty('impedance');
    });
  });

  describe('publishDisplayResult', () => {
    it('publishes result to display/result topic', async () => {
      await publishDisplayResult(MQTT_PROXY_CONFIG, 'alice', 'Alice', 58.23, [
        { name: 'Garmin Connect', ok: true },
        { name: 'MQTT', ok: true },
      ]);

      expect(mockClient.publishAsync).toHaveBeenCalledWith(
        `${PREFIX}/display/result`,
        JSON.stringify({
          slug: 'alice',
          name: 'Alice',
          weight: 58.23,
          exports: [
            { name: 'Garmin Connect', ok: true },
            { name: 'MQTT', ok: true },
          ],
        }),
      );
      expect(mockClient.endAsync).toHaveBeenCalled();
    });

    it('includes failed exports with ok: false', async () => {
      await publishDisplayResult(MQTT_PROXY_CONFIG, 'bob', 'Bob', 80.5, [
        { name: 'Garmin Connect', ok: false },
        { name: 'MQTT', ok: true },
      ]);

      const payload = JSON.parse(
        (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls[0][1] as string,
      );
      expect(payload.exports[0].ok).toBe(false);
      expect(payload.exports[1].ok).toBe(true);
    });
  });

  describe('AsyncQueue', () => {
    it('returns buffered items in FIFO order', async () => {
      const q = new AsyncQueue<number>();
      q.push(1);
      q.push(2);
      q.push(3);
      expect(await q.shift()).toBe(1);
      expect(await q.shift()).toBe(2);
      expect(await q.shift()).toBe(3);
    });

    it('blocks shift() until push()', async () => {
      const q = new AsyncQueue<string>();
      const promise = q.shift();
      // Should not resolve yet
      let resolved = false;
      promise.then(() => {
        resolved = true;
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(resolved).toBe(false);

      q.push('hello');
      expect(await promise).toBe('hello');
    });

    it('supports abort signal on shift()', async () => {
      const q = new AsyncQueue<number>();
      const ac = new AbortController();
      const promise = q.shift(ac.signal);
      ac.abort();
      await expect(promise).rejects.toThrow();
    });

    it('rejects immediately if signal already aborted', async () => {
      const q = new AsyncQueue<number>();
      const ac = new AbortController();
      ac.abort();
      await expect(q.shift(ac.signal)).rejects.toThrow();
    });

    it('tracks pending count', () => {
      const q = new AsyncQueue<number>();
      expect(q.pending).toBe(0);
      q.push(1);
      q.push(2);
      expect(q.pending).toBe(2);
    });
  });

  describe('ReadingWatcher', () => {
    // B-16: stop() unsubscribed and dropped its listeners but left the
    // persistent client it had opened connected. Its socket (or, once the
    // embedded broker is gone, mqtt.js's reconnect timer) then pinned the event
    // loop, so every shutdown on this transport waited out the 5 s hard exit.
    it('ends the persistent MQTT client it opened when stopped', async () => {
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [createBroadcastAdapter()]);
      await watcher.start();
      expect(mockClient.endAsync).not.toHaveBeenCalled();

      await watcher.stop();
      expect(mockClient.endAsync).toHaveBeenCalledTimes(1);
    });

    // #281: a wedged proxy and a house nobody has weighed in at both park
    // nextReading() forever. Advertisements are the only thing that tells them
    // apart, and they have to be counted BEFORE the targetMac filter, because
    // the scale itself only advertises while somebody is standing on it.
    it('counts an advertisement from an unrelated device as transport liveness', async () => {
      const adapter = createBroadcastAdapter();
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter], '11:22:33:44:55:66');
      await watcher.start();
      const atStart = watcher.lastTransportActivityMs();
      expect(atStart).not.toBeNull();

      await new Promise((r) => setTimeout(r, 5));
      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          { address: 'AA:BB:CC:DD:EE:FF', name: 'somebody-elses-watch', rssi: -70, services: [] },
        ]),
      );
      expect(watcher.lastTransportActivityMs()!).toBeGreaterThan(atStart!);
      await watcher.stop();
      // Cleared on stop, so a restarted watcher is not judged on a stale clock.
      expect(watcher.lastTransportActivityMs()).toBeNull();
    });

    it('does not count an empty scan batch as liveness', async () => {
      const adapter = createBroadcastAdapter();
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter]);
      await watcher.start();
      const atStart = watcher.lastTransportActivityMs();
      await new Promise((r) => setTimeout(r, 5));
      mockClient._simulateMessage(`${PREFIX}/scan/results`, JSON.stringify([]));
      expect(watcher.lastTransportActivityMs()).toBe(atStart);
      await watcher.stop();
    });

    it('start subscribes with QoS 1 and pushes matched readings to queue', async () => {
      const adapter = createBroadcastAdapter();
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter]);

      await watcher.start();

      // Verify subscribeAsync was called with QoS 1 for scan results
      expect(mockClient.subscribeAsync).toHaveBeenCalledWith(`${PREFIX}/scan/results`, { qos: 1 });
      expect(mockClient.subscribeAsync).toHaveBeenCalledWith(`${PREFIX}/status`);

      // Simulate a scan result message
      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          {
            address: 'AA:BB:CC:DD:EE:FF',
            name: '',
            rssi: -50,
            services: [],
            manufacturer_id: 0xffff,
            manufacturer_data: mfrHex(7550),
          },
        ]),
      );

      const raw = await watcher.nextReading();
      expect(raw.reading.weight).toBe(75.5);
      expect(raw.adapter.name).toBe('BroadcastScale');
    });

    it('deduplicates readings within 30s window', async () => {
      const adapter = createBroadcastAdapter();
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter]);
      await watcher.start();

      const scanMsg = JSON.stringify([
        {
          address: 'AA:BB:CC:DD:EE:FF',
          name: '',
          rssi: -50,
          services: [],
          manufacturer_id: 0xffff,
          manufacturer_data: mfrHex(7550),
        },
      ]);

      // First message should be queued
      mockClient._simulateMessage(`${PREFIX}/scan/results`, scanMsg);
      const raw = await watcher.nextReading();
      expect(raw.reading.weight).toBe(75.5);

      // Second identical message should be deduped (not queued)
      mockClient._simulateMessage(`${PREFIX}/scan/results`, scanMsg);

      // Send a different weight — should NOT be deduped
      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          {
            address: 'AA:BB:CC:DD:EE:FF',
            name: '',
            rssi: -50,
            services: [],
            manufacturer_id: 0xffff,
            manufacturer_data: mfrHex(8000), // 80.0 kg — different weight
          },
        ]),
      );

      const raw2 = await watcher.nextReading();
      expect(raw2.reading.weight).toBe(80.0);
    });

    it('logs parse errors instead of swallowing', async () => {
      const adapter = createBroadcastAdapter();
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter]);
      await watcher.start();

      // Send invalid JSON
      mockClient._simulateMessage(`${PREFIX}/scan/results`, 'not-json');

      // Should not throw or crash — just log
      // Verify by sending a valid message after and confirming it's received
      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          {
            address: 'AA:BB:CC:DD:EE:FF',
            name: '',
            rssi: -50,
            services: [],
            manufacturer_id: 0xffff,
            manufacturer_data: mfrHex(7550),
          },
        ]),
      );

      const raw = await watcher.nextReading();
      expect(raw.reading.weight).toBe(75.5);
    });

    it('abort signal on nextReading()', async () => {
      const adapter = createBroadcastAdapter();
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter]);
      await watcher.start();

      const ac = new AbortController();
      const promise = watcher.nextReading(ac.signal);
      ac.abort();
      await expect(promise).rejects.toThrow();
    });

    it('updateConfig changes adapter matching', async () => {
      const adapter1 = createBroadcastAdapter('Scale1');
      const adapter2 = createBroadcastAdapter('Scale2');

      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter1]);
      await watcher.start();

      // Update to use adapter2
      watcher.updateConfig({ adapters: [adapter2] });

      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          {
            address: 'AA:BB:CC:DD:EE:FF',
            name: '',
            rssi: -50,
            services: [],
            manufacturer_id: 0xffff,
            manufacturer_data: mfrHex(7550),
          },
        ]),
      );

      const raw = await watcher.nextReading();
      expect(raw.adapter.name).toBe('Scale2');
    });

    it('guards against double-start', async () => {
      const adapter = createBroadcastAdapter();
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter]);

      await watcher.start();
      const callCount = mockClient.subscribeAsync.mock.calls.length;

      await watcher.start(); // should be a no-op
      expect(mockClient.subscribeAsync.mock.calls.length).toBe(callCount);
    });

    it('grace timer, complete-immediately: emits without arming the timer', async () => {
      const adapter = createPassiveAdapter('complete');
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter]);
      await watcher.start();

      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          {
            address: 'AA:BB:CC:DD:EE:FF',
            name: '',
            rssi: -50,
            services: [],
            service_data: [{ uuid: '0x181b', data: '0102030405' }],
          },
        ]),
      );

      const raw = await watcher.nextReading();
      expect(raw.adapter.name).toBe('PassiveScale');
      expect(raw.reading.impedance).toBe(500);
      expect(adapter.parseServiceData).toHaveBeenCalledTimes(1);
    });

    it('grace timer, partial-then-complete: complete frame cancels the timer', async () => {
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
      const adapter = createPassiveAdapter('partial-then-complete');
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter]);
      await watcher.start();

      const ad = JSON.stringify([
        {
          address: 'AA:BB:CC:DD:EE:FF',
          name: '',
          rssi: -50,
          services: [],
          service_data: [{ uuid: '0x181b', data: '0102030405' }],
        },
      ]);

      // Partial frame arms the timer
      mockClient._simulateMessage(`${PREFIX}/scan/results`, ad);
      const clearsAfterPartial = clearTimeoutSpy.mock.calls.length;
      // Complete frame within grace cancels and resolves
      mockClient._simulateMessage(`${PREFIX}/scan/results`, ad);

      const raw = await watcher.nextReading();
      expect(raw.reading.impedance).toBe(500);
      expect(adapter.parseServiceData).toHaveBeenCalledTimes(2);
      // Headline check: clearTimeout fired between the partial and the resolve.
      expect(clearTimeoutSpy.mock.calls.length).toBeGreaterThan(clearsAfterPartial);
      clearTimeoutSpy.mockRestore();
    });

    it('grace timer, partial-then-timeout: weight-only fallback after IMPEDANCE_GRACE_MS', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
      });
      try {
        const adapter = createPassiveAdapter('always-partial');
        const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter]);
        await watcher.start();

        mockClient._simulateMessage(
          `${PREFIX}/scan/results`,
          JSON.stringify([
            {
              address: 'AA:BB:CC:DD:EE:FF',
              name: '',
              rssi: -50,
              services: [],
              service_data: [{ uuid: '0x181b', data: '0102030405' }],
            },
          ]),
        );

        const { IMPEDANCE_GRACE_MS } = await import('../../src/ble/types.js');
        await vi.advanceTimersByTimeAsync(IMPEDANCE_GRACE_MS + 100);

        const raw = await watcher.nextReading();
        expect(raw.reading.weight).toBe(70.0);
        expect(raw.reading.impedance).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('filters by targetMac', async () => {
      const adapter = createBroadcastAdapter();
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter], 'AA:BB:CC:DD:EE:FF');
      await watcher.start();

      // Send a result with wrong MAC — should not match
      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          {
            address: '11:22:33:44:55:66',
            name: '',
            rssi: -50,
            services: [],
            manufacturer_id: 0xffff,
            manufacturer_data: mfrHex(6000),
          },
        ]),
      );

      // Send a result with correct MAC — should match
      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          {
            address: 'AA:BB:CC:DD:EE:FF',
            name: '',
            rssi: -50,
            services: [],
            manufacturer_id: 0xffff,
            manufacturer_data: mfrHex(7550),
          },
        ]),
      );

      const raw = await watcher.nextReading();
      expect(raw.reading.weight).toBe(75.5);
    });

    it('seeds ESP32 known-scale set with the configured scale_mac on start (#231)', async () => {
      const adapter = createGattAdapter();
      const watcher = new ReadingWatcher(
        MQTT_PROXY_CONFIG,
        [adapter],
        'ff:03:00:53:d6:4d',
        PROFILE,
      );
      await watcher.start();

      const configCalls = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: unknown[]) => c[0] === `${PREFIX}/config`,
      );
      expect(configCalls).toHaveLength(1);
      const payload = JSON.parse(configCalls[0][1] as string);
      // MAC is uppercased to match the ESP32 raw-buffer comparison format.
      expect(payload.scales).toContain('FF:03:00:53:D6:4D');
      // A GATT scale stays eligible for the autonomous connect it was seeded for.
      expect(payload).not.toHaveProperty('passive');
      expect(payload).not.toHaveProperty('autoConnect');
    });

    it('seeds a forced Mi Scale 2 as advertisement-only from the start (#422)', async () => {
      const forced = applyForcedAdapter(realAdapters, 'Xiaomi Mi Scale 2');
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, forced, 'b4:56:5d:81:b8:bf', PROFILE);
      await watcher.start();

      const configCalls = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: unknown[]) => c[0] === `${PREFIX}/config`,
      );
      expect(configCalls).toHaveLength(1);
      expect(JSON.parse(configCalls[0][1] as string)).toMatchObject({
        scales: ['B4:56:5D:81:B8:BF'],
        passive: ['B4:56:5D:81:B8:BF'],
        autoConnect: false,
      });
      await watcher.stop();
    });

    it('a broadcast reading from a passive adapter registers its MAC as passive (#422)', async () => {
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [createPassiveAdapter('complete')]);
      await watcher.start();
      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          {
            address: 'AA:BB:CC:DD:EE:FF',
            name: '',
            rssi: -50,
            services: [],
            service_data: [{ uuid: '0x181b', data: '0102030405' }],
          },
        ]),
      );
      await watcher.nextReading();
      await new Promise((r) => setTimeout(r, 10));

      const configCalls = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: unknown[]) => c[0] === `${PREFIX}/config`,
      );
      expect(JSON.parse(configCalls.at(-1)![1] as string)).toMatchObject({
        scales: ['AA:BB:CC:DD:EE:FF'],
        passive: ['AA:BB:CC:DD:EE:FF'],
        autoConnect: false,
      });
      await watcher.stop();
    });

    // A Silvergear AAA006 seeded from scale_mac: the real adapter list is not all
    // passive, so the seed leaves the flag off and the ESP32 auto-connects on
    // sight. The scale refuses connections, and the paused scan missed its
    // settled frame, so no complete reading ever marked it passive.
    it('marks a seeded scale passive on its first advertisement, before any reading', async () => {
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, realAdapters, 'A0:91:54:A4:C9:0C');
      await watcher.start();
      const configs = () =>
        (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls
          .filter((c: unknown[]) => c[0] === `${PREFIX}/config`)
          .map((c: unknown[]) => JSON.parse(c[1] as string) as Record<string, unknown>);
      expect(configs().at(-1)).not.toHaveProperty('passive');

      // The idle (0 kg) frame: a 'wait' decision, nothing to read yet.
      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          {
            address: 'A0:91:54:A4:C9:0C',
            name: 'AAA006',
            rssi: -60,
            services: ['ffb0'],
            manufacturer_id: 0xa0ac,
            manufacturer_data: '0cc9a45491a0a0c8a0a00db5',
          },
        ]),
      );
      await new Promise((r) => setTimeout(r, 10));

      expect(configs().at(-1)).toMatchObject({
        scales: ['A0:91:54:A4:C9:0C'],
        passive: ['A0:91:54:A4:C9:0C'],
        autoConnect: false,
      });
      await watcher.stop();
    });

    it('does not register an unknown broadcast scale before it produces a reading', async () => {
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, realAdapters);
      await watcher.start();
      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          {
            address: 'A0:91:54:A4:C9:0C',
            name: 'AAA006',
            rssi: -60,
            services: ['ffb0'],
            manufacturer_id: 0xa0ac,
            manufacturer_data: '0cc9a45491a0a0c8a0a00db5',
          },
        ]),
      );
      await new Promise((r) => setTimeout(r, 10));

      const configCalls = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: unknown[]) => c[0] === `${PREFIX}/config`,
      );
      expect(configCalls).toHaveLength(0);
      await watcher.stop();
    });

    it('does not seed config when no scale_mac is configured', async () => {
      const adapter = createGattAdapter();
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter]);
      await watcher.start();

      const configCalls = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: unknown[]) => c[0] === `${PREFIX}/config`,
      );
      expect(configCalls).toHaveLength(0);
    });
  });

  describe('a stable Mi Scale 2 frame of 10 kg or less (#526)', () => {
    const entry = (hex: string) => ({
      address: 'AA:BB:CC:DD:EE:FF',
      name: '',
      rssi: -50,
      services: [],
      service_data: [{ uuid: '181b', data: hex }],
    });

    it('does not replace the weigh-in the watcher holds', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
      });
      try {
        const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [new MiScale2Adapter()]);
        await watcher.start();

        for (const hex of [MI2_WEIGH_IN, MI2_LIGHT_STABLE]) {
          mockClient._simulateMessage(`${PREFIX}/scan/results`, JSON.stringify([entry(hex)]));
        }
        const { IMPEDANCE_GRACE_MS } = await import('../../src/ble/types.js');
        await vi.advanceTimersByTimeAsync(IMPEDANCE_GRACE_MS + 100);

        const raw = await watcher.nextReading();
        expect(raw.reading).toEqual({ weight: 97.8, impedance: 0 });
      } finally {
        vi.useRealTimers();
      }
    });

    it('is not a reading for the single-shot scan, which connects to nothing', async () => {
      wireBroadcastFlow([entry(MI2_LIGHT_STABLE)]);

      await expect(
        scanAndReadRaw({
          adapters: [new MiScale2Adapter()],
          profile: PROFILE,
          mqttProxy: MQTT_PROXY_CONFIG,
        }),
      ).rejects.toThrow();
      const connects = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: unknown[]) => c[0] === `${PREFIX}/connect`,
      );
      expect(connects).toHaveLength(0);
    });
  });

  describe('GATT proxy', () => {
    /** Wire GATT flow: online → scan (GATT device) → connected → notification.
     *  Connected response is triggered by publishAsync(connect), not subscribeAsync,
     *  because mqttGattConnect sets up the handler AFTER subscribing but BEFORE publishing. */
    function wireGattFlow(opts?: { skipNotify?: boolean; addrType?: number }) {
      mockClient.subscribeAsync = vi.fn(async (topic: string) => {
        if (topic === `${PREFIX}/status`) {
          queueMicrotask(() => mockClient._simulateMessage(`${PREFIX}/status`, 'online'));
        }
        if (topic === `${PREFIX}/scan/results`) {
          queueMicrotask(() =>
            mockClient._simulateMessage(
              `${PREFIX}/scan/results`,
              JSON.stringify([
                {
                  address: 'AA:BB:CC:DD:EE:FF',
                  name: 'GattScale',
                  rssi: -50,
                  services: [],
                  addr_type: opts?.addrType ?? 1,
                },
              ]),
            ),
          );
        }
        return [];
      });

      const origPublish = mockClient.publishAsync;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/connect`) {
          queueMicrotask(() =>
            mockClient._simulateMessage(
              `${PREFIX}/connected`,
              JSON.stringify({
                chars: [
                  { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
                  { uuid: GATT_WRITE_UUID, properties: ['write'] },
                ],
              }),
            ),
          );
        }
        if (topic === `${PREFIX}/write/${GATT_WRITE_UUID}` && !opts?.skipNotify) {
          queueMicrotask(() => {
            const buf = Buffer.alloc(4);
            buf.writeUInt16LE(7550, 0);
            buf.writeUInt16LE(500, 2);
            mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, buf);
          });
        }
        return origPublish(topic, payload);
      });
    }

    it('sends addr_type from scan result in connect payload', async () => {
      const adapter = createGattAdapter();
      wireGattFlow();

      await scanAndReadRaw({
        adapters: [adapter],
        profile: PROFILE,
        mqttProxy: MQTT_PROXY_CONFIG,
      });

      const connectCalls = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: unknown[]) => c[0] === `${PREFIX}/connect`,
      );
      expect(JSON.parse(connectCalls[0][1] as string).addr_type).toBe(1);
    });

    // B-18: the single-shot read had no deadline of its own. An ESP32 that drops
    // off Wi-Fi mid-session sends no `disconnected`, so only the 15 min poll
    // cycle cap ended the run, and that one abandons rather than cleans up.
    it('ends a single-shot GATT read the scale never answers, and disconnects', async () => {
      vi.useFakeTimers();
      try {
        wireGattFlow({ skipNotify: true });
        let outcome: unknown = 'pending';
        void scanAndReadRaw({
          adapters: [createGattAdapter()],
          profile: PROFILE,
          mqttProxy: MQTT_PROXY_CONFIG,
          readingTimeoutMs: 5_000,
        }).then(
          () => (outcome = 'resolved'),
          (err: Error) => (outcome = err.message),
        );

        await vi.advanceTimersByTimeAsync(10_000);
        expect(outcome).toMatch(/Timed out waiting for a complete scale reading/);
        const disconnects = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
          (c: unknown[]) => c[0] === `${PREFIX}/disconnect`,
        );
        expect(disconnects).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('always disconnects after GATT reading (even on error)', async () => {
      const adapter = createGattAdapter();

      mockClient.subscribeAsync = vi.fn(async (topic: string) => {
        if (topic === `${PREFIX}/status`) {
          queueMicrotask(() => mockClient._simulateMessage(`${PREFIX}/status`, 'online'));
        }
        if (topic === `${PREFIX}/scan/results`) {
          queueMicrotask(() =>
            mockClient._simulateMessage(
              `${PREFIX}/scan/results`,
              JSON.stringify([
                { address: 'AA:BB:CC:DD:EE:FF', name: 'GattScale', rssi: -50, services: [] },
              ]),
            ),
          );
        }
        return [];
      });

      const origPublish = mockClient.publishAsync;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/connect`) {
          queueMicrotask(() =>
            mockClient._simulateMessage(
              `${PREFIX}/connected`,
              JSON.stringify({ chars: [{ uuid: GATT_NOTIFY_UUID, properties: ['notify'] }] }),
            ),
          );
          // After connect, simulate unexpected BLE disconnected event → error path
          setTimeout(() => mockClient._simulateMessage(`${PREFIX}/disconnected`, ''), 50);
        }
        return origPublish(topic, payload);
      });

      await expect(
        scanAndReadRaw({
          adapters: [adapter],
          profile: PROFILE,
          mqttProxy: MQTT_PROXY_CONFIG,
        }),
      ).rejects.toThrow();

      // Should still have sent disconnect
      const disconnectCalls = (
        mockClient.publishAsync as ReturnType<typeof vi.fn>
      ).mock.calls.filter((c: unknown[]) => c[0] === `${PREFIX}/disconnect`);
      expect(disconnectCalls).toHaveLength(1);
    });

    it('ReadingWatcher handles GATT scale via handleGattReading', async () => {
      const adapter = createGattAdapter();
      const config = { ...MQTT_PROXY_CONFIG, auto_connect: false };
      const watcher = new ReadingWatcher(config, [adapter], undefined, PROFILE);
      await watcher.start();

      // The watcher's message handler calls handleGattReading which uses
      // publishAsync to send the connect command. Wire up publish-based responses.
      const origPublish = mockClient.publishAsync;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/connect`) {
          queueMicrotask(() =>
            mockClient._simulateMessage(
              `${PREFIX}/connected`,
              JSON.stringify({
                chars: [
                  { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
                  { uuid: GATT_WRITE_UUID, properties: ['write'] },
                ],
              }),
            ),
          );
        }
        if (topic === `${PREFIX}/write/${GATT_WRITE_UUID}`) {
          queueMicrotask(() => {
            const buf = Buffer.alloc(4);
            buf.writeUInt16LE(8000, 0); // 80.00 kg
            buf.writeUInt16LE(450, 2); // impedance 450
            mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, buf);
          });
        }
        return origPublish(topic, payload);
      });

      // Simulate scan result with no broadcast data → triggers GATT fallback
      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          {
            address: 'AA:BB:CC:DD:EE:FF',
            name: 'GattScale',
            rssi: -50,
            services: [],
            addr_type: 0,
          },
        ]),
      );

      const raw = await watcher.nextReading();
      expect(raw.reading.weight).toBe(80.0);
      expect(raw.reading.impedance).toBe(450);
      expect(raw.adapter.name).toBe('GattScale');
    });

    it('rejects with ESP32 error instead of timeout when connect fails', async () => {
      const adapter = createGattAdapter();

      mockClient.subscribeAsync = vi.fn(async (topic: string) => {
        if (topic === `${PREFIX}/status`) {
          queueMicrotask(() => mockClient._simulateMessage(`${PREFIX}/status`, 'online'));
        }
        if (topic === `${PREFIX}/scan/results`) {
          queueMicrotask(() =>
            mockClient._simulateMessage(
              `${PREFIX}/scan/results`,
              JSON.stringify([
                {
                  address: 'AA:BB:CC:DD:EE:FF',
                  name: 'GattScale',
                  rssi: -50,
                  services: [],
                  addr_type: 0,
                },
              ]),
            ),
          );
        }
        return [];
      });

      const origPublish = mockClient.publishAsync;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/connect`) {
          // Simulate ESP32 failing to connect — publishes error instead of connected
          queueMicrotask(() =>
            mockClient._simulateMessage(`${PREFIX}/error`, 'Connection failed: device not found'),
          );
        }
        return origPublish(topic, payload);
      });

      await expect(
        scanAndReadRaw({
          adapters: [adapter],
          profile: PROFILE,
          mqttProxy: MQTT_PROXY_CONFIG,
        }),
      ).rejects.toThrow('ESP32 error: Connection failed: device not found');
    });

    // Firmware now publishes `error` as JSON with the operation and address it
    // belongs to. The topic is shared, so an error from an unrelated scan or
    // another device must not fail this connect, and the message must be
    // shown as text, not as a JSON blob.
    it('rejects only on a structured connect error for this address', async () => {
      const adapter = createGattAdapter();

      mockClient.subscribeAsync = vi.fn(async (topic: string) => {
        if (topic === `${PREFIX}/status`) {
          queueMicrotask(() => mockClient._simulateMessage(`${PREFIX}/status`, 'online'));
        }
        if (topic === `${PREFIX}/scan/results`) {
          queueMicrotask(() =>
            mockClient._simulateMessage(
              `${PREFIX}/scan/results`,
              JSON.stringify([
                {
                  address: 'AA:BB:CC:DD:EE:FF',
                  name: 'GattScale',
                  rssi: -50,
                  services: [],
                  addr_type: 0,
                },
              ]),
            ),
          );
        }
        return [];
      });

      const origPublish = mockClient.publishAsync;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/connect`) {
          queueMicrotask(() => {
            mockClient._simulateMessage(
              `${PREFIX}/error`,
              JSON.stringify({ op: 'scan', message: 'scan restart failed' }),
            );
            mockClient._simulateMessage(
              `${PREFIX}/error`,
              JSON.stringify({
                op: 'connect',
                message: 'other device',
                address: '11:22:33:44:55:66',
              }),
            );
            mockClient._simulateMessage(
              `${PREFIX}/error`,
              JSON.stringify({
                op: 'connect',
                message: 'device not found',
                address: 'aa:bb:cc:dd:ee:ff',
              }),
            );
          });
        }
        return origPublish(topic, payload);
      });

      await expect(
        scanAndReadRaw({
          adapters: [adapter],
          profile: PROFILE,
          mqttProxy: MQTT_PROXY_CONFIG,
        }),
      ).rejects.toThrow(/^ESP32 error: device not found$/);
    });

    it('broadcast scales still work unchanged (no regression)', async () => {
      const broadcastAdapter = createBroadcastAdapter();
      const gattAdapter = createGattAdapter();

      wireBroadcastFlow([
        {
          address: 'AA:BB:CC:DD:EE:FF',
          name: '',
          rssi: -50,
          services: [],
          manufacturer_id: 0xffff,
          manufacturer_data: mfrHex(7550),
        },
      ]);

      const result = await scanAndReadRaw({
        adapters: [broadcastAdapter, gattAdapter],
        profile: PROFILE,
        mqttProxy: MQTT_PROXY_CONFIG,
      });

      // Should use broadcast path, not GATT
      expect(result.reading.weight).toBe(75.5);
      expect(result.adapter.name).toBe('BroadcastScale');

      // No connect command should have been published
      const connectCalls = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: unknown[]) => c[0] === `${PREFIX}/connect`,
      );
      expect(connectCalls).toHaveLength(0);
    });

    it('ReadingWatcher GATT-connects a dual-mode scale with no broadcast data (#201)', async () => {
      // Continuous-mode regression: the QN-Scale appears in a scan batch with a
      // name but no manufacturer data. The watcher must open a GATT connection
      // instead of silently skipping it because the adapter declares parseBroadcast.
      const adapter = createDualModeAdapter();
      const config = { ...MQTT_PROXY_CONFIG, auto_connect: false };
      const watcher = new ReadingWatcher(config, [adapter], undefined, PROFILE);
      await watcher.start();

      const origPublish = mockClient.publishAsync;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/connect`) {
          queueMicrotask(() =>
            mockClient._simulateMessage(
              `${PREFIX}/connected`,
              JSON.stringify({
                chars: [
                  { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
                  { uuid: GATT_WRITE_UUID, properties: ['write'] },
                ],
              }),
            ),
          );
        }
        if (topic === `${PREFIX}/write/${GATT_WRITE_UUID}`) {
          queueMicrotask(() => {
            const buf = Buffer.alloc(4);
            buf.writeUInt16LE(8000, 0); // 80.00 kg
            buf.writeUInt16LE(450, 2); // impedance 450
            mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, buf);
          });
        }
        return origPublish(topic, payload);
      });

      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          {
            address: 'AA:BB:CC:DD:EE:FF',
            name: 'DualScale',
            rssi: -80,
            services: ['ffe0'],
            addr_type: 0,
          },
        ]),
      );

      const raw = await watcher.nextReading();
      expect(raw.reading.weight).toBe(80.0);
      expect(raw.reading.impedance).toBe(450);

      const connectCalls = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: unknown[]) => c[0] === `${PREFIX}/connect`,
      );
      expect(connectCalls).toHaveLength(1);
    });

    it('ReadingWatcher retries GATT after a failed connect (#201)', async () => {
      // Regression: a failed mqttGattConnect must clear gattInProgress so the
      // next scan batch can retry. Before the fix, the flag leaked `true` and
      // every later GATT attempt was skipped until the 90s stale-reset.
      const adapter = createDualModeAdapter();
      const config = { ...MQTT_PROXY_CONFIG, auto_connect: false };
      const watcher = new ReadingWatcher(config, [adapter], undefined, PROFILE);
      await watcher.start();

      let connectCount = 0;
      const origPublish = mockClient.publishAsync;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/connect`) {
          connectCount++;
          if (connectCount === 1) {
            // First attempt: ESP32 reports a connect failure.
            queueMicrotask(() => mockClient._simulateMessage(`${PREFIX}/error`, 'connect failed'));
          } else {
            // Second attempt: succeeds.
            queueMicrotask(() =>
              mockClient._simulateMessage(
                `${PREFIX}/connected`,
                JSON.stringify({
                  chars: [
                    { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
                    { uuid: GATT_WRITE_UUID, properties: ['write'] },
                  ],
                }),
              ),
            );
          }
        }
        if (topic === `${PREFIX}/write/${GATT_WRITE_UUID}`) {
          queueMicrotask(() => {
            const buf = Buffer.alloc(4);
            buf.writeUInt16LE(8000, 0); // 80.00 kg
            buf.writeUInt16LE(450, 2); // impedance 450
            mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, buf);
          });
        }
        return origPublish(topic, payload);
      });

      const scanMsg = JSON.stringify([
        {
          address: 'AA:BB:CC:DD:EE:FF',
          name: 'DualScale',
          rssi: -80,
          services: ['ffe0'],
          addr_type: 0,
        },
      ]);

      // First batch → GATT connect #1 fails.
      mockClient._simulateMessage(`${PREFIX}/scan/results`, scanMsg);
      // Let the failure settle so gattInProgress is reset.
      await new Promise((r) => setTimeout(r, 50));
      // Second batch → GATT connect #2 must be attempted (not skipped).
      mockClient._simulateMessage(`${PREFIX}/scan/results`, scanMsg);

      const raw = await watcher.nextReading();
      expect(raw.reading.weight).toBe(80.0);
      expect(connectCount).toBe(2);
    });

    it('surfaces a placeholder when the ESP32 error payload is empty (#201)', async () => {
      const adapter = createGattAdapter();

      mockClient.subscribeAsync = vi.fn(async (topic: string) => {
        if (topic === `${PREFIX}/status`) {
          queueMicrotask(() => mockClient._simulateMessage(`${PREFIX}/status`, 'online'));
        }
        if (topic === `${PREFIX}/scan/results`) {
          queueMicrotask(() =>
            mockClient._simulateMessage(
              `${PREFIX}/scan/results`,
              JSON.stringify([
                { address: 'AA:BB:CC:DD:EE:FF', name: 'GattScale', rssi: -50, services: [] },
              ]),
            ),
          );
        }
        return [];
      });

      const origPublish = mockClient.publishAsync;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/connect`) {
          // ESP32 reports an error with an empty payload (old firmware / a
          // MicroPython exception whose str() is empty).
          queueMicrotask(() => mockClient._simulateMessage(`${PREFIX}/error`, ''));
        }
        return origPublish(topic, payload);
      });

      await expect(
        scanAndReadRaw({
          adapters: [adapter],
          profile: PROFILE,
          mqttProxy: MQTT_PROXY_CONFIG,
        }),
      ).rejects.toThrow('ESP32 error: (no detail)');
    });

    it('ReadingWatcher handles autonomous GATT connect from ESP32 (#201)', async () => {
      const adapter = createGattAdapter();
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter], undefined, PROFILE);
      await watcher.start();

      // Simulate the write response: when the host writes the unlock command,
      // the scale sends a notification with weight+impedance.
      const origPublish = mockClient.publishAsync;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/write/${GATT_WRITE_UUID}`) {
          queueMicrotask(() => {
            const buf = Buffer.alloc(4);
            buf.writeUInt16LE(9000, 0); // 90.00 kg
            buf.writeUInt16LE(520, 2); // impedance 520
            mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, buf);
          });
        }
        return origPublish(topic, payload);
      });

      // ESP32 autonomously connected and publishes the connected payload
      mockClient._simulateMessage(
        `${PREFIX}/connected`,
        JSON.stringify({
          autonomous: true,
          address: 'AA:BB:CC:DD:EE:FF',
          chars: [
            { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
            { uuid: GATT_WRITE_UUID, properties: ['write'] },
          ],
        }),
      );

      const raw = await watcher.nextReading();
      expect(raw.reading.weight).toBe(90.0);
      expect(raw.reading.impedance).toBe(520);
      expect(raw.adapter.name).toBe('GattScale');

      // No connect command should have been published (ESP32 did it autonomously)
      const connectCalls = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: unknown[]) => c[0] === `${PREFIX}/connect`,
      );
      expect(connectCalls).toHaveLength(0);
    });

    // #408 guard: with no cached advertisement the autonomous connect falls back
    // to the highest-priority adapter whose notify char the device exposes.
    // The A&D UC-352BLE GATT layout (HEADS-project/ThingML-BLE discovery dump,
    // every handle the capture in oliexdev/openScale#1505 touches matches) exposes
    // 0x2A9D, which Renpho ES-WBE28 and the A&D adapter both declare; the
    // ES-WBE28 must keep winning there, as it did before the A&D adapter.
    it('keeps the notify-char fallback on Renpho ES-WBE28 for a nameless WSS device (#408)', async () => {
      const infoSpy = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      vi.spyOn(bleLog, 'error').mockImplementation(() => {});
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [...realAdapters], undefined, PROFILE);
      await watcher.start();

      const chars = [
        0x2a00, 0x2a01, 0x2a02, 0x2a03, 0x2a04, 0x2a05, 0x2a9d, 0x2a9e, 0x2a08, 0x2a29, 0x2a24,
        0x2a25, 0x2a27, 0x2a26, 0x2a28, 0x2a23, 0x2a2a, 0x2a19,
      ]
        .map((c) => `0000${c.toString(16).padStart(4, '0')}00001000800000805f9b34fb`)
        .concat('233bf0015a341b6d975c000d5690abe4')
        .map((uuid) => ({
          uuid,
          properties: uuid.startsWith('00002a9d') ? ['indicate'] : ['read'],
        }));
      mockClient._simulateMessage(
        `${PREFIX}/connected`,
        JSON.stringify({ autonomous: true, address: '5C:31:3E:01:16:6D', chars }),
      );
      await new Promise((r) => setTimeout(r, 50));

      const picked = infoSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.startsWith('Autonomous GATT connect from ESP32:'));
      expect(picked).toEqual([
        'Autonomous GATT connect from ESP32: Renpho ES-WBE28 (5C:31:3E:01:16:6D)',
      ]);
      await watcher.stop();
    });

    // #507: the nameless Renpho A-R003 connected with no cached advertisement.
    // Its 0xFFF2 without 0xFFF4 is Inlife's claim; the family characteristics
    // and the QN pair give it to the QN adapter (#569).
    it('picks QN Scale for the nameless A-R003 on an autonomous connect (#507, #569)', async () => {
      const infoSpy = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      vi.spyOn(bleLog, 'error').mockImplementation(() => {});
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [...realAdapters], undefined, PROFILE);
      await watcher.start();

      mockClient._simulateMessage(
        `${PREFIX}/connected`,
        JSON.stringify({ autonomous: true, address: AR003_ADDRESS, chars: ar003MqttChars() }),
      );
      await new Promise((r) => setTimeout(r, 50));

      const picked = infoSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.startsWith('Autonomous GATT connect from ESP32:'));
      expect(picked).toEqual([`Autonomous GATT connect from ESP32: QN Scale (${AR003_ADDRESS})`]);
      await watcher.stop();
    });

    it('autonomous session survives a weigh-in that starts near the old fixed deadline', async () => {
      vi.useFakeTimers();
      try {
        const adapter = createGattAdapter();
        const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter], undefined, PROFILE);
        await watcher.start();

        mockClient._simulateMessage(
          `${PREFIX}/connected`,
          JSON.stringify({
            autonomous: true,
            address: 'AA:BB:CC:DD:EE:FF',
            chars: [
              { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
              { uuid: GATT_WRITE_UUID, properties: ['write'] },
            ],
          }),
        );
        const pending = watcher.nextReading();

        // The scale is connected but idle for 55 s, then streams a frame the
        // adapter rejects (an unstable weight), exactly what a QN scale does
        // while the weight settles before its silent impedance phase.
        await vi.advanceTimersByTimeAsync(55_000);
        mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, Buffer.from([0x10]));
        expect(adapter.parseNotification).toHaveLastReturnedWith(null);

        // 61 s after connect: the old fixed deadline has passed, the session is still up.
        await vi.advanceTimersByTimeAsync(6_000);
        const disconnects = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
          (c: unknown[]) => c[0] === `${PREFIX}/disconnect`,
        );
        expect(disconnects).toHaveLength(0);

        const buf = Buffer.alloc(4);
        buf.writeUInt16LE(9030, 0);
        buf.writeUInt16LE(500, 2);
        mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, buf);
        const raw = await pending;
        expect(raw.reading.weight).toBe(90.3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('ends a session that streams rejected frames at the absolute cap so the ESP32 is released', async () => {
      vi.useFakeTimers();
      try {
        const adapter = createGattAdapter();
        const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter], undefined, PROFILE);
        await watcher.start();

        mockClient._simulateMessage(
          `${PREFIX}/connected`,
          JSON.stringify({
            autonomous: true,
            address: 'AA:BB:CC:DD:EE:FF',
            chars: [
              { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
              { uuid: GATT_WRITE_UUID, properties: ['write'] },
            ],
          }),
        );
        void watcher.nextReading();

        // A frame the adapter rejects arrives every 30 s, so the 60 s idle
        // timer never fires and only the absolute cap can end the session.
        for (let elapsed = 0; elapsed < 90_000; elapsed += 30_000) {
          await vi.advanceTimersByTimeAsync(30_000);
          mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, Buffer.from([0x10]));
          expect(adapter.parseNotification).toHaveLastReturnedWith(null);
        }

        // Just past 90 s the cap has fired and the teardown released the proxy.
        await vi.advanceTimersByTimeAsync(1_000);
        const disconnects = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
          (c: unknown[]) => c[0] === `${PREFIX}/disconnect`,
        );
        expect(disconnects).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('releases the ESP32 on the idle timeout when the scale only answers with status frames (#474)', async () => {
      vi.useFakeTimers();
      try {
        // A Yunmai after a weigh-in answers every unlock with a 5-byte 0x05
        // frame and sends nothing else. The parser here would take 5 bytes as
        // a weight, so it is stubbed out; only the hook decides (D070).
        const adapter = {
          ...createGattAdapter(),
          parseNotification: vi.fn((): ScaleReading | null => null),
          isStatusFrame: (_c: string, d: Buffer) => d.length === 5 && d[3] === 0x05,
        } as ScaleAdapter;
        const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter], undefined, PROFILE);
        await watcher.start();

        mockClient._simulateMessage(
          `${PREFIX}/connected`,
          JSON.stringify({
            autonomous: true,
            address: 'AA:BB:CC:DD:EE:FF',
            chars: [
              { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
              { uuid: GATT_WRITE_UUID, properties: ['write'] },
            ],
          }),
        );
        void watcher.nextReading();

        for (let elapsed = 0; elapsed < 60_000; elapsed += 5_000) {
          await vi.advanceTimersByTimeAsync(5_000);
          mockClient._simulateMessage(
            `${PREFIX}/notify/${GATT_NOTIFY_UUID}`,
            M1690_PROTOCOL_VERSION_REPLY,
          );
        }

        // 61 s after connect: the idle timeout, not the 90 s cap, has released it.
        await vi.advanceTimersByTimeAsync(1_000);
        const disconnects = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
          (c: unknown[]) => c[0] === `${PREFIX}/disconnect`,
        );
        expect(disconnects).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    // B-15: both watcher GATT paths passed `undefined` for scaleAuth, so an
    // adapter that authenticates in onConnected (the Beurer consent PIN) saw no
    // PIN on this transport and told the user to set one they had already set.
    describe('scaleAuth reaches the adapter on both watcher GATT paths (B-15)', () => {
      const AUTH = { pin: 1234 };

      function authCapturingAdapter(): { adapter: ScaleAdapter; seen: unknown[] } {
        const seen: unknown[] = [];
        const adapter = createGattAdapter();
        adapter.onConnected = vi.fn(async (ctx) => {
          seen.push(ctx.scaleAuth);
          await ctx.write(GATT_WRITE_UUID, [0xa5, 0x01]);
        });
        return { adapter, seen };
      }

      function answerWritesWithReading(): void {
        const origPublish = mockClient.publishAsync;
        mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
          if (topic === `${PREFIX}/connect`) {
            queueMicrotask(() =>
              mockClient._simulateMessage(
                `${PREFIX}/connected`,
                JSON.stringify({
                  chars: [
                    { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
                    { uuid: GATT_WRITE_UUID, properties: ['write'] },
                  ],
                }),
              ),
            );
          }
          if (topic === `${PREFIX}/write/${GATT_WRITE_UUID}`) {
            queueMicrotask(() => {
              const buf = Buffer.alloc(4);
              buf.writeUInt16LE(8000, 0);
              buf.writeUInt16LE(450, 2);
              mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, buf);
            });
          }
          return origPublish(topic, payload);
        });
      }

      it('autonomous connect, with the auth given at construction', async () => {
        const { adapter, seen } = authCapturingAdapter();
        const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter], undefined, PROFILE, AUTH);
        await watcher.start();
        answerWritesWithReading();
        mockClient._simulateMessage(
          `${PREFIX}/connected`,
          JSON.stringify({
            autonomous: true,
            address: 'AA:BB:CC:DD:EE:FF',
            chars: [
              { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
              { uuid: GATT_WRITE_UUID, properties: ['write'] },
            ],
          }),
        );
        await watcher.nextReading();
        expect(seen).toEqual([AUTH]);
      });

      it('host-initiated connect, with the auth from a config reload', async () => {
        const { adapter, seen } = authCapturingAdapter();
        const config = { ...MQTT_PROXY_CONFIG, auto_connect: false };
        const watcher = new ReadingWatcher(config, [adapter], undefined, PROFILE);
        watcher.updateConfig({ adapters: [adapter], profile: PROFILE, scaleAuth: AUTH });
        await watcher.start();
        answerWritesWithReading();
        mockClient._simulateMessage(
          `${PREFIX}/scan/results`,
          JSON.stringify([
            { address: 'AA:BB:CC:DD:EE:FF', name: 'GattScale', rssi: -50, services: [] },
          ]),
        );
        await watcher.nextReading();
        expect(seen).toEqual([AUTH]);
      });
    });

    // #331: the processor moves last_known_weight after every export and QN /
    // R-MSC04 write it to the scale. A profile captured at startup kept the
    // scale on the startup anchor for as long as the process ran.
    describe('the user profile is resolved per GATT session on both watcher paths (#331)', () => {
      function anchorCapturingAdapter(): { adapter: ScaleAdapter; anchors: unknown[] } {
        const anchors: unknown[] = [];
        const adapter = createGattAdapter();
        adapter.onConnected = vi.fn(async (ctx) => {
          anchors.push(ctx.profile.lastKnownWeight);
          await ctx.write(GATT_WRITE_UUID, [0xa5, 0x01]);
        });
        return { adapter, anchors };
      }

      function profileSource(): () => UserProfile {
        const weights = [70, 72.5];
        return () => ({ ...PROFILE, lastKnownWeight: weights.shift() });
      }

      // A different weight per session, so the watcher's 30 s dedup keeps both.
      function answerWritesWithReadings(): void {
        let centikg = 8000;
        const origPublish = mockClient.publishAsync;
        mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
          if (topic === `${PREFIX}/connect`) {
            queueMicrotask(() =>
              mockClient._simulateMessage(
                `${PREFIX}/connected`,
                JSON.stringify({
                  chars: [
                    { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
                    { uuid: GATT_WRITE_UUID, properties: ['write'] },
                  ],
                }),
              ),
            );
          }
          if (topic === `${PREFIX}/write/${GATT_WRITE_UUID}`) {
            const w = centikg;
            centikg += 100;
            queueMicrotask(() => {
              const buf = Buffer.alloc(4);
              buf.writeUInt16LE(w, 0);
              buf.writeUInt16LE(450, 2);
              mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, buf);
            });
          }
          return origPublish(topic, payload);
        });
      }

      const autonomousConnect = (): void =>
        mockClient._simulateMessage(
          `${PREFIX}/connected`,
          JSON.stringify({
            autonomous: true,
            address: 'AA:BB:CC:DD:EE:FF',
            chars: [
              { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
              { uuid: GATT_WRITE_UUID, properties: ['write'] },
            ],
          }),
        );

      it('autonomous connect', async () => {
        const { adapter, anchors } = anchorCapturingAdapter();
        const watcher = new ReadingWatcher(
          MQTT_PROXY_CONFIG,
          [adapter],
          undefined,
          profileSource(),
        );
        await watcher.start();
        answerWritesWithReadings();
        autonomousConnect();
        await watcher.nextReading();
        autonomousConnect();
        await watcher.nextReading();
        expect(anchors).toEqual([70, 72.5]);
      });

      it('host-initiated connect', async () => {
        const { adapter, anchors } = anchorCapturingAdapter();
        const config = { ...MQTT_PROXY_CONFIG, auto_connect: false };
        const watcher = new ReadingWatcher(config, [adapter], undefined, profileSource());
        await watcher.start();
        answerWritesWithReadings();
        const scan = (): void =>
          mockClient._simulateMessage(
            `${PREFIX}/scan/results`,
            JSON.stringify([
              { address: 'AA:BB:CC:DD:EE:FF', name: 'GattScale', rssi: -50, services: [] },
            ]),
          );
        scan();
        await watcher.nextReading();
        scan();
        await watcher.nextReading();
        expect(anchors).toEqual([70, 72.5]);
      });
    });

    it('ReadingWatcher ignores autonomous connect when no adapter matches', async () => {
      // Adapter only matches by name 'GattScale', but the autonomous connect
      // comes from a different device with no name info.
      const adapter = createGattAdapter();
      // Override matches to never match
      (adapter.matches as ReturnType<typeof vi.fn>).mockReturnValue(false);
      // Override charNotifyUuid to a UUID that won't match
      (adapter as { charNotifyUuid: string }).charNotifyUuid =
        '00001234-0000-1000-8000-00805f9b34fb';
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter], undefined, PROFILE);
      await watcher.start();

      // Clear any previous calls
      (mockClient.publishAsync as ReturnType<typeof vi.fn>).mockClear();

      // Simulate autonomous connect with unknown chars
      mockClient._simulateMessage(
        `${PREFIX}/connected`,
        JSON.stringify({
          autonomous: true,
          address: 'FF:FF:FF:FF:FF:FF',
          chars: [{ uuid: '0000abcd-0000-1000-8000-00805f9b34fb', properties: ['notify'] }],
        }),
      );

      // Give time for the handler to process
      await new Promise((r) => setTimeout(r, 50));

      // Should have published a disconnect command since no adapter matched
      const disconnectCalls = (
        mockClient.publishAsync as ReturnType<typeof vi.fn>
      ).mock.calls.filter((c: unknown[]) => c[0] === `${PREFIX}/disconnect`);
      // handleAutonomousConnect: 1 disconnect (no adapter matched) + 1 from finally block
      expect(disconnectCalls.length).toBeGreaterThanOrEqual(1);
    });

    // #422: the reporter's Mi Scale 2 was autonomously connected by the ESP32,
    // driven over GATT, and answered the unlock write with a status echo every
    // 3 s until the 90 s session cap. It is read from its advertisements on
    // every other transport and must never be driven over GATT here either.
    describe('advertisement-read scales are never driven over GATT (#422)', () => {
      const MI_MAC = 'B4:56:5D:81:B8:BF';
      const MI_CHAR = MI2_422_NOTIFY_CHAR;
      // The reporter's exact 18-entry characteristic list, duplicate 2a04 included.
      const MI_CHARS = MI2_422_CHAR_UUIDS.map((uuid) => ({
        uuid,
        // The log carries UUIDs only. 2a2f is the char the session wrote to and
        // got notifications from, so it is modelled as notify+write.
        properties: uuid === MI_CHAR ? ['notify', 'write'] : ['read'],
      }));

      const topicsPublished = () =>
        (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) =>
          String(c[0]),
        );

      it('drops the autonomous connect: no handshake, no subscribe, one disconnect', async () => {
        const infoSpy = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
        const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [...realAdapters], MI_MAC, PROFILE);
        await watcher.start();
        (mockClient.publishAsync as ReturnType<typeof vi.fn>).mockClear();

        mockClient._simulateMessage(
          `${PREFIX}/connected`,
          JSON.stringify({ autonomous: true, address: MI_MAC, chars: MI_CHARS }),
        );
        await new Promise((r) => setTimeout(r, 50));

        const published = topicsPublished();
        expect(published.filter((t) => t.startsWith(`${PREFIX}/write/`))).toEqual([]);
        expect(published.filter((t) => t.startsWith(`${PREFIX}/subscribe/`))).toEqual([]);
        expect(published.filter((t) => t === `${PREFIX}/disconnect`)).toHaveLength(1);
        const lines = infoSpy.mock.calls.map((c) => String(c[0]));
        expect(
          lines.some((l) =>
            l.includes(
              `Autonomous connect to Xiaomi Mi Scale 2 (${MI_MAC}) ignored: this scale is read from its advertisements`,
            ),
          ),
        ).toBe(true);
        infoSpy.mockRestore();
        await watcher.stop();
      });

      it('still delivers the broadcast reading after refusing the connect', async () => {
        // Passive adapter that also claims the device by its notify char, the
        // way Mi Scale 2 claims 2a2f after discovery.
        const adapter = {
          ...createPassiveAdapter('complete'),
          charNotifyUuid: GATT_NOTIFY_UUID,
          charWriteUuid: GATT_WRITE_UUID,
          unlockCommand: [0x01],
          unlockIntervalMs: 3000,
        } as ScaleAdapter;
        const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter], undefined, PROFILE);
        await watcher.start();

        mockClient._simulateMessage(
          `${PREFIX}/connected`,
          JSON.stringify({
            autonomous: true,
            address: 'AA:BB:CC:DD:EE:FF',
            chars: [
              { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
              { uuid: GATT_WRITE_UUID, properties: ['write'] },
            ],
          }),
        );
        await new Promise((r) => setTimeout(r, 20));
        expect(topicsPublished().filter((t) => t.startsWith(`${PREFIX}/write/`))).toEqual([]);

        mockClient._simulateMessage(
          `${PREFIX}/scan/results`,
          JSON.stringify([
            {
              address: 'AA:BB:CC:DD:EE:FF',
              name: '',
              rssi: -50,
              services: [],
              service_data: [{ uuid: '0x181b', data: '0102030405' }],
            },
          ]),
        );
        const raw = await watcher.nextReading();
        expect(raw.reading.impedance).toBe(500);
        await watcher.stop();
      });

      it('drops a host-initiated session once discovery shows a Mi Scale 2', async () => {
        const infoSpy = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
        const watcher = new ReadingWatcher(
          { ...MQTT_PROXY_CONFIG, auto_connect: false },
          [...realAdapters],
          undefined,
          PROFILE,
        );
        await watcher.start();
        const origPublish = mockClient.publishAsync;
        mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
          if (topic === `${PREFIX}/connect`) {
            queueMicrotask(() =>
              mockClient._simulateMessage(
                `${PREFIX}/connected`,
                JSON.stringify({ address: MI_MAC, chars: MI_CHARS }),
              ),
            );
          }
          return origPublish(topic, payload);
        });

        // A nameless advert carrying only the 0x181B service and no service
        // data: nothing to parse, so it reaches the GATT decision.
        mockClient._simulateMessage(
          `${PREFIX}/scan/results`,
          JSON.stringify([
            {
              address: MI_MAC,
              name: '',
              rssi: -60,
              services: ['0000181b00001000800000805f9b34fb'],
            },
          ]),
        );
        await new Promise((r) => setTimeout(r, 80));

        const published = topicsPublished();
        expect(published.filter((t) => t === `${PREFIX}/connect`)).toHaveLength(1);
        expect(published.filter((t) => t.startsWith(`${PREFIX}/write/`))).toEqual([]);
        expect(published.filter((t) => t.startsWith(`${PREFIX}/subscribe/`))).toEqual([]);
        expect(published.filter((t) => t === `${PREFIX}/disconnect`)).toHaveLength(1);
        expect(
          infoSpy.mock.calls.some((c) =>
            String(c[0]).includes(
              `Host-initiated connect to Xiaomi Mi Scale 2 (${MI_MAC}) ignored`,
            ),
          ),
        ).toBe(true);
        infoSpy.mockRestore();
        mockClient.publishAsync = origPublish;
        await watcher.stop();
      });

      it('drops a single-shot session once discovery shows a Mi Scale 2', async () => {
        const infoSpy = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
        mockClient.subscribeAsync = vi.fn(async (topic: string) => {
          if (topic === `${PREFIX}/status`) {
            queueMicrotask(() => mockClient._simulateMessage(`${PREFIX}/status`, 'online'));
          }
          if (topic === `${PREFIX}/scan/results`) {
            // Nameless, 0x181B only, no service data: it reaches the GATT decision.
            queueMicrotask(() =>
              mockClient._simulateMessage(
                `${PREFIX}/scan/results`,
                JSON.stringify([
                  {
                    address: MI_MAC,
                    name: '',
                    rssi: -60,
                    services: ['0000181b00001000800000805f9b34fb'],
                  },
                ]),
              ),
            );
          }
          return [];
        });
        const origPublish = mockClient.publishAsync;
        mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
          if (topic === `${PREFIX}/connect`) {
            queueMicrotask(() =>
              mockClient._simulateMessage(
                `${PREFIX}/connected`,
                JSON.stringify({ address: MI_MAC, chars: MI_CHARS }),
              ),
            );
          }
          return origPublish(topic, payload);
        });

        await expect(
          scanAndReadRaw({
            adapters: [...realAdapters],
            profile: PROFILE,
            mqttProxy: MQTT_PROXY_CONFIG,
          }),
        ).rejects.toThrow('is read from its advertisements');

        const published = topicsPublished();
        expect(published.filter((t) => t === `${PREFIX}/connect`)).toHaveLength(1);
        expect(published.filter((t) => t.startsWith(`${PREFIX}/write/`))).toEqual([]);
        expect(published.filter((t) => t.startsWith(`${PREFIX}/subscribe/`))).toEqual([]);
        expect(published.filter((t) => t === `${PREFIX}/disconnect`)).toHaveLength(1);
        expect(
          infoSpy.mock.calls.some((c) =>
            String(c[0]).includes(`Connect to Xiaomi Mi Scale 2 (${MI_MAC}) ignored`),
          ),
        ).toBe(true);
        infoSpy.mockRestore();
        mockClient.publishAsync = origPublish;
      });

      it('tells the ESP32 to stop connecting, before it sends the disconnect', async () => {
        // The reporter's setup: scale_mac seeded as an ordinary scale at start,
        // so the first weigh-in is the one that teaches the proxy.
        const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [...realAdapters], MI_MAC, PROFILE);
        await watcher.start();
        (mockClient.publishAsync as ReturnType<typeof vi.fn>).mockClear();

        mockClient._simulateMessage(
          `${PREFIX}/connected`,
          JSON.stringify({ autonomous: true, address: MI_MAC, chars: MI_CHARS }),
        );
        await new Promise((r) => setTimeout(r, 50));

        const published = topicsPublished();

        const configIdx = published.indexOf(`${PREFIX}/config`);
        expect(configIdx).toBeGreaterThanOrEqual(0);
        expect(configIdx).toBeLessThan(published.indexOf(`${PREFIX}/disconnect`));
        const call = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls[configIdx];
        expect(JSON.parse(call[1] as string)).toMatchObject({
          scales: [MI_MAC],
          passive: [MI_MAC],
          autoConnect: false,
        });
        await watcher.stop();
      });

      it('does not reconnect a scale it already refused over GATT', async () => {
        const watcher = new ReadingWatcher(
          { ...MQTT_PROXY_CONFIG, auto_connect: false },
          [...realAdapters],
          undefined,
          PROFILE,
        );
        await watcher.start();
        const origPublish = mockClient.publishAsync;
        mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
          if (topic === `${PREFIX}/connect`) {
            queueMicrotask(() =>
              mockClient._simulateMessage(
                `${PREFIX}/connected`,
                JSON.stringify({ address: MI_MAC, chars: MI_CHARS }),
              ),
            );
          }
          return origPublish(topic, payload);
        });
        const advert = JSON.stringify([
          {
            address: MI_MAC,
            name: '',
            rssi: -60,
            services: ['0000181b00001000800000805f9b34fb'],
          },
        ]);

        mockClient._simulateMessage(`${PREFIX}/scan/results`, advert);
        await new Promise((r) => setTimeout(r, 80));
        mockClient._simulateMessage(`${PREFIX}/scan/results`, advert);
        await new Promise((r) => setTimeout(r, 80));

        expect(topicsPublished().filter((t) => t === `${PREFIX}/connect`)).toHaveLength(1);
        mockClient.publishAsync = origPublish;
        await watcher.stop();
      });

      it('keeps the GATT session for a standard BCS scale that Mi claimed by its advert', async () => {
        // Mi Scale 2 claims any bare 0x181B advert before discovery. A BCS scale
        // is read only through the connect that follows, so the refusal must
        // look at the post-discovery adapter, never the advertisement-time one.
        const watcher = new ReadingWatcher(
          { ...MQTT_PROXY_CONFIG, auto_connect: false },
          [...realAdapters],
          undefined,
          PROFILE,
        );
        await watcher.start();
        const origPublish = mockClient.publishAsync;
        mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
          if (topic === `${PREFIX}/connect`) {
            queueMicrotask(() =>
              mockClient._simulateMessage(
                `${PREFIX}/connected`,
                JSON.stringify({
                  address: '11:22:33:44:55:66',
                  chars: [
                    { uuid: '00002a9c00001000800000805f9b34fb', properties: ['indicate'] },
                    { uuid: '00002a9d00001000800000805f9b34fb', properties: ['indicate'] },
                    { uuid: '00002a9f00001000800000805f9b34fb', properties: ['write', 'indicate'] },
                  ],
                }),
              ),
            );
          }
          return origPublish(topic, payload);
        });

        mockClient._simulateMessage(
          `${PREFIX}/scan/results`,
          JSON.stringify([
            {
              address: '11:22:33:44:55:66',
              name: '',
              rssi: -60,
              services: ['0000181b00001000800000805f9b34fb'],
            },
          ]),
        );
        await new Promise((r) => setTimeout(r, 80));

        const published = topicsPublished();
        expect(published.filter((t) => t === `${PREFIX}/connect`)).toHaveLength(1);
        expect(
          published.filter((t) => t.startsWith(`${PREFIX}/subscribe/`)).length,
        ).toBeGreaterThan(0);
        mockClient.publishAsync = origPublish;
        await watcher.stop();
      });

      // An advert marks a known MAC passive only when it shows the scale is the
      // adapter's. These are standard BCS scales that Mi Scale 2 claims before
      // discovery, so they must stay connectable.
      const BCS_MAC = '11:22:33:44:55:66';
      const BCS_BARE_ADVERT = { address: BCS_MAC, name: '', rssi: -60, services: ['181b'] };
      const lastConfig = () => {
        const calls = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
          (c: unknown[]) => c[0] === `${PREFIX}/config`,
        );
        return calls.length ? JSON.parse(calls.at(-1)![1] as string) : undefined;
      };

      it('still connects a seeded BCS scale that Mi claims by its bare advert', async () => {
        const watcher = new ReadingWatcher(
          { ...MQTT_PROXY_CONFIG, auto_connect: false },
          [...realAdapters],
          BCS_MAC,
          PROFILE,
        );
        await watcher.start();
        mockClient._simulateMessage(`${PREFIX}/scan/results`, JSON.stringify([BCS_BARE_ADVERT]));
        await new Promise((r) => setTimeout(r, 50));

        expect(lastConfig()).not.toHaveProperty('passive');
        expect(topicsPublished().filter((t) => t === `${PREFIX}/connect`)).toHaveLength(1);
        await watcher.stop();
      });

      it('does not flip a BCS scale read over GATT to passive on its next advert', async () => {
        const watcher = new ReadingWatcher(
          { ...MQTT_PROXY_CONFIG, auto_connect: false },
          [...realAdapters],
          undefined,
          PROFILE,
        );
        await watcher.start();
        // What handleGattReading records after a completed BCS session.
        const std = realAdapters.find((a) => a.name === 'Standard GATT (BCS/WSS)')!;
        await registerScaleMac(MQTT_PROXY_CONFIG, BCS_MAC, std);
        mockClient._simulateMessage(`${PREFIX}/scan/results`, JSON.stringify([BCS_BARE_ADVERT]));
        await new Promise((r) => setTimeout(r, 50));

        expect(lastConfig()).not.toHaveProperty('passive');
        expect(topicsPublished().filter((t) => t === `${PREFIX}/connect`)).toHaveLength(1);
        await watcher.stop();
      });

      it('does not mark a seeded BCS scale passive on service data Mi cannot parse', async () => {
        const { toBleDeviceInfo } = await import('../../src/ble/handler-mqtt-proxy/scan.js');
        const { evaluateAdvertisement } = await import('../../src/ble/advertisement.js');
        const { resolveAdapter } = await import('../../src/scales/resolve.js');
        // BCS + WSS, with a WSS measurement as 0x181D service data: the captured
        // XMTZC04HM frame, without its Huami company id. Mi Scale 2 claims it by
        // 0x181B and reads any service data as 'wait'.
        const advert = {
          address: BCS_MAC,
          name: '',
          rssi: -60,
          services: ['181b', '181d'],
          service_data: [{ uuid: '181d', data: '238e4eea070818103913' }],
        };
        const info = toBleDeviceInfo(advert);
        const claimed = resolveAdapter(info, realAdapters)!;
        expect(claimed.name).toBe('Xiaomi Mi Scale 2');
        expect(evaluateAdvertisement(claimed, info).kind).toBe('wait');

        const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [...realAdapters], BCS_MAC, PROFILE);
        await watcher.start();
        mockClient._simulateMessage(`${PREFIX}/scan/results`, JSON.stringify([advert]));
        await new Promise((r) => setTimeout(r, 50));

        expect(lastConfig()).not.toHaveProperty('passive');
        expect(lastConfig()).not.toHaveProperty('autoConnect');
        await watcher.stop();
      });
    });

    it('ReadingWatcher supersedes the in-flight session on a newer autonomous connect (#296)', async () => {
      const adapter = createGattAdapter();
      const config = { ...MQTT_PROXY_CONFIG, auto_connect: false };
      const watcher = new ReadingWatcher(config, [adapter], undefined, PROFILE);
      await watcher.start();

      // First: trigger a regular GATT connect that will hang (no response)
      const origPublish = mockClient.publishAsync;
      let connectReceived = false;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/connect`) {
          connectReceived = true;
          // Don't respond — leaves gattInProgress = true
        }
        return origPublish(topic, payload);
      });

      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          { address: 'AA:BB:CC:DD:EE:FF', name: 'GattScale', rssi: -50, services: [] },
        ]),
      );

      await new Promise((r) => setTimeout(r, 50));
      expect(connectReceived).toBe(true);

      // Clear mock call history before the autonomous connect attempt
      (mockClient.publishAsync as ReturnType<typeof vi.fn>).mockClear();

      // Autonomous connect while the previous GATT session is still open. The
      // ESP32 holds one connection and disconnects before every auto-connect,
      // so the older session is already dead on the proxy: the newer one must
      // take over rather than be dropped (#296).
      mockClient._simulateMessage(
        `${PREFIX}/connected`,
        JSON.stringify({
          autonomous: true,
          address: 'BB:CC:DD:EE:FF:00',
          chars: [
            { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
            { uuid: GATT_WRITE_UUID, properties: ['write'] },
          ],
        }),
      );

      await new Promise((r) => setTimeout(r, 50));

      // The new session engaged: it subscribed to the notify characteristic.
      const subscribeCalls = (
        mockClient.publishAsync as ReturnType<typeof vi.fn>
      ).mock.calls.filter((c: unknown[]) => String(c[0]).startsWith(`${PREFIX}/subscribe/`));
      expect(subscribeCalls.length).toBeGreaterThanOrEqual(1);
    });

    it('combined scan/results then autonomous connected succeeds without race (#201)', async () => {
      const adapter = createGattAdapter();
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter], undefined, PROFILE);
      await watcher.start();

      // Simulate the write response for the autonomous GATT session
      const origPublish = mockClient.publishAsync;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/write/${GATT_WRITE_UUID}`) {
          queueMicrotask(() => {
            const buf = Buffer.alloc(4);
            buf.writeUInt16LE(8050, 0); // 80.50 kg
            buf.writeUInt16LE(480, 2); // impedance 480
            mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, buf);
          });
        }
        return origPublish(topic, payload);
      });

      // Step 1: ESP32 publishes scan/results with a GATT-only scale
      // (this is the exact sequence that caused the race: scan/results first,
      // then connected with autonomous: true)
      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          { address: 'AA:BB:CC:DD:EE:FF', name: 'GattScale', rssi: -50, services: [] },
        ]),
      );

      // Step 2: immediately after, ESP32 publishes autonomous connected
      mockClient._simulateMessage(
        `${PREFIX}/connected`,
        JSON.stringify({
          autonomous: true,
          address: 'AA:BB:CC:DD:EE:FF',
          chars: [
            { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
            { uuid: GATT_WRITE_UUID, properties: ['write'] },
          ],
        }),
      );

      const raw = await watcher.nextReading();
      expect(raw.reading.weight).toBe(80.5);
      expect(raw.reading.impedance).toBe(480);
      expect(raw.adapter.name).toBe('GattScale');

      // No host-initiated connect command should have been published
      const connectCalls = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: unknown[]) => c[0] === `${PREFIX}/connect`,
      );
      expect(connectCalls).toHaveLength(0);
    });

    it('scan/results falls back to host-initiated GATT when auto_connect is false', async () => {
      const adapter = createGattAdapter();
      const config = { ...MQTT_PROXY_CONFIG, auto_connect: false };
      const watcher = new ReadingWatcher(config, [adapter], undefined, PROFILE);
      await watcher.start();

      // Intercept the connect command to verify it's published
      const origPublish = mockClient.publishAsync;
      let connectReceived = false;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/connect`) {
          connectReceived = true;
        }
        return origPublish(topic, payload);
      });

      // Simulate scan/results with a GATT-only scale
      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          { address: 'AA:BB:CC:DD:EE:FF', name: 'GattScale', rssi: -50, services: [] },
        ]),
      );

      await new Promise((r) => setTimeout(r, 50));
      // With auto_connect disabled, the host should have initiated a connect
      expect(connectReceived).toBe(true);
    });

    it('autonomous connect matches adapter when ESP32 reports UUID in different case', async () => {
      const adapter = createGattAdapter();
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter], undefined, PROFILE);
      await watcher.start();

      // Override matches to NOT match by device info (autonomous has no name)
      (adapter.matches as ReturnType<typeof vi.fn>).mockReturnValue(false);

      const origPublish = mockClient.publishAsync;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        // The ESP32 reports UUIDs in uppercase, so the MQTT write topic uses
        // the original case. Match case-insensitively.
        if (topic.toLowerCase() === `${PREFIX}/write/${GATT_WRITE_UUID}`) {
          queueMicrotask(() => {
            const buf = Buffer.alloc(4);
            buf.writeUInt16LE(7500, 0);
            buf.writeUInt16LE(500, 2);
            // Notify topic also uses original case from ESP32
            mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID.toUpperCase()}`, buf);
          });
        }
        return origPublish(topic, payload);
      });

      // ESP32 reports UUID in uppercase — should still match via normalizeUuid
      mockClient._simulateMessage(
        `${PREFIX}/connected`,
        JSON.stringify({
          autonomous: true,
          address: 'AA:BB:CC:DD:EE:FF',
          chars: [
            { uuid: GATT_NOTIFY_UUID.toUpperCase(), properties: ['notify'] },
            { uuid: GATT_WRITE_UUID.toUpperCase(), properties: ['write'] },
          ],
        }),
      );

      const raw = await watcher.nextReading();
      expect(raw.reading.weight).toBe(75.0);
    });

    // #317: before this, the autonomous path resolved against a device with no
    // name at all, so both Renpho adapters (each matching only by exact name)
    // missed and selection fell through to a priority-ordered notify-char scan.
    // R-MSC04 and ES-26BB both claim notify 0x2A10, R-MSC04 has the higher
    // priority, and it then subscribes 0x2A12, which this scale does not expose.
    it('autonomous connect resolves by the cached advertisement name (#317)', async () => {
      const infoSpy = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [...realAdapters], undefined, PROFILE);
      await watcher.start();

      // The scan result the ESP32 publishes before it connects carries the name.
      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          { address: 'CF:E8:79:20:24:CC', name: 'ES-26BB-B', rssi: -60, services: [] },
        ]),
      );

      // The reporter's exact characteristic list: 2a10 and 2a11 present, no 2a12.
      const chars = [
        '00002a1100001000800000805f9b34fb',
        '00002a1000001000800000805f9b34fb',
        '00002a0500001000800000805f9b34fb',
        '00002a0000001000800000805f9b34fb',
        '00002a1900001000800000805f9b34fb',
        '00002a2400001000800000805f9b34fb',
        '00002a2900001000800000805f9b34fb',
        '00002a2800001000800000805f9b34fb',
        '00002a2700001000800000805f9b34fb',
        '00002a2500001000800000805f9b34fb',
        '00002a2a00001000800000805f9b34fb',
        '00002a2300001000800000805f9b34fb',
        '00002a2600001000800000805f9b34fb',
        '00002a5000001000800000805f9b34fb',
        'f000ffc104514000b000000000000000',
        'f000ffc204514000b000000000000000',
      ].map((uuid) => ({ uuid, properties: ['notify', 'write'] }));

      mockClient._simulateMessage(
        `${PREFIX}/connected`,
        JSON.stringify({ autonomous: true, address: 'CF:E8:79:20:24:CC', chars }),
      );
      await new Promise((r) => setTimeout(r, 50));

      const lines = infoSpy.mock.calls.map((c) => String(c[0]));
      expect(
        lines.some((l) => l.includes('Autonomous GATT connect from ESP32: Renpho ES-26BB')),
      ).toBe(true);
      expect(lines.some((l) => l.includes('Renpho R-MSC04'))).toBe(false);
      infoSpy.mockRestore();
      await watcher.stop();
    });

    // #319: the host-initiated path used the advertisement-time adapter for the
    // whole session. A Eufy A1 (fff1 + fff4, no fff2) advertises a bare fff0
    // vendor service, which resolves to a fff1/fff2 adapter, and the read then
    // failed on the missing write characteristic before a single notification.
    it('host-initiated GATT re-resolves the adapter after discovery (#319)', async () => {
      const infoSpy = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const watcher = new ReadingWatcher(
        { ...MQTT_PROXY_CONFIG, auto_connect: false },
        [...realAdapters],
        undefined,
        PROFILE,
      );
      await watcher.start();

      const origPublish = mockClient.publishAsync;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/connect`) {
          queueMicrotask(() =>
            mockClient._simulateMessage(
              `${PREFIX}/connected`,
              JSON.stringify({
                address: 'BC:0F:B7:18:70:28',
                chars: [
                  { uuid: '0000fff100001000800000805f9b34fb', properties: ['notify'] },
                  { uuid: '0000fff400001000800000805f9b34fb', properties: ['notify', 'write'] },
                ],
              }),
            ),
          );
        }
        return origPublish(topic, payload);
      });

      // Nameless advert carrying only the bare fff0 vendor service.
      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          {
            address: 'BC:0F:B7:18:70:28',
            name: 'eufy T9120',
            rssi: -55,
            services: ['0000fff000001000800000805f9b34fb'],
          },
        ]),
      );
      await new Promise((r) => setTimeout(r, 80));

      const lines = infoSpy.mock.calls.map((c) => String(c[0]));
      const reresolved = lines.find((l) => l.includes('Re-resolved adapter after GATT discovery'));
      expect(reresolved).toBeDefined();
      expect(reresolved).toContain('1byone (Eufy)');
      infoSpy.mockRestore();
      mockClient.publishAsync = origPublish;
      await watcher.stop();
    });

    // #507, #569: the nameless Renpho A-R003 and the scale of #569 over a
    // host-initiated connect. Their advertisement gives them to QN before
    // connecting (and QN says it is no broadcast, so the connect goes out), and
    // the characteristics keep them there instead of Inlife.
    it.each([
      ['A-R003 (#507)', AR003_MSD],
      ['scale of #569', MSD_569],
    ])('host-initiated GATT drives the nameless %s with QN Scale', async (_label, msd) => {
      const infoSpy = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const qn = realAdapters.find((a) => a.name === 'QN Scale')!;
      const onConnected = vi.fn(async () => {});
      qn.onConnected = onConnected;
      const watcher = new ReadingWatcher(
        { ...MQTT_PROXY_CONFIG, auto_connect: false },
        [...realAdapters],
        undefined,
        PROFILE,
      );
      await watcher.start();

      const origPublish = mockClient.publishAsync;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/connect`) {
          queueMicrotask(() =>
            mockClient._simulateMessage(
              `${PREFIX}/connected`,
              JSON.stringify({ address: AR003_ADDRESS, chars: ar003MqttChars() }),
            ),
          );
        }
        return origPublish(topic, payload);
      });

      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          {
            address: AR003_ADDRESS,
            name: '',
            rssi: -60,
            services: ['181d'],
            manufacturer_id: 0xffff,
            manufacturer_data: msd.toString('hex'),
          },
        ]),
      );
      await new Promise((r) => setTimeout(r, 80));

      const info = infoSpy.mock.calls.map((c) => String(c[0]));
      expect(info).toContain(`Connecting via GATT proxy to QN Scale (${AR003_ADDRESS})...`);
      expect(info.some((l) => l.includes('Re-resolved adapter after GATT discovery'))).toBe(false);
      expect(onConnected).toHaveBeenCalledTimes(1);
      infoSpy.mockRestore();
      // An own property over the prototype method; deleting it restores the lookup.
      delete qn.onConnected;
      mockClient.publishAsync = origPublish;
      await watcher.stop();
    });

    // #569: a QN scale advertising 17 bytes of manufacturer data that are not an
    // AABB frame. QN declares parseBroadcast, so without isBroadcastFrame the
    // advertisement counted as a broadcast source, the decision was "wait" and
    // the connect never went out.
    it('host-initiated GATT connects to a QN scale whose manufacturer data is not AABB (#569)', async () => {
      const infoSpy = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const qn = realAdapters.find((a) => a.name === 'QN Scale')!;
      const onConnected = vi.fn(async () => {});
      qn.onConnected = onConnected;
      const watcher = new ReadingWatcher(
        { ...MQTT_PROXY_CONFIG, auto_connect: false },
        [...realAdapters],
        undefined,
        PROFILE,
      );
      await watcher.start();

      const origPublish = mockClient.publishAsync;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/connect`) {
          queueMicrotask(() =>
            mockClient._simulateMessage(
              `${PREFIX}/connected`,
              JSON.stringify({ address: AR003_ADDRESS, chars: ar003MqttChars() }),
            ),
          );
        }
        return origPublish(topic, payload);
      });

      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          {
            address: AR003_ADDRESS,
            name: 'QN-Scale',
            rssi: -60,
            services: ['181d'],
            manufacturer_id: 0xffff,
            manufacturer_data: MSD_569.toString('hex'),
          },
        ]),
      );
      await new Promise((r) => setTimeout(r, 80));

      const info = infoSpy.mock.calls.map((c) => String(c[0]));
      expect(info).toContain(`Connecting via GATT proxy to QN Scale (${AR003_ADDRESS})...`);
      expect(onConnected).toHaveBeenCalledTimes(1);
      infoSpy.mockRestore();
      delete qn.onConnected;
      mockClient.publishAsync = origPublish;
      await watcher.stop();
    });

    it('host-initiated connect ignores autonomous connected payload', async () => {
      // Non-autonomous connected messages (no `autonomous: true`) should not
      // trigger handleAutonomousConnect.
      const adapter = createGattAdapter();
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter], undefined, PROFILE);
      await watcher.start();

      mockClient._simulateMessage(
        `${PREFIX}/connected`,
        JSON.stringify({
          address: 'AA:BB:CC:DD:EE:FF',
          chars: [
            { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
            { uuid: GATT_WRITE_UUID, properties: ['write'] },
          ],
        }),
      );

      await new Promise((r) => setTimeout(r, 50));

      // No disconnect should be published — the watcher should ignore this message
      const disconnectCalls = (
        mockClient.publishAsync as ReturnType<typeof vi.fn>
      ).mock.calls.filter((c: unknown[]) => c[0] === `${PREFIX}/disconnect`);
      expect(disconnectCalls).toHaveLength(0);
    });

    it('falls back to host-initiated GATT after repeated deferrals with no autonomous connect (#231)', async () => {
      // auto_connect default true, NO scale_mac → no seeding: reproduces the
      // auto-discovery deadlock where the ESP32 never autonomously connects.
      const adapter = createGattAdapter();
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter], undefined, PROFILE);
      await watcher.start();

      const origPublish = mockClient.publishAsync;
      let connectReceived = false;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/connect`) {
          connectReceived = true;
          queueMicrotask(() =>
            mockClient._simulateMessage(
              `${PREFIX}/connected`,
              JSON.stringify({
                chars: [
                  { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
                  { uuid: GATT_WRITE_UUID, properties: ['write'] },
                ],
              }),
            ),
          );
        }
        if (topic === `${PREFIX}/write/${GATT_WRITE_UUID}`) {
          queueMicrotask(() => {
            const buf = Buffer.alloc(4);
            buf.writeUInt16LE(7700, 0); // 77.00 kg
            buf.writeUInt16LE(510, 2); // impedance 510
            mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, buf);
          });
        }
        return origPublish(topic, payload);
      });

      const scanMsg = JSON.stringify([
        { address: 'AA:BB:CC:DD:EE:FF', name: 'GattScale', rssi: -50, services: [] },
      ]);

      // Deferral 1 and 2 stay below the fallback threshold.
      mockClient._simulateMessage(`${PREFIX}/scan/results`, scanMsg);
      expect(connectReceived).toBe(false);
      mockClient._simulateMessage(`${PREFIX}/scan/results`, scanMsg);
      expect(connectReceived).toBe(false);
      // Deferral 3 reaches the threshold → host-initiated GATT fires.
      mockClient._simulateMessage(`${PREFIX}/scan/results`, scanMsg);

      const raw = await watcher.nextReading();
      expect(raw.reading.weight).toBe(77.0);
      expect(connectReceived).toBe(true);
    });

    it('autonomous connect resets the deferral counter (no premature host fallback) (#231)', async () => {
      const adapter = createGattAdapter();
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter], undefined, PROFILE);
      await watcher.start();

      const origPublish = mockClient.publishAsync;
      let hostConnects = 0;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/connect`) hostConnects++;
        if (topic === `${PREFIX}/write/${GATT_WRITE_UUID}`) {
          queueMicrotask(() => {
            const buf = Buffer.alloc(4);
            buf.writeUInt16LE(8800, 0); // 88.00 kg
            buf.writeUInt16LE(530, 2); // impedance 530
            mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, buf);
          });
        }
        return origPublish(topic, payload);
      });

      const scanMsg = JSON.stringify([
        { address: 'AA:BB:CC:DD:EE:FF', name: 'GattScale', rssi: -50, services: [] },
      ]);

      // Two deferrals (below threshold).
      mockClient._simulateMessage(`${PREFIX}/scan/results`, scanMsg);
      mockClient._simulateMessage(`${PREFIX}/scan/results`, scanMsg);

      // Autonomous connect arrives → reading AND counter reset.
      mockClient._simulateMessage(
        `${PREFIX}/connected`,
        JSON.stringify({
          autonomous: true,
          address: 'AA:BB:CC:DD:EE:FF',
          chars: [
            { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
            { uuid: GATT_WRITE_UUID, properties: ['write'] },
          ],
        }),
      );
      const raw = await watcher.nextReading();
      expect(raw.reading.weight).toBe(88.0);

      // Two more deferrals — counter was reset, so still below threshold.
      mockClient._simulateMessage(`${PREFIX}/scan/results`, scanMsg);
      mockClient._simulateMessage(`${PREFIX}/scan/results`, scanMsg);
      await new Promise((r) => setTimeout(r, 50));

      // Never fell back to a host-initiated GATT connect.
      expect(hostConnects).toBe(0);
    });

    it('enables notify on subscribe command for a write-less kickoff scale (#231 host-ordered)', async () => {
      // No unlockCommand on this fixture, so legacy mode sends NO write. The
      // frame can ONLY arrive because the host published subscribe/<uuid> and
      // the firmware enabled BLE notify in response. A regression that drops the
      // command leaves nextReading() to time out -> the test fails loudly.
      const adapter = createNotifyKickoffAdapter();
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter], undefined, PROFILE);
      await watcher.start();

      // Record the order of subscribeAsync(notify) vs publishAsync(subscribe).
      const order: string[] = [];
      const origSub = mockClient.subscribeAsync;
      mockClient.subscribeAsync = vi.fn(async (topic: string, opts?: unknown) => {
        if (topic === `${PREFIX}/notify/${GATT_NOTIFY_UUID}`) order.push(`sub:${topic}`);
        return origSub(topic, opts as never);
      });
      const origPublish = mockClient.publishAsync;
      let writeSeen = false;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/write/${GATT_WRITE_UUID}`) writeSeen = true;
        if (topic === `${PREFIX}/subscribe/${GATT_NOTIFY_UUID}`) {
          order.push(`pub:${topic}`);
          // Firmware enables notify on the subscribe command, then the scale
          // emits its spontaneous kickoff frame on notify/<uuid> (no host write).
          queueMicrotask(() => {
            const buf = Buffer.alloc(4);
            buf.writeUInt16LE(7250, 0); // 72.50 kg
            buf.writeUInt16LE(505, 2); // impedance 505
            mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, buf);
          });
        }
        return origPublish(topic, payload);
      });

      mockClient._simulateMessage(
        `${PREFIX}/connected`,
        JSON.stringify({
          autonomous: true,
          address: 'AA:BB:CC:DD:EE:FF',
          chars: [
            { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
            { uuid: GATT_WRITE_UUID, properties: ['write'] },
          ],
        }),
      );

      const raw = await watcher.nextReading();
      expect(raw.reading.weight).toBe(72.5);
      expect(raw.reading.impedance).toBe(505);
      // The fixture sends no unlock, so no write was ever published. The frame
      // could only have come from the subscribe-driven notify enable.
      expect(writeSeen).toBe(false);

      // The enable command MUST be published, and AFTER the notify subscription.
      const subscribeCmds = (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: unknown[]) => c[0] === `${PREFIX}/subscribe/${GATT_NOTIFY_UUID}`,
      );
      expect(subscribeCmds).toHaveLength(1);
      const subIdx = order.indexOf(`sub:${PREFIX}/notify/${GATT_NOTIFY_UUID}`);
      const pubIdx = order.indexOf(`pub:${PREFIX}/subscribe/${GATT_NOTIFY_UUID}`);
      expect(subIdx).toBeGreaterThanOrEqual(0);
      expect(pubIdx).toBeGreaterThan(subIdx);
    });

    it('does not publish a subscribe command for the write-only char (#231)', async () => {
      // Only notify chars are subscribed via char.subscribe, so only their
      // subscribe/<uuid> command is published. The write char is never subscribed.
      const adapter = createGattAdapter();
      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter], undefined, PROFILE);
      await watcher.start();

      const origPublish = mockClient.publishAsync;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/write/${GATT_WRITE_UUID}`) {
          queueMicrotask(() => {
            const buf = Buffer.alloc(4);
            buf.writeUInt16LE(9100, 0);
            buf.writeUInt16LE(515, 2);
            mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, buf);
          });
        }
        return origPublish(topic, payload);
      });

      mockClient._simulateMessage(
        `${PREFIX}/connected`,
        JSON.stringify({
          autonomous: true,
          address: 'AA:BB:CC:DD:EE:FF',
          chars: [
            { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
            { uuid: GATT_WRITE_UUID, properties: ['write'] },
          ],
        }),
      );

      await watcher.nextReading();
      const writeSubscribeCmds = (
        mockClient.publishAsync as ReturnType<typeof vi.fn>
      ).mock.calls.filter((c: unknown[]) => c[0] === `${PREFIX}/subscribe/${GATT_WRITE_UUID}`);
      expect(writeSubscribeCmds).toHaveLength(0);
    });
  });

  // Shared by the two GATT-session describes below (#466, #577).
  const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((c) => String(c[0]));
  const CHARS = [
    { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
    { uuid: GATT_WRITE_UUID, properties: ['write'] },
  ];

  /** Answer a connect command and, while `notify.on`, every write with a reading. */
  function wireScale(notify = { on: false }): void {
    const origPublish = mockClient.publishAsync;
    mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
      if (topic === `${PREFIX}/connect`) {
        queueMicrotask(() =>
          mockClient._simulateMessage(`${PREFIX}/connected`, JSON.stringify({ chars: CHARS })),
        );
      }
      if (topic === `${PREFIX}/write/${GATT_WRITE_UUID}` && notify.on) {
        queueMicrotask(() => {
          const buf = Buffer.alloc(4);
          buf.writeUInt16LE(9000, 0); // 90.00 kg
          buf.writeUInt16LE(520, 2); // impedance 520
          mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, buf);
        });
      }
      return origPublish(topic, payload);
    });
  }

  /**
   * #466: after a reading the ESP32 resumes scanning and connects to the scale
   * again by itself while it is still on (firmware auto-connect), and the host
   * path connects again on the next scan batch. Nobody steps on, the scale
   * switches off, and that end used to warn after every weigh-in.
   */
  describe('session after a reading (#466, D058)', () => {
    const MAC = 'AA:BB:CC:DD:EE:FF';
    const NO_WEIGH_IN =
      /session opened \d+\.\d s after the last reading, while the scale was still on, ended without a new weigh-in/;
    const settle = () => new Promise((r) => setTimeout(r, 50));

    const autonomousConnect = () =>
      mockClient._simulateMessage(
        `${PREFIX}/connected`,
        JSON.stringify({ autonomous: true, address: MAC, chars: CHARS }),
      );

    const scanBatch = () =>
      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([{ address: MAC, name: 'GattScale', rssi: -50, services: [] }]),
      );

    const unlockWrites = () =>
      (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c: unknown[]) => c[0] === `${PREFIX}/write/${GATT_WRITE_UUID}`,
      ).length;

    it('logs the autonomous reconnect to a scale still on at info, not as a failure', async () => {
      const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const watcher = new ReadingWatcher(
        MQTT_PROXY_CONFIG,
        [createGattAdapter()],
        undefined,
        PROFILE,
      );
      await watcher.start();
      const notify = { on: true };
      wireScale(notify);

      autonomousConnect();
      expect((await watcher.nextReading()).reading.weight).toBe(90);
      await settle();
      const writesAfterReading = unlockWrites();

      notify.on = false;
      autonomousConnect();
      await settle();
      // The second session really ran: it wrote its unlock again.
      expect(unlockWrites()).toBeGreaterThan(writesAfterReading);
      mockClient._simulateMessage(`${PREFIX}/disconnected`, '');
      await settle();

      expect(lines(warn).filter((l) => l.includes('Autonomous GATT reading failed'))).toEqual([]);
      const told = lines(info).filter((l) => NO_WEIGH_IN.test(l));
      expect(told).toHaveLength(1);
      expect(told[0]).toContain(`Autonomous GATT reading for ${MAC}: session opened`);
      expect(told[0]).toContain('(Scale disconnected before reading completed)');
      await watcher.stop();
    });

    it('logs the host-initiated reconnect to a scale still on at info, not as a failure', async () => {
      const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const config = { ...MQTT_PROXY_CONFIG, auto_connect: false };
      const watcher = new ReadingWatcher(config, [createGattAdapter()], undefined, PROFILE);
      await watcher.start();
      const notify = { on: true };
      wireScale(notify);

      scanBatch();
      expect((await watcher.nextReading()).reading.weight).toBe(90);
      await settle();

      notify.on = false;
      scanBatch();
      await settle();
      mockClient._simulateMessage(`${PREFIX}/disconnected`, '');
      await settle();

      expect(lines(warn).filter((l) => l.includes('GATT reading failed for'))).toEqual([]);
      const told = lines(info).filter((l) => NO_WEIGH_IN.test(l));
      expect(told).toHaveLength(1);
      expect(told[0]).toContain(`GATT reading for ${MAC}: session opened`);
      await watcher.stop();
    });

    it('still warns, with the same text, for a session opened after the window', async () => {
      const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const t0 = new Date('2026-10-16T08:00:00Z').getTime();
      vi.setSystemTime(t0);
      const watcher = new ReadingWatcher(
        MQTT_PROXY_CONFIG,
        [createGattAdapter()],
        undefined,
        PROFILE,
      );
      try {
        await watcher.start();
        const notify = { on: true };
        wireScale(notify);

        autonomousConnect();
        await watcher.nextReading();
        await settle();

        vi.setSystemTime(t0 + POST_READING_RECONNECT_MS + 1);
        notify.on = false;
        autonomousConnect();
        await settle();
        mockClient._simulateMessage(`${PREFIX}/disconnected`, '');
        await settle();

        expect(lines(warn)).toContain(
          `Autonomous GATT reading failed for ${MAC}: Scale disconnected before reading completed`,
        );
        expect(lines(info).filter((l) => NO_WEIGH_IN.test(l))).toEqual([]);
        await watcher.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    // #474: a Yunmai Mini 2 stays connectable after a weigh-in and the ESP32
    // connects to it again on every advertisement. Each session ended 60 s
    // later, so from the second one on every session warned.
    it('treats the reconnects to a scale that stays on as one window, measured from the reading (#474)', async () => {
      const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
      const t0 = new Date('2026-10-20T13:34:16Z').getTime();
      vi.setSystemTime(t0);
      const watcher = new ReadingWatcher(
        MQTT_PROXY_CONFIG,
        [createGattAdapter()],
        undefined,
        PROFILE,
      );
      try {
        await watcher.start();
        const notify = { on: true };
        wireScale(notify);

        autonomousConnect();
        await watcher.nextReading();
        await settle();

        notify.on = false;
        let end = t0;
        // Three sessions: the third shows the window follows every one of
        // them, not only the first.
        for (const gap of [1000, 2000, 2000]) {
          vi.setSystemTime(end + gap);
          autonomousConnect();
          await settle();
          end = Date.now() + 60_000;
          vi.setSystemTime(end);
          mockClient._simulateMessage(`${PREFIX}/disconnected`, '');
          await settle();
        }

        expect(lines(warn).filter((l) => l.includes('Autonomous GATT reading failed'))).toEqual([]);
        expect(lines(info).filter((l) => NO_WEIGH_IN.test(l))).toHaveLength(1);
        expect(lines(debug).filter((l) => NO_WEIGH_IN.test(l))).toEqual([
          expect.stringContaining('session opened 63.0 s after the last reading'),
          expect.stringContaining('session opened 125.0 s after the last reading'),
        ]);

        // More than 60 s after the last of them it warns again.
        vi.setSystemTime(end + POST_READING_RECONNECT_MS + 1);
        autonomousConnect();
        await settle();
        mockClient._simulateMessage(`${PREFIX}/disconnected`, '');
        await settle();
        expect(lines(warn)).toContain(
          `Autonomous GATT reading failed for ${MAC}: Scale disconnected before reading completed`,
        );
        await watcher.stop();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  /**
   * #577: a scale that accepts a connection all the time and wakes up for each
   * one. After a session that heard it and went quiet until the idle timeout,
   * the watcher leaves that scale alone for runtime.no_reading_rescan_delay:
   * the host does not connect and the ESP32 is told not to.
   */
  describe('runtime.no_reading_rescan_delay on the watcher (#577)', () => {
    const MAC = 'AA:BB:CC:DD:EE:FF';
    const OTHER = '11:22:33:44:55:66';
    const HOLD_MS = 900_000;
    const TIMEOUT_LINE = `GATT reading timeout for ${MAC}`;

    /** The runtime's rule, as buildReadingSource wires it: an idle timeout after a frame. */
    const delay = { sec: 900 };
    const policy: NoReadingHold = (err) =>
      bleFailureKind(err) === 'no-reading' &&
      err instanceof SessionTimeoutError &&
      err.reason === 'idle' &&
      delay.sec > 0
        ? { ms: delay.sec * 1000, label: 'runtime.no_reading_rescan_delay' }
        : undefined;

    const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    const published = () =>
      (mockClient.publishAsync as ReturnType<typeof vi.fn>).mock.calls as Array<
        [string, string | Buffer | undefined]
      >;
    const connects = () =>
      published()
        .filter((c) => c[0] === `${PREFIX}/connect`)
        .map((c) => (JSON.parse(String(c[1])) as { address: string }).address);
    const configs = () =>
      published()
        .filter((c) => c[0] === `${PREFIX}/config`)
        .map((c) => JSON.parse(String(c[1])) as Record<string, unknown>);
    const rejected = () =>
      mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, Buffer.from([0x10]));
    const scan = (address = MAC) =>
      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([{ address, name: 'GattScale', rssi: -50, services: [] }]),
      );
    const autonomous = (address = MAC) =>
      mockClient._simulateMessage(
        `${PREFIX}/connected`,
        JSON.stringify({ autonomous: true, address, chars: CHARS }),
      );

    async function setup(opts: {
      autoConnect: boolean;
      target?: string;
      hold?: NoReadingHold;
      notify?: { on: boolean };
    }) {
      vi.useFakeTimers();
      // Wired before start(), so the wrapper sees the seed publish too.
      wireScale(opts.notify);
      const config = { ...MQTT_PROXY_CONFIG, auto_connect: opts.autoConnect };
      const watcher = new ReadingWatcher(
        config,
        [createGattAdapter()],
        opts.target,
        PROFILE,
        undefined,
        opts.hold ?? policy,
      );
      await watcher.start();
      return watcher;
    }

    /** A host-initiated session that hears one frame and then goes quiet. Returns the end time. */
    async function heardThenQuiet(address = MAC): Promise<number> {
      scan(address);
      await advance(10);
      rejected();
      await advance(60_000);
      return Date.now();
    }

    /** The same over an autonomous connect. Returns the end time. */
    async function autonomousThenQuiet(): Promise<number> {
      autonomous();
      await advance(10);
      rejected();
      await advance(60_000);
      return Date.now();
    }

    /** Make config publishes fail (`times` of them) from now on. */
    function failConfigPublishes(times: number): void {
      const wired = mockClient.publishAsync;
      let left = times;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/config` && left > 0) {
          left--;
          throw new Error('broker busy');
        }
        return wired(topic, payload);
      });
    }

    /** Leave the next config publish pending; the returned function lets it through. */
    function stallConfigPublish(): () => void {
      const wired = mockClient.publishAsync;
      let letThrough!: () => void;
      const gate = new Promise<void>((resolve) => (letThrough = resolve));
      let stalled = false;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/config` && !stalled) {
          stalled = true;
          await gate;
        }
        return wired(topic, payload);
      });
      return letThrough;
    }

    beforeEach(() => {
      delay.sec = 900;
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('holds a scale after a host-initiated session that heard it and timed out idle, then connects again', async () => {
      const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
      setDisplayUsers([{ slug: 'a', name: 'A', weight_range: { min: 40, max: 100 } }]);
      const watcher = await setup({ autoConnect: false, target: MAC });

      const heldAt = await heardThenQuiet();
      expect(connects()).toEqual([MAC]);
      expect(lines(info)).toContain(
        `GATT reading for ${MAC}: scale connected but sent no reading, not connecting to it ` +
          `for 900s (runtime.no_reading_rescan_delay) (${TIMEOUT_LINE})`,
      );
      // Reported once, at info; not a failure.
      expect(lines(warn).filter((l) => l.includes('failed for'))).toEqual([]);

      // The ESP32 hears it before the session's disconnect: the scale is out of
      // its list, and the users the display shows stay.
      const order = published().map((c) => c[0]);
      const holdConfig = order.lastIndexOf(`${PREFIX}/config`);
      expect(order.indexOf(`${PREFIX}/disconnect`, holdConfig)).toBeGreaterThan(holdConfig);
      expect(configs().at(-1)).toMatchObject({ scales: [], users: [{ slug: 'a' }] });

      // Advertisements keep arriving the whole time and are ignored, with one debug line.
      for (const at of [1_000, 300_000, 899_000]) {
        await advance(heldAt + at - Date.now());
        scan();
        await advance(10);
      }
      expect(connects()).toEqual([MAC]);
      expect(
        lines(debug).filter((l) => l.startsWith(`Not connecting to ${MAC}: held back`)),
      ).toHaveLength(1);

      // After the delay the next advertisement connects again and gives the scale back.
      await advance(heldAt + HOLD_MS + 1 - Date.now());
      scan();
      await advance(10);
      expect(connects()).toEqual([MAC, MAC]);
      expect(configs().at(-1)).toMatchObject({ scales: [MAC] });
      await watcher.stop();
    });

    it('holds on the autonomous path: the ESP32 is told before the disconnect and gets the scale back after the delay', async () => {
      const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const watcher = await setup({ autoConnect: true, target: MAC });

      const heldAt = await autonomousThenQuiet();

      expect(lines(info)).toContain(
        `Autonomous GATT reading for ${MAC}: scale connected but sent no reading, not connecting ` +
          `to it for 900s (runtime.no_reading_rescan_delay) (GATT reading timeout for ${MAC} (autonomous))`,
      );
      expect(lines(warn).filter((l) => l.includes('failed for'))).toEqual([]);
      const order = published().map((c) => c[0]);
      const holdConfig = order.lastIndexOf(`${PREFIX}/config`);
      expect(order.indexOf(`${PREFIX}/disconnect`, holdConfig)).toBeGreaterThan(holdConfig);
      expect(configs().at(-1)).toMatchObject({ scales: [] });

      // Nothing publishes the scale back while the hold runs.
      await advance(HOLD_MS - 1_000);
      scan();
      await advance(10);
      expect(configs().at(-1)).toMatchObject({ scales: [] });

      await advance(heldAt + HOLD_MS + 1 - Date.now());
      scan();
      await advance(10);
      expect(configs().at(-1)).toMatchObject({ scales: [MAC] });
      await watcher.stop();
    });

    it('counts the auto_connect deferrals again after a hold, so the fallback does not fire at once (#231)', async () => {
      const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
      // No scale_mac: the ESP32 knows nothing, so the third advertisement falls
      // back to a host-initiated session.
      const watcher = await setup({ autoConnect: true });
      scan();
      scan();
      await advance(10);
      scan();
      await advance(10);
      expect(lines(warn).filter((l) => l.includes('falling back'))).toHaveLength(1);
      rejected();
      await advance(60_000);
      const heldAt = Date.now();
      expect(connects()).toEqual([MAC]);
      expect(configs()).toEqual([]);

      await advance(heldAt + HOLD_MS + 1 - Date.now());
      scan();
      await advance(10);
      expect(connects()).toEqual([MAC]);
      expect(lines(debug).filter((l) => l.includes('(defer 1/3)')).length).toBeGreaterThan(1);
      expect(lines(warn).filter((l) => l.includes('falling back'))).toHaveLength(1);
      await watcher.stop();
    });

    // Publishing an empty set would wipe the retained list, other scales included.
    it('publishes no config for a held scale it never discovered, and still does not connect', async () => {
      vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const watcher = await setup({ autoConnect: true });
      await autonomousThenQuiet();
      // Past the #231 fallback count.
      for (let i = 0; i < 4; i++) {
        scan();
        await advance(10);
      }
      expect(configs()).toEqual([]);
      expect(connects()).toEqual([]);
      await watcher.stop();
      expect(configs()).toEqual([]);
    });

    it.each([
      ['starts', 0, 900, true],
      ['does not start', 900, 0, false],
    ])(
      'reads the delay when the session ends: a hold %s after the value went %s -> %s',
      async (_what, atStart, atEnd, held) => {
        const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
        vi.spyOn(bleLog, 'info').mockImplementation(() => {});
        delay.sec = atStart;
        const watcher = await setup({ autoConnect: false, target: MAC });
        scan();
        await advance(10);
        rejected();
        delay.sec = atEnd;
        await advance(60_000);

        await advance(5_000);
        scan();
        await advance(10);
        expect(connects()).toEqual(held ? [MAC] : [MAC, MAC]);
        expect(lines(warn).filter((l) => l.includes('GATT reading failed for'))).toHaveLength(
          held ? 0 : 1,
        );
        await watcher.stop();
      },
    );

    it('keeps a running hold when the value is lowered to 0 meanwhile', async () => {
      vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const watcher = await setup({ autoConnect: false, target: MAC });
      const heldAt = await heardThenQuiet();
      delay.sec = 0;
      await advance(heldAt + 100_000 - Date.now());
      scan();
      await advance(10);
      expect(connects()).toEqual([MAC]);
      await watcher.stop();
    });

    it('stop() during a hold gives the scale back to the ESP32 before it closes the client', async () => {
      vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const { getHeldMacs } = await import('../../src/ble/handler-mqtt-proxy/client.js');
      const watcher = await setup({ autoConnect: false, target: MAC });
      await heardThenQuiet();
      expect(configs().at(-1)).toMatchObject({ scales: [] });
      expect(getHeldMacs()).toEqual([MAC]);

      await watcher.stop();

      expect(configs().at(-1)).toMatchObject({ scales: [MAC] });
      expect(getHeldMacs()).toEqual([]);
      const lastConfigCall = (mockClient.publishAsync as Mock).mock.invocationCallOrder.at(-1)!;
      expect(mockClient.endAsync.mock.invocationCallOrder[0]).toBeGreaterThan(lastConfigCall);
    });

    it('does not hold a scale after a reading, and a session after it that goes quiet holds it (D058)', async () => {
      const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const notify = { on: true };
      const watcher = await setup({ autoConnect: false, target: MAC, notify });

      const reading = watcher.nextReading();
      scan();
      await advance(10);
      expect((await reading).reading.weight).toBe(90);
      expect(configs().at(-1)).toMatchObject({ scales: [MAC] });
      expect(lines(info).filter((l) => l.includes('not connecting to it'))).toEqual([]);

      // No distance after a reading: the next advertisement connects at once.
      notify.on = false;
      scan();
      await advance(10);
      expect(connects()).toEqual([MAC, MAC]);
      rejected();
      await advance(60_000);

      expect(lines(info).filter((l) => l.includes('not connecting to it'))).toHaveLength(1);
      // The D058 line is still there, and nothing warns.
      expect(
        lines(info).filter((l) => /session opened \d+\.\d s after the last reading/.test(l)),
      ).toHaveLength(1);
      expect(lines(warn).filter((l) => l.includes('failed for'))).toEqual([]);
      await watcher.stop();
    });

    it('hands the hook the tagged idle timeout on both paths', async () => {
      vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      const hook = vi.fn(() => undefined);
      const watcher = await setup({ autoConnect: true, target: MAC, hold: hook });
      autonomous();
      await advance(10);
      rejected();
      await advance(60_000);
      await watcher.stop();

      const hostWatcher = await setup({ autoConnect: false, target: MAC, hold: hook });
      await heardThenQuiet();
      await hostWatcher.stop();

      expect(hook).toHaveBeenCalledTimes(2);
      for (const [err] of hook.mock.calls as unknown as unknown[][]) {
        expect(err).toBeInstanceOf(SessionTimeoutError);
        expect((err as SessionTimeoutError).reason).toBe('idle');
        expect(bleFailureKind(err)).toBe('no-reading');
      }
    });

    it('holds per scale: another scale is still connected, and its advertisements are not ignored', async () => {
      vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      // No scale_mac: it filters the batch down to its own scale.
      const watcher = await setup({ autoConnect: false });
      await heardThenQuiet();
      // The slot is free here, so a hold that did not work would connect again;
      // asked before the other scale's session occupies the slot.
      scan();
      await advance(10);
      expect(connects()).toEqual([MAC]);
      scan(OTHER);
      await advance(10);
      expect(connects()).toEqual([MAC, OTHER]);
      await watcher.stop();
    });

    it('keeps a held scale out of the list when another scale registers, and leaves autoConnect alone', async () => {
      vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const watcher = await setup({ autoConnect: true, target: MAC });
      await autonomousThenQuiet();

      await registerScaleMac(MQTT_PROXY_CONFIG, OTHER);
      const last = configs().at(-1)!;
      expect(last.scales).toEqual([OTHER]);
      expect(last).not.toHaveProperty('autoConnect');

      // Next to a scale read from its advertisements the held one is not mixed into `passive`.
      await registerScaleMac(
        MQTT_PROXY_CONFIG,
        '77:88:99:AA:BB:CC',
        createPassiveAdapter('complete'),
      );
      expect(configs().at(-1)).toMatchObject({
        scales: [OTHER, '77:88:99:AA:BB:CC'],
        passive: ['77:88:99:AA:BB:CC'],
      });
      await watcher.stop();
    });

    it.each([
      [
        'a session that heard nothing',
        async () => {
          scan();
          await advance(70_000);
        },
      ],
      [
        'the session cap',
        async () => {
          scan();
          await advance(10);
          for (let t = 0; t < 90_000; t += 30_000) {
            rejected();
            await advance(30_000);
          }
        },
      ],
      [
        'a disconnect by the scale after a frame',
        async () => {
          scan();
          await advance(10);
          rejected();
          await advance(1_000);
          mockClient._simulateMessage(`${PREFIX}/disconnected`, '');
          await advance(10);
        },
      ],
    ])('does not hold after %s', async (_what, drive) => {
      const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const watcher = await setup({ autoConnect: false, target: MAC });
      await drive();
      expect(lines(warn).filter((l) => l.includes('GATT reading failed for'))).toHaveLength(1);
      expect(configs().at(-1)).toMatchObject({ scales: [MAC] });
      scan();
      await advance(10);
      expect(connects()).toEqual([MAC, MAC]);
      await watcher.stop();
    });

    it('with the delay at 0 nothing changes: the same warning and no hold', async () => {
      const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      delay.sec = 0;
      const watcher = await setup({ autoConnect: false, target: MAC });
      await heardThenQuiet();
      expect(lines(warn)).toContain(`GATT reading failed for ${MAC}: ${TIMEOUT_LINE}`);
      expect(lines(info).filter((l) => l.includes('not connecting to it'))).toEqual([]);
      expect(configs().at(-1)).toMatchObject({ scales: [MAC] });
      scan();
      await advance(10);
      expect(connects()).toEqual([MAC, MAC]);
      await watcher.stop();
    });

    it('lets an autonomous connect through while the scale is held, and a session without a reading holds it again', async () => {
      const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
      const watcher = await setup({ autoConnect: true, target: MAC });
      const heldAt = await autonomousThenQuiet();

      // Firmware that has not seen the hold: it connects anyway.
      await advance(100_000);
      autonomous();
      await advance(10);
      expect(lines(debug)).toContain(
        `Autonomous connect for ${MAC} while it is held back, running the session`,
      );
      rejected();
      await advance(60_000);
      expect(lines(info).filter((l) => l.includes('not connecting to it'))).toHaveLength(2);

      // The restarted hold, not the first, decides when the scale is given back.
      await advance(heldAt + HOLD_MS + 1_000 - Date.now());
      scan();
      await advance(10);
      expect(configs().at(-1)).toMatchObject({ scales: [] });
      await watcher.stop();
    });

    it('retries giving the scale back on the next advertisement when the publish fails', async () => {
      vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
      const { getHeldMacs } = await import('../../src/ble/handler-mqtt-proxy/client.js');
      const watcher = await setup({ autoConnect: false, target: MAC });
      const heldAt = await heardThenQuiet();

      failConfigPublishes(1);
      await advance(heldAt + HOLD_MS + 1 - Date.now());
      scan();
      await advance(10);
      // The attempt was made and failed: the scale is still counted as held.
      expect(configs()).toHaveLength(1);
      expect(getHeldMacs()).toEqual([MAC]);
      expect(lines(debug).some((l) => l.includes(`Could not give ${MAC} back to the ESP32`))).toBe(
        true,
      );

      scan();
      await advance(10);
      expect(configs()).toHaveLength(2);
      expect(configs().at(-1)).toMatchObject({ scales: [MAC] });
      expect(getHeldMacs()).toEqual([]);
      await watcher.stop();
    });

    it('retries after a release publish that never settles', async () => {
      vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const { getHeldMacs } = await import('../../src/ble/handler-mqtt-proxy/client.js');
      const watcher = await setup({ autoConnect: false, target: MAC });
      const heldAt = await heardThenQuiet();

      stallConfigPublish();
      await advance(heldAt + HOLD_MS + 1 - Date.now());
      scan();
      await advance(5_000);
      expect(getHeldMacs()).toEqual([MAC]);
      expect(configs()).toHaveLength(1);

      scan();
      await advance(10);
      expect(configs()).toHaveLength(2);
      expect(configs().at(-1)).toMatchObject({ scales: [MAC] });
      expect(getHeldMacs()).toEqual([]);
      await watcher.stop();
    });

    it('keeps a new hold that started while the release was still publishing', async () => {
      const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
      const { getHeldMacs } = await import('../../src/ble/handler-mqtt-proxy/client.js');
      const watcher = await setup({ autoConnect: true, target: MAC });
      const heldAt = await autonomousThenQuiet();

      // A session already running when the first hold runs out, ending 1 s after it.
      await advance(heldAt + HOLD_MS - 59_000 - Date.now());
      autonomous();
      await advance(10);
      rejected();
      await advance(heldAt + HOLD_MS + 1 - Date.now());
      const letThrough = stallConfigPublish();
      scan();
      await advance(2_000);
      expect(lines(info).filter((l) => l.includes('not connecting to it'))).toHaveLength(2);

      letThrough();
      await advance(10);
      scan();
      await advance(10);
      expect(connects()).toEqual([]);
      expect(getHeldMacs()).toEqual([MAC]);
      expect(configs().at(-1)).toMatchObject({ scales: [] });
      expect(lines(debug)).not.toContain(`The hold on ${MAC} has ended`);
      await watcher.stop();
    });

    it('lists the scale again on the next start when the release at stop() failed', async () => {
      vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
      const { getHeldMacs } = await import('../../src/ble/handler-mqtt-proxy/client.js');
      const watcher = await setup({ autoConnect: false, target: MAC });
      await heardThenQuiet();
      failConfigPublishes(1);
      await watcher.stop();
      expect(getHeldMacs()).toEqual([MAC]);

      const next = await setup({ autoConnect: false, target: MAC });
      expect(configs().at(-1)).toMatchObject({ scales: [MAC] });
      expect(getHeldMacs()).toEqual([]);
      await next.stop();
    });

    // A dual-mode scale, or a reload that swaps the adapter, makes the next
    // advertisement something other than a GATT candidate. The scale must still
    // be handed back, or it stays out of the retained list for good.
    it('gives the scale back on a broadcast advertisement too, and still reads it', async () => {
      vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const watcher = await setup({ autoConnect: false, target: MAC });
      const heldAt = await heardThenQuiet();
      expect(configs().at(-1)).toMatchObject({ scales: [] });

      watcher.updateConfig({
        adapters: [createBroadcastAdapter()],
        targetMac: MAC,
        profile: PROFILE,
      });
      await advance(heldAt + HOLD_MS + 1 - Date.now());
      const reading = watcher.nextReading();
      mockClient._simulateMessage(
        `${PREFIX}/scan/results`,
        JSON.stringify([
          {
            address: MAC,
            name: 'x',
            rssi: -50,
            services: [],
            manufacturer_id: 0xffff,
            manufacturer_data: mfrHex(7500),
          },
        ]),
      );
      await advance(10);
      expect((await reading).reading.weight).toBe(75);
      expect(configs().at(-1)).toMatchObject({ scales: [MAC] });
      await watcher.stop();
    });

    // The deferral counter is reset once, when the hold really ends. A reset on
    // every retry would keep it at one while the broker refuses, and the
    // fallback of #231 would never fire.
    it('keeps counting deferrals while the release keeps failing, so the #231 fallback still fires', async () => {
      const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const watcher = await setup({ autoConnect: true, target: MAC });
      const heldAt = await autonomousThenQuiet();

      failConfigPublishes(Infinity);
      await advance(heldAt + HOLD_MS + 1 - Date.now());
      for (let i = 0; i < 2; i++) {
        scan();
        await advance(10);
      }
      expect(connects()).toEqual([]);
      scan();
      await advance(10);
      expect(lines(warn).filter((l) => l.includes('falling back'))).toHaveLength(1);
      expect(connects()).toEqual([MAC]);
      await watcher.stop();
    });

    it('starts counting deferrals again once the release has gone through', async () => {
      const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
      const watcher = await setup({ autoConnect: true, target: MAC });
      const heldAt = await autonomousThenQuiet();

      // First attempt fails, the second goes through between the 2nd and 3rd advertisement.
      failConfigPublishes(1);
      await advance(heldAt + HOLD_MS + 1 - Date.now());
      for (let i = 0; i < 3; i++) {
        scan();
        await advance(10);
      }
      expect(lines(warn).filter((l) => l.includes('falling back'))).toEqual([]);
      expect(lines(debug).filter((l) => l.includes('(defer 1/3)'))).toHaveLength(2);
      expect(connects()).toEqual([]);
      await watcher.stop();
    });

    // The session ends after stop() began: nothing may start a hold, because
    // nobody would hand the scale back.
    it('starts no hold for a session that ends after stop() was called', async () => {
      vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      const { getHeldMacs } = await import('../../src/ble/handler-mqtt-proxy/client.js');
      const watcher = await setup({ autoConnect: false, target: MAC });
      scan();
      await advance(10);
      rejected();
      await advance(1_000);

      await watcher.stop();
      const configsAtStop = configs().length;
      await advance(70_000);

      expect(configs()).toHaveLength(configsAtStop);
      expect(getHeldMacs()).toEqual([]);
    });

    it('starts no hold for a session that ends while stop() is still unsubscribing', async () => {
      vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      const { getHeldMacs } = await import('../../src/ble/handler-mqtt-proxy/client.js');
      const watcher = await setup({ autoConnect: false, target: MAC });
      scan();
      await advance(10);
      rejected();
      const configsBefore = configs().length;
      const disconnects = () => published().filter((c) => c[0] === `${PREFIX}/disconnect`).length;
      // The first unsubscribe outlasts the session's idle timeout; the rest answer at once.
      mockClient.unsubscribeAsync.mockImplementationOnce(
        () => new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 70_000)),
      );
      // The session is still running when stop() is called.
      expect(disconnects()).toBe(0);

      let settled = false;
      const stopped = watcher.stop().then(() => {
        settled = true;
      });
      await advance(60_000);
      // It ended on its idle timeout while stop() was still unsubscribing.
      expect(disconnects()).toBe(1);
      expect(settled).toBe(false);
      await advance(10_000);
      await stopped;

      expect(configs()).toHaveLength(configsBefore);
      expect(getHeldMacs()).toEqual([]);
    });

    it.each([
      ['refuses the publish', false],
      ['never answers the publish', true],
    ])('still holds, and still disconnects, when the broker %s', async (_what, hangs) => {
      const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
      const watcher = await setup({ autoConnect: false, target: MAC });
      const wired = mockClient.publishAsync;
      mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
        if (topic === `${PREFIX}/config`) {
          if (hangs) return new Promise<undefined>(() => {});
          throw new Error('broker busy');
        }
        return wired(topic, payload);
      });
      const disconnects = () => published().filter((c) => c[0] === `${PREFIX}/disconnect`).length;

      scan();
      await advance(10);
      rejected();
      await advance(60_000);
      expect(lines(info).filter((l) => l.includes('not connecting to it'))).toHaveLength(1);
      // A refused publish costs nothing; a silent one costs at most 5 s.
      expect(disconnects()).toBe(hangs ? 0 : 1);
      await advance(5_000);
      expect(disconnects()).toBe(1);

      scan();
      await advance(10);
      expect(connects()).toEqual([MAC]);
      // The shutdown release meets the same broker and gives up after 2 s.
      const stopped = watcher.stop();
      await advance(3_000);
      await stopped;
    });

    it('ends a hold when the clock steps back instead of stretching it', async () => {
      vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      const watcher = await setup({ autoConnect: false, target: MAC });
      await heardThenQuiet();
      vi.setSystemTime(Date.now() - 3_600_000);
      scan();
      await advance(10);
      expect(connects()).toEqual([MAC, MAC]);
      expect(configs().at(-1)).toMatchObject({ scales: [MAC] });
      await watcher.stop();
    });
  });

  describe('listener leaks on abnormal teardown', () => {
    it('autonomous session timeout releases the notification listeners', async () => {
      vi.useFakeTimers();
      try {
        const adapter = createGattAdapter();
        const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter], undefined, PROFILE);
        await watcher.start();
        const baseline = (mockClient._listeners.get('message') ?? []).length;

        // ESP32 reports an autonomous connect; the scale then never sends a frame.
        mockClient._simulateMessage(
          `${PREFIX}/connected`,
          JSON.stringify({
            autonomous: true,
            address: 'AA:BB:CC:DD:EE:FF',
            chars: [
              { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
              { uuid: GATT_WRITE_UUID, properties: ['write'] },
            ],
          }),
        );
        await vi.advanceTimersByTimeAsync(10);
        expect((mockClient._listeners.get('message') ?? []).length).toBeGreaterThan(baseline);

        // 60 s of silence must tear the whole session down: a leaked
        // notify listener on the persistent client re-processes every later
        // notification and compounds with each timed-out session.
        await vi.advanceTimersByTimeAsync(60_000);
        expect((mockClient._listeners.get('message') ?? []).length).toBe(baseline);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a start() that fails mid-subscribe leaves no listeners behind (#404)', async () => {
      const adapter = createGattAdapter();

      const lifecycleCount = () =>
        (['reconnect', 'offline', 'error', 'connect'] as const).reduce(
          (n, event) => n + (mockClient._listeners.get(event) ?? []).length,
          0,
        );
      const before = lifecycleCount();

      // A broker that connects and then refuses one subscribe: an ACL denial
      // looks exactly like this, and start() runs once per loop iteration.
      mockClient.subscribeAsync = vi.fn(async (topic: string) => {
        if (topic === `${PREFIX}/connected`) throw new Error('not authorized');
        return [];
      });

      const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [adapter], undefined, PROFILE);
      await expect(watcher.start()).rejects.toThrow('not authorized');
      await expect(watcher.start()).rejects.toThrow('not authorized');
      await expect(watcher.start()).rejects.toThrow('not authorized');

      // Four handlers per failed start used to stay on the persistent client,
      // unrecoverable because the next start() reassigned the list holding them.
      expect(lifecycleCount()).toBe(before);
      expect((mockClient._listeners.get('message') ?? []).length).toBe(0);

      // The two subscribes that DID take are unsubscribed, once per attempt.
      const unsubscribed = mockClient.unsubscribeAsync.mock.calls.map((c: unknown[]) => c[0]);
      expect(unsubscribed).toContain(`${PREFIX}/scan/results`);
      expect(unsubscribed).toContain(`${PREFIX}/status`);
      expect(unsubscribed).not.toContain(`${PREFIX}/connected`);
    });

    it('MqttBleDevice.fireDisconnect runs the session callback exactly once (#404)', async () => {
      const { MqttBleDevice } = await import('../../src/ble/handler-mqtt-proxy/gatt.js');
      const { topics } = await import('../../src/ble/handler-mqtt-proxy/topics.js');
      const t = topics('ble-proxy', 'esp32-test');

      const device = new MqttBleDevice(mockClient as never, t.disconnected);
      const cb = vi.fn();
      device.onDisconnect(cb);

      // The abandonment path fires it, and the ESP32's own disconnect frame can
      // land afterwards. Re-entering a settled session is what the latch stops.
      device.fireDisconnect();
      device.fireDisconnect();
      mockClient._simulateMessage(t.disconnected, '');

      expect(cb).toHaveBeenCalledTimes(1);
      device.cleanup();
    });

    it('MqttBleChar.subscribe removes its listener when setup fails', async () => {
      const { MqttBleChar } = await import('../../src/ble/handler-mqtt-proxy/gatt.js');
      mockClient.subscribeAsync = vi.fn(async () => {
        throw new Error('broker down');
      });
      const char = new MqttBleChar(mockClient as never, PREFIX, 'somechar');
      await expect(char.subscribe(() => {})).rejects.toThrow('broker down');
      expect(mockClient._listeners.get('message') ?? []).toHaveLength(0);
    });

    it('mqttGattConnect timeout removes its response handler', async () => {
      vi.useFakeTimers();
      try {
        const { mqttGattConnect } = await import('../../src/ble/handler-mqtt-proxy/gatt.js');
        const { topics } = await import('../../src/ble/handler-mqtt-proxy/topics.js');
        const t = topics('ble-proxy', 'esp32-test');
        const pending = mqttGattConnect(mockClient as never, t, 'AA:BB:CC:DD:EE:FF', 0);
        const rejection = expect(pending).rejects.toThrow('GATT connect timeout');
        await vi.advanceTimersByTimeAsync(30_000);
        await rejection;
        expect(mockClient._listeners.get('message') ?? []).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

// Characterization of the GATT session policy on every mqtt-proxy path (arch
// wave 2). Single-shot: idle and cap from readingTimeoutMs, a hold moves the
// cap, the abort signal does not end the session. Watcher (host and
// autonomous): 60 s idle and a 90 s cap a hold does not move, which hands the
// held weight over instead.
describe('mqtt-proxy GATT session policy', () => {
  const MAC = 'AA:BB:CC:DD:EE:FF';
  const CHARS = [
    { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
    { uuid: GATT_WRITE_UUID, properties: ['write'] },
  ];
  const rejected = (): void =>
    mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, Buffer.from([0x10]));
  const weighIn = (): void => {
    const buf = Buffer.alloc(4);
    buf.writeUInt16LE(8000, 0);
    buf.writeUInt16LE(450, 2);
    mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, buf);
  };
  const holding = (holdMs: number): ScaleAdapter => ({
    ...createGattAdapter(),
    completionHoldMs: holdMs,
    isFinal: () => false,
  });

  function answerConnect(): void {
    const origPublish = mockClient.publishAsync;
    mockClient.publishAsync = vi.fn(async (topic: string, payload?: string | Buffer) => {
      if (topic === `${PREFIX}/connect`) {
        queueMicrotask(() =>
          mockClient._simulateMessage(`${PREFIX}/connected`, JSON.stringify({ chars: CHARS })),
        );
      }
      return origPublish(topic, payload);
    });
  }

  describe('single-shot', () => {
    const IDLE_MS = 5_000;

    async function session(
      adapter: ScaleAdapter,
      drive: (ac: AbortController) => Promise<void>,
    ): Promise<{ result: unknown; atMs: number }> {
      vi.useFakeTimers();
      try {
        mockClient.subscribeAsync = vi.fn(async (topic: string) => {
          if (topic === `${PREFIX}/status`) {
            queueMicrotask(() => mockClient._simulateMessage(`${PREFIX}/status`, 'online'));
          }
          if (topic === `${PREFIX}/scan/results`) {
            queueMicrotask(() =>
              mockClient._simulateMessage(
                `${PREFIX}/scan/results`,
                JSON.stringify([{ address: MAC, name: 'GattScale', rssi: -50, services: [] }]),
              ),
            );
          }
          return [];
        });
        answerConnect();
        const ac = new AbortController();
        const t0 = Date.now();
        let atMs = -1;
        const outcome = scanAndReadRaw({
          adapters: [adapter],
          profile: PROFILE,
          mqttProxy: MQTT_PROXY_CONFIG,
          readingTimeoutMs: IDLE_MS,
          abortSignal: ac.signal,
        })
          .then(
            (r) => r,
            (e: unknown) => e,
          )
          .finally(() => (atMs = Date.now() - t0));
        await vi.advanceTimersByTimeAsync(0);
        await drive(ac);
        return { result: await outcome, atMs };
      } finally {
        vi.useRealTimers();
      }
    }

    it('ends a session that keeps sending rejected frames at 3 x idle, untagged', async () => {
      const { result, atMs } = await session(createGattAdapter(), async () => {
        for (let i = 0; i < 8; i++) {
          rejected();
          await vi.advanceTimersByTimeAsync(IDLE_MS / 2);
        }
      });
      expect(result).toBeInstanceOf(SessionTimeoutError);
      expect((result as Error).message).toBe('GATT session cap exceeded');
      expect(atMs).toBe(3 * IDLE_MS);
      expect(bleFailureKind(result)).toBeUndefined();
    });

    it('lets a composition hold run past the cap', async () => {
      const { result, atMs } = await session(holding(4 * IDLE_MS), async () => {
        weighIn();
        await vi.advanceTimersByTimeAsync(5 * IDLE_MS);
      });
      expect(result).toMatchObject({ reading: { weight: 80 } });
      expect(atMs).toBe(4 * IDLE_MS);
    });

    it('does not end the GATT session on the abort signal', async () => {
      const { result } = await session(createGattAdapter(), async (ac) => {
        ac.abort(new Error('shutdown'));
        await vi.advanceTimersByTimeAsync(1_000);
        weighIn();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result).toMatchObject({ reading: { weight: 80 } });
    });
  });

  for (const path of ['host', 'autonomous'] as const) {
    describe(`watcher, ${path} connect`, () => {
      const kind = path === 'host' ? 'GATT reading' : 'Autonomous GATT reading';
      const label = path === 'host' ? MAC : `${MAC} (autonomous)`;

      async function session(
        adapter: ScaleAdapter,
        drive: () => Promise<unknown>,
      ): Promise<{ warns: string[]; reading: RawReadingLike | null; atMs: number }> {
        vi.useFakeTimers();
        const warns: string[] = [];
        let t0 = 0;
        vi.spyOn(bleLog, 'warn').mockImplementation(
          (m) => void warns.push(`${Date.now() - t0} ms: ${String(m)}`),
        );
        try {
          const config = { ...MQTT_PROXY_CONFIG, auto_connect: path === 'autonomous' };
          const watcher = new ReadingWatcher(config, [adapter], undefined, PROFILE);
          await watcher.start();
          answerConnect();
          t0 = Date.now();
          let reading: RawReadingLike | null = null;
          let atMs = -1;
          void watcher.nextReading().then((r) => {
            reading = r;
            atMs = Date.now() - t0;
          });
          if (path === 'host') {
            mockClient._simulateMessage(
              `${PREFIX}/scan/results`,
              JSON.stringify([{ address: MAC, name: 'GattScale', rssi: -50, services: [] }]),
            );
          } else {
            mockClient._simulateMessage(
              `${PREFIX}/connected`,
              JSON.stringify({ autonomous: true, address: MAC, chars: CHARS }),
            );
          }
          await vi.advanceTimersByTimeAsync(0);
          await drive();
          await watcher.stop();
          return { warns: warns.filter((w) => w.includes(`: ${kind} failed`)), reading, atMs };
        } finally {
          vi.useRealTimers();
        }
      }

      it('ends a silent session on the 60 s idle timeout', async () => {
        const { warns } = await session(createGattAdapter(), () =>
          vi.advanceTimersByTimeAsync(65_000),
        );
        expect(warns).toEqual([
          `60000 ms: ${kind} failed for ${MAC}: GATT reading timeout for ${label}`,
        ]);
      });

      it('ends a session that keeps sending rejected frames at the 90 s cap', async () => {
        const { warns } = await session(createGattAdapter(), async () => {
          for (let t = 0; t < 90_000; t += 30_000) {
            rejected();
            await vi.advanceTimersByTimeAsync(30_000);
          }
        });
        expect(warns).toEqual([
          `90000 ms: ${kind} failed for ${MAC}: GATT session cap exceeded for ${label}`,
        ]);
      });

      it('hands a held weight over at the 90 s cap, which the hold does not move', async () => {
        const { reading, atMs } = await session(holding(120_000), async () => {
          weighIn();
          await vi.advanceTimersByTimeAsync(125_000);
        });
        expect(reading).toMatchObject({ reading: { weight: 80 } });
        expect(atMs).toBe(90_000);
      });
    });
  }
});

/** What nextReading resolves with, as far as these tests look at it. */
type RawReadingLike = { reading: ScaleReading };

// ─── Malformed input from the proxy topics ───────────────────────────────────

describe('malformed input from the proxy topics', () => {
  const T = {
    base: PREFIX,
    status: `${PREFIX}/status`,
    scanResults: `${PREFIX}/scan/results`,
    config: `${PREFIX}/config`,
    beep: `${PREFIX}/beep`,
    connect: `${PREFIX}/connect`,
    connected: `${PREFIX}/connected`,
    disconnect: `${PREFIX}/disconnect`,
    disconnected: `${PREFIX}/disconnected`,
    error: `${PREFIX}/error`,
  };
  const MALFORMED: Array<[string, string | Buffer]> = [
    ['null', 'null'],
    ['an empty array', '[]'],
    ['a string', '"x"'],
    ['a number', '5'],
    ['true', 'true'],
    ['an empty object', '{}'],
    ['an autonomous connect without chars', '{"autonomous":true}'],
    ['an autonomous connect with a numeric address', '{"autonomous":true,"address":5}'],
    ['a char that is null', '{"chars":[null]}'],
    ['binary garbage', Buffer.from([0xff, 0xfe, 0x00, 0x7b, 0x80, 0x1b])],
    ['a 70 KB string', JSON.stringify('x'.repeat(70 * 1024))],
  ];
  const TOPICS = [
    'connected',
    'scan/results',
    'status',
    'error',
    'disconnected',
    `notify/${GATT_NOTIFY_UUID}`,
  ];

  beforeEach(() => {
    _resetPeerInput();
    vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
    vi.spyOn(bleLog, 'info').mockImplementation(() => {});
    vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
  });

  /** Run a host-initiated GATT connect; `reply` plays the ESP32's answer to the connect command. */
  async function connectWith(reply: string | Buffer, drive?: () => void) {
    const { mqttGattConnect } = await import('../../src/ble/handler-mqtt-proxy/gatt.js');
    let thrown: unknown;
    mockClient.publishAsync = vi.fn(async (topic: string) => {
      if (topic === T.connect) {
        queueMicrotask(() => {
          try {
            mockClient._simulateMessage(T.connected, reply);
            drive?.();
          } catch (err) {
            thrown = err;
          }
        });
      }
    });
    const result = mqttGattConnect(
      mockClient as unknown as Parameters<typeof mqttGattConnect>[0],
      T,
      'AA:BB:CC:DD:EE:FF',
      0,
    );
    return { result, thrown: () => thrown };
  }

  it('a live null on connected during mqttGattConnect rejects the connect and throws nothing', async () => {
    const { result, thrown } = await connectWith('null');
    await expect(result).rejects.toThrow(/Invalid connected payload from ESP32/);
    expect(thrown()).toBeUndefined();
  });

  it.each(MALFORMED)('mqttGattConnect survives %s on connected', async (_label, payload) => {
    const { result, thrown } = await connectWith(payload);
    await result.catch(() => {});
    expect(thrown()).toBeUndefined();
  });

  it('keeps only the characteristics whose uuid is safe to put in a topic', async () => {
    const { result } = await connectWith(
      JSON.stringify({
        chars: [
          { uuid: '#', properties: ['notify'] },
          { uuid: 'a/b', properties: [] },
          { uuid: '+', properties: [] },
          { uuid: GATT_NOTIFY_UUID, properties: ['notify'] },
        ],
      }),
    );
    const { charMap } = await result;
    expect([...charMap.keys()]).toEqual([GATT_NOTIFY_UUID]);
  });

  it.each(MALFORMED)('a running watcher survives %s on every topic', async (_label, payload) => {
    const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [createBroadcastAdapter()]);
    await watcher.start();
    for (const topic of TOPICS) {
      expect(() => mockClient._simulateMessage(`${PREFIX}/${topic}`, payload)).not.toThrow();
    }
    // Still alive: a valid batch afterwards is delivered.
    mockClient._simulateMessage(
      T.scanResults,
      JSON.stringify([
        {
          address: 'AA:BB:CC:DD:EE:FF',
          name: '',
          rssi: -50,
          services: [],
          manufacturer_id: 0xffff,
          manufacturer_data: mfrHex(7550),
        },
      ]),
    );
    expect((await watcher.nextReading()).reading.weight).toBe(75.5);
    await watcher.stop();
  });

  it.each(MALFORMED)('mqttScan survives %s on scan/results', async (_label, payload) => {
    const { mqttScan } = await import('../../src/ble/handler-mqtt-proxy/scan.js');
    mockClient.subscribeAsync = vi.fn(async (topic: string) => {
      if (topic === T.scanResults) {
        queueMicrotask(() => {
          // A valid batch follows, so a payload that is only skipped still ends the scan.
          expect(() => mockClient._simulateMessage(T.scanResults, payload)).not.toThrow();
          mockClient._simulateMessage(T.scanResults, '[]');
        });
      }
      return [];
    });
    await mqttScan(mockClient as unknown as Parameters<typeof mqttScan>[0], T).catch(() => {});
  });

  it('drops scan entries that are not objects or have no valid MAC and keeps the rest', async () => {
    const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [createBroadcastAdapter()]);
    await watcher.start();
    const frame = (address: unknown, kg: number) => ({
      address,
      name: '',
      rssi: -50,
      services: [],
      manufacturer_id: 0xffff,
      manufacturer_data: mfrHex(kg),
    });
    mockClient._simulateMessage(
      T.scanResults,
      JSON.stringify([
        null,
        { address: 'not-a-mac' },
        frame('AA:BB:CC:DD:EE:FF\x1b[2J', 6000),
        frame('11:22:33:44:55:66', 7550),
      ]),
    );
    expect((await watcher.nextReading()).reading.weight).toBe(75.5);
    const { getDiscoveredMacs } = await import('../../src/ble/handler-mqtt-proxy/client.js');
    expect(getDiscoveredMacs()).toEqual(['11:22:33:44:55:66']);
    for (const call of (mockClient.publishAsync as Mock).mock.calls) {
      if (call[0] === `${PREFIX}/config`) expect(String(call[1])).not.toContain('x1b');
    }
    await watcher.stop();
  });

  // A parser that throws on one entry must cost that entry, not the batch. The
  // real adapters never throw (0 of 43 on every frame length tried), so this
  // proves the isolation with a fake adapter, not a defect in a real one.
  it('isolates an entry that makes the adapter throw from the rest of the batch', async () => {
    const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [createBroadcastAdapter()]);
    await watcher.start();
    mockClient._simulateMessage(
      T.scanResults,
      JSON.stringify([
        {
          address: 'AA:BB:CC:DD:EE:01',
          name: '',
          rssi: -50,
          services: [],
          manufacturer_id: 0xffff,
          manufacturer_data: 'ff',
        },
        {
          address: 'AA:BB:CC:DD:EE:02',
          name: '',
          rssi: -50,
          services: [],
          manufacturer_id: 0xffff,
          manufacturer_data: mfrHex(7550),
        },
      ]),
    );
    expect((await watcher.nextReading()).reading.weight).toBe(75.5);
    // A throw after the entry parsed is a failure of ours, never "malformed peer data".
    const warned = vi.mocked(bleLog.warn).mock.calls.map((c) => String(c[0]));
    expect(warned.some((l) => l.includes('Ignored a malformed scan entry'))).toBe(false);
    await watcher.stop();
  });

  it('shows a status payload with control characters as one escaped line', async () => {
    const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [createBroadcastAdapter()]);
    await watcher.start();
    mockClient._simulateMessage(T.status, 'online\r\n2026-11-18 [BLE] FAKE\x1b[2J');
    const line = vi
      .mocked(bleLog.info)
      .mock.calls.map((c) => String(c[0]))
      .find((l) => l.startsWith('ESP32 status:'))!;
    expect(line).toBeDefined();
    expect(line).not.toMatch(/[\r\n\x1b]/);
    expect(line).toContain('\\x0d\\x0a');
    await watcher.stop();
  });

  it('shows an error payload with control characters escaped', async () => {
    mockClient.publishAsync = vi.fn(async (topic: string) => {
      if (topic === T.connect) {
        queueMicrotask(() =>
          mockClient._simulateMessage(
            T.error,
            JSON.stringify({ op: 'connect', message: 'bad\nline\x1b[2J' }),
          ),
        );
      }
    });
    const { mqttGattConnect } = await import('../../src/ble/handler-mqtt-proxy/gatt.js');
    await expect(
      mqttGattConnect(
        mockClient as unknown as Parameters<typeof mqttGattConnect>[0],
        T,
        'AA:BB:CC:DD:EE:FF',
        0,
      ),
    ).rejects.toThrow('ESP32 error: bad\\x0aline\\x1b[2J');
  });
});

// ─── Retained messages and listener guards ───────────────────────────────────

describe('retained messages and listener guards', () => {
  const RETAINED = { retain: true };
  const T = topics(MQTT_PROXY_CONFIG.topic_prefix, MQTT_PROXY_CONFIG.device_id);
  const frame = (kg: number) =>
    JSON.stringify([
      {
        address: 'AA:BB:CC:DD:EE:FF',
        name: '',
        rssi: -50,
        services: [],
        manufacturer_id: 0xffff,
        manufacturer_data: mfrHex(kg),
      },
    ]);

  beforeEach(() => {
    _resetPeerInput();
    vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
    vi.spyOn(bleLog, 'info').mockImplementation(() => {});
    vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
  });

  it('a watcher queues a live batch and ignores a retained one', async () => {
    const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [createBroadcastAdapter()]);
    await watcher.start();
    mockClient._simulateMessage(T.scanResults, frame(6000), RETAINED);
    mockClient._simulateMessage(T.scanResults, frame(7550), { retain: false });
    expect((await watcher.nextReading()).reading.weight).toBe(75.5);
    await watcher.stop();
  });

  it('a watcher ignores a retained connected payload and still logs a retained status', async () => {
    const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [createGattAdapter()]);
    await watcher.start();
    mockClient._simulateMessage(
      T.connected,
      JSON.stringify({
        autonomous: true,
        address: 'AA:BB:CC:DD:EE:FF',
        chars: [{ uuid: GATT_NOTIFY_UUID, properties: ['notify'] }],
      }),
      RETAINED,
    );
    expect(
      vi.mocked(bleLog.info).mock.calls.some((c) => String(c[0]).includes('autonomous connect')),
    ).toBe(false);
    mockClient._simulateMessage(T.status, 'online', RETAINED);
    expect(
      vi.mocked(bleLog.info).mock.calls.some((c) => String(c[0]) === 'ESP32 status: online'),
    ).toBe(true);
    await watcher.stop();
  });

  it('logs a replayed status once, and a changed one again', async () => {
    const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [createBroadcastAdapter()]);
    await watcher.start();
    const infoStatus = () =>
      vi.mocked(bleLog.info).mock.calls.filter((c) => String(c[0]).startsWith('ESP32 status:'));
    mockClient._simulateMessage(T.status, 'online', RETAINED);
    mockClient._simulateMessage(T.status, 'online', RETAINED);
    mockClient._simulateMessage(T.status, 'online', RETAINED);
    expect(infoStatus()).toHaveLength(1);
    mockClient._simulateMessage(T.status, 'offline');
    mockClient._simulateMessage(T.status, 'online');
    expect(infoStatus()).toHaveLength(3);
    await watcher.stop();
  });

  it('a single-shot scan waits past a retained null for the live batch', async () => {
    const { mqttScan } = await import('../../src/ble/handler-mqtt-proxy/scan.js');
    mockClient.subscribeAsync = vi.fn(async (topic: string) => {
      if (topic === T.scanResults) {
        queueMicrotask(() => {
          mockClient._simulateMessage(T.scanResults, 'null', RETAINED);
          mockClient._simulateMessage(T.scanResults, frame(6000), RETAINED);
          mockClient._simulateMessage(T.scanResults, frame(7550));
        });
      }
      return [];
    });
    const entries = await mqttScan(mockClient as unknown as Parameters<typeof mqttScan>[0], T);
    expect(entries).toHaveLength(1);
    expect(entries[0].manufacturer_data).toBe(mfrHex(7550));
  });

  it('mqttGattConnect does not take a retained connected payload for its answer', async () => {
    const { mqttGattConnect } = await import('../../src/ble/handler-mqtt-proxy/gatt.js');
    const chars = [{ uuid: GATT_NOTIFY_UUID, properties: ['notify'] }];
    mockClient.publishAsync = vi.fn(async (topic: string) => {
      if (topic === T.connect) {
        queueMicrotask(() => {
          mockClient._simulateMessage(T.connected, 'null', RETAINED);
          mockClient._simulateMessage(T.connected, JSON.stringify({ chars }));
        });
      }
    });
    const { charMap } = await mqttGattConnect(
      mockClient as unknown as Parameters<typeof mqttGattConnect>[0],
      T,
      'AA:BB:CC:DD:EE:FF',
      0,
    );
    expect([...charMap.keys()]).toEqual([GATT_NOTIFY_UUID]);
  });

  it('a retained disconnected does not end a session', async () => {
    const { MqttBleDevice } = await import('../../src/ble/handler-mqtt-proxy/gatt.js');
    const device = new MqttBleDevice(
      mockClient as unknown as ConstructorParameters<typeof MqttBleDevice>[0],
      T.disconnected,
    );
    const onDisconnect = vi.fn();
    device.onDisconnect(onDisconnect);
    mockClient._simulateMessage(T.disconnected, '', RETAINED);
    expect(onDisconnect).not.toHaveBeenCalled();
    mockClient._simulateMessage(T.disconnected, '');
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });

  it('an exception from the adapter parser does not escape the notification listener', async () => {
    const { MqttBleChar } = await import('../../src/ble/handler-mqtt-proxy/gatt.js');
    const char = new MqttBleChar(
      mockClient as unknown as ConstructorParameters<typeof MqttBleChar>[0],
      PREFIX,
      GATT_NOTIFY_UUID,
    );
    const onData = vi.fn(() => {
      throw new TypeError('parser blew up');
    });
    await char.subscribe(onData);
    expect(() =>
      mockClient._simulateMessage(`${PREFIX}/notify/${GATT_NOTIFY_UUID}`, Buffer.from([1])),
    ).not.toThrow();
    expect(onData).toHaveBeenCalledTimes(1);
    expect(
      vi
        .mocked(bleLog.warn)
        .mock.calls.some((c) =>
          String(c[0]).startsWith('Failed to handle a notification from the ESP32 proxy'),
        ),
    ).toBe(true);
  });
});

// ─── Bounded state ───────────────────────────────────────────────────────────

describe('scan entries with fresh addresses cannot grow the watcher state', () => {
  const T = topics(MQTT_PROXY_CONFIG.topic_prefix, MQTT_PROXY_CONFIG.device_id);
  const mac = (i: number) =>
    `AA:BB:CC:${(i >> 8).toString(16).padStart(2, '0')}:${(i & 0xff).toString(16).padStart(2, '0')}:01`;

  beforeEach(() => {
    _resetPeerInput();
    vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
    vi.spyOn(bleLog, 'info').mockImplementation(() => {});
    vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
  });

  it('200 broadcast frames with fresh addresses leave at most 64 known scales', async () => {
    const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [createBroadcastAdapter()]);
    await watcher.start();
    const { getDiscoveredMacs } = await import('../../src/ble/handler-mqtt-proxy/client.js');
    mockClient._simulateMessage(
      T.scanResults,
      JSON.stringify(
        Array.from({ length: 200 }, (_, i) => ({
          address: mac(i),
          name: '',
          rssi: -50,
          services: [],
          manufacturer_id: 0xffff,
          manufacturer_data: mfrHex(7000 + i),
        })),
      ),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(getDiscoveredMacs().length).toBeLessThanOrEqual(64);
    const configs = (mockClient.publishAsync as Mock).mock.calls.filter((c) => c[0] === T.config);
    expect(configs.length).toBeGreaterThan(0);
    for (const call of configs) {
      expect(
        (JSON.parse(String(call[1])) as { scales: string[] }).scales.length,
      ).toBeLessThanOrEqual(64);
    }
    await watcher.stop();
  });

  it('200 GATT candidates leave at most 64 deferral counters', async () => {
    const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [createGattAdapter()]);
    await watcher.start();
    mockClient._simulateMessage(
      T.scanResults,
      JSON.stringify(
        Array.from({ length: 200 }, (_, i) => ({
          address: mac(i),
          name: 'GattScale',
          rssi: -50,
          services: [],
        })),
      ),
    );
    const { deferCounts } = watcher as unknown as { deferCounts: Map<string, number> };
    expect(deferCounts.size).toBeLessThanOrEqual(64);
    expect(deferCounts.size).toBeGreaterThan(0);
    await watcher.stop();
  });

  it('a scale that fell out of the set is registered again by its next reading', async () => {
    const watcher = new ReadingWatcher(MQTT_PROXY_CONFIG, [createBroadcastAdapter()]);
    await watcher.start();
    const { getDiscoveredMacs, addDiscoveredMac } =
      await import('../../src/ble/handler-mqtt-proxy/client.js');
    const reading = (weight: number) =>
      mockClient._simulateMessage(
        T.scanResults,
        JSON.stringify([
          {
            address: mac(5000),
            name: '',
            rssi: -50,
            services: [],
            manufacturer_id: 0xffff,
            manufacturer_data: mfrHex(weight),
          },
        ]),
      );
    reading(7550);
    await new Promise((r) => setTimeout(r, 20));
    expect(getDiscoveredMacs()).toContain(mac(5000).toUpperCase());
    for (let i = 0; i < 100; i++) addDiscoveredMac(mac(1000 + i));
    expect(getDiscoveredMacs()).not.toContain(mac(5000).toUpperCase());
    reading(7560); // another weight: the same one inside the dedup window is dropped
    await new Promise((r) => setTimeout(r, 20));
    expect(getDiscoveredMacs()).toContain(mac(5000).toUpperCase());
    await watcher.stop();
  });
});
