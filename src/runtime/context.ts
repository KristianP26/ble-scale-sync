import type {
  AppConfig,
  MqttProxyConfig,
  EsphomeProxyConfig,
  HaBluetoothConfig,
  WeightUnit,
} from '../config/schema.js';
import type { BleHandlerName } from '../ble/types.js';
import type { ConfigSource } from '../config/load.js';
import { resolveExportQueuePath } from './export-queue.js';
import { restoreReplayAnchors } from './replay-anchors.js';
import { isPlausibleWeight } from '../interfaces/reading-weight.js';
import { createLogger } from '../logger.js';
import type { UserConfig } from '../config/schema.js';
import type { ResolvedRuntimeConfig } from '../config/resolve.js';
import type { EmbeddedBrokerHandle } from '../ble/embedded-broker.js';
import type { Exporter } from '../interfaces/exporter.js';
import type { DisplayNotifier } from '../interfaces/display-notifier.js';

export interface AppContext {
  // Hot-swappable on reload
  config: AppConfig;
  scaleMac: string | undefined;
  weightUnit: WeightUnit;
  dryRun: boolean;
  mqttProxy: MqttProxyConfig | undefined;

  // Frozen for process lifetime
  readonly configSource: ConfigSource;
  readonly configPath: string | undefined;
  /** Absolute path of the failed-export queue, or undefined when retrying is off (#412). */
  readonly exportQueuePath: string | undefined;
  /** Whether a failed export is persisted for a later cycle (#412). */
  readonly retryFailedExports: boolean;
  /**
   * Where the last live weigh-in of each user is kept across a restart (D067),
   * or undefined to keep none (.env mode, and every test that does not opt in).
   */
  readonly replayAnchorsPath: string | undefined;
  readonly bleHandler: BleHandlerName;
  readonly bleAdapter: string | undefined;
  /**
   * `ble.adapter_privacy` (#417). Frozen: switching it off at runtime would
   * not switch the adapter's privacy off, so a reload must not look as if it did.
   */
  readonly adapterPrivacy: boolean;
  /**
   * `ble.adapter_debug_keys` (#566). Frozen for the same reason: switching it
   * off at runtime would not switch the adapter's setting off.
   */
  readonly adapterDebugKeys: boolean;
  readonly esphomeProxy: EsphomeProxyConfig | undefined;
  readonly haBluetooth: HaBluetoothConfig | undefined;
  readonly signal: AbortSignal;
  readonly exporterCache: Map<string, Exporter[]>;

  /**
   * Per-user runtime anchor of the last exported LIVE weight, keyed by user
   * slug. The #164 replay dedup uses it next to last_known_weight from config,
   * in both modes: the file is rewritten only after a 0.5 kg change, so it can
   * lag behind (E-09). Starts with the weigh-ins an earlier process saved
   * (D067). Survives config reload (it is dedup state, NOT a hot-swap field),
   * so setConfig must not clear it.
   */
  readonly lastExportedWeights: Map<string, number>;

  /**
   * When the weigh-in behind `lastExportedWeights` was taken, keyed by user
   * slug: its own stamp when it carried one, else its receipt time. The replay
   * dedup compares a stored record's own time with it (#475). Restored and
   * kept across a reload like `lastExportedWeights`, and set with it, except
   * for a time before 2024 (a host clock not set yet), which is dropped. A user
   * without an entry has no known time, and the dedup then judges by weight
   * alone (D067: the process start used to stand in, but it
   * is the host's clock, not the scale's).
   */
  readonly lastExportedAt: Map<string, Date>;

  // Lifecycle handle (mqtt-proxy only; set after bootstrapMqttProxy)
  embeddedBroker: EmbeddedBrokerHandle | null;

  /** Display/beep capability (mqtt-proxy only; set after bootstrapMqttProxy). */
  display?: DisplayNotifier;

  /** Replace hot-swap fields after reloading config.yaml. */
  setConfig(next: AppConfig, resolved: ResolvedRuntimeConfig): void;

  /**
   * Request graceful shutdown of the app from a subsystem (e.g. consecutive-
   * failure watchdog). Triggers the same path as SIGTERM: aborts the loop,
   * runs main()'s finally for heartbeat-stop and broker cleanup. Caller
   * should also set process.exitCode if a non-zero exit is required.
   */
  abortApp(reason?: unknown): void;
}

export interface AppContextInit {
  config: AppConfig;
  resolved: ResolvedRuntimeConfig;
  configSource: ConfigSource;
  configPath: string | undefined;
  /** The anchor file to restore from and save to (D067); omitted = keep none. */
  replayAnchorsPath?: string;
  signal: AbortSignal;
  abortApp: (reason?: unknown) => void;
}

const log = createLogger('Sync');

/**
 * Forget a `last_known_weight` that is not a plausible body weight (ADR D108).
 * A value saved before readings were checked could still sit in config.yaml;
 * it feeds the match tiebreak and the anchor of QN scales, so one absurd value
 * would win every comparison. The next weigh-in sets it again.
 */
export function dropImplausibleSavedWeights(users: readonly UserConfig[]): void {
  for (const user of users) {
    const w = user.last_known_weight;
    if (w === null || w === undefined || isPlausibleWeight(w)) continue;
    log.warn(
      `Ignoring last_known_weight ${String(w)} of ${user.name}: not a plausible body weight ` +
        '(0.5-700 kg). The next weigh-in sets it again.',
    );
    user.last_known_weight = null;
  }
}

export function createAppContext(init: AppContextInit): AppContext {
  dropImplausibleSavedWeights(init.config.users);
  const lastExportedWeights = new Map<string, number>();
  const lastExportedAt = new Map<string, Date>();
  if (init.replayAnchorsPath) {
    restoreReplayAnchors(
      init.replayAnchorsPath,
      init.config.users,
      lastExportedWeights,
      lastExportedAt,
    );
  }
  const ctx: AppContext = {
    config: init.config,
    scaleMac: init.resolved.scaleMac,
    weightUnit: init.resolved.weightUnit,
    dryRun: init.resolved.dryRun,
    mqttProxy: init.resolved.mqttProxy,

    configSource: init.configSource,
    configPath: init.configPath,
    // Off when the user turned it off, and also when there is nowhere durable
    // to write: a queue in a directory that vanishes is worse than none, since
    // it drops the reading AND leaves the user believing it was kept (#412).
    retryFailedExports: init.resolved.retryFailedExports,
    exportQueuePath: init.resolved.retryFailedExports
      ? resolveExportQueuePath(init.configPath)
      : undefined,
    replayAnchorsPath: init.replayAnchorsPath,
    bleHandler: init.resolved.bleHandler,
    bleAdapter: init.resolved.bleAdapter,
    adapterPrivacy: init.resolved.adapterPrivacy,
    adapterDebugKeys: init.resolved.adapterDebugKeys,
    esphomeProxy: init.resolved.esphomeProxy,
    haBluetooth: init.resolved.haBluetooth,
    signal: init.signal,
    exporterCache: new Map(),
    lastExportedWeights,
    lastExportedAt,

    embeddedBroker: null,

    abortApp: init.abortApp,

    setConfig(next, resolved) {
      dropImplausibleSavedWeights(next.users);
      this.config = next;
      this.scaleMac = resolved.scaleMac;
      this.weightUnit = resolved.weightUnit;
      this.dryRun = resolved.dryRun;
      // mqttProxy is hot-swappable but `bleHandler` decides whether it is
      // actually used. Restart-required diff warns on handler changes.
      this.mqttProxy = resolved.mqttProxy;
      this.exporterCache.clear();
    },
  };
  return ctx;
}
