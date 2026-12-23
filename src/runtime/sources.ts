import { createReadingSource } from '../ble/index.js';
import type { NoReadingHold } from '../ble/reading-source.js';
import type { ScaleAdapter } from '../interfaces/scale-adapter.js';
import { resolveScaleAuth, resolveUserProfile } from '../config/resolve.js';
import { ConsecutiveFailureWatchdog } from '../ble/watchdog.js';
import { bleFailureKind, shouldCountAsWatchdogFailure } from '../ble/failure-kind.js';
import {
  abortableSleep,
  POST_DISCONNECT_GRACE_MS,
  PairingDeferredError,
  SessionTimeoutError,
  StaleLinkError,
} from '../ble/types.js';
import { createLogger } from '../logger.js';
import { RuntimeSchema } from '../config/schema.js';
import { PollReadingSource } from './poll-source.js';
import type { ReadingSource } from './loop.js';
import type { AppContext } from './context.js';
import { raceWithLiveness, TransportWedgedError } from './proxy-liveness.js';

const log = createLogger('Sync');

/**
 * Default advertisement-silence window for the proxy transports, in minutes.
 *
 * Long on purpose. A false positive restart-loops somebody whose proxy sits in
 * a quiet place, which is worse than the wedge it detects, and a real wedge
 * costs only the delay before recovery.
 */
const DEFAULT_PROXY_LIVENESS_MIN = 30;

/** The schema's defaults, for a config without a runtime block. */
const RUNTIME_DEFAULTS = RuntimeSchema.parse({});

export interface ReadingSourceBundle {
  source: ReadingSource;
  failureLogPrefix: string;
  /** A prefix for this error instead of `failureLogPrefix`, or undefined to keep it. */
  failureLogPrefixFor?: (err: unknown) => string | undefined;
  onSourceReload?: () => void;
  onSuccess?: () => Promise<void> | void;
  onFailure?: (err: unknown) => void;
  failureDelayMs?: (err: unknown) => number | undefined;
  /** A minimum wait for this error on the backoff path (#475), see RuntimeLoopDeps. */
  failureDelayFloor?: (err: unknown) => { ms: number; label: string } | undefined;
}

/**
 * Build the `ReadingSource` + per-handler hooks for the loop. Transport
 * selection lives entirely in `createReadingSource` (#246); this never branches
 * on handler name. The factory returns a ready watcher for the proxy transports
 * or a poll plan for the native ones, which gets the #143 grace floor + #154
 * watchdog wired here.
 */
export async function buildReadingSource(
  ctx: AppContext,
  adapters: ScaleAdapter[],
  watchdogMaxFailures: number,
  scanCooldownSecFallback: number,
): Promise<ReadingSourceBundle> {
  // Re-derived on each call (and on each reload) so edits to users[0] land on
  // the next cycle without a process restart.
  const profile = () => resolveUserProfile(ctx.config.users[0], ctx.config.scale);
  const scaleAuth = () => resolveScaleAuth(ctx.config.users[0]);

  // A session that connected, heard the scale and then went quiet until its idle
  // timeout ('no-reading', D041) waits at least runtime.no_reading_rescan_delay
  // (#475). Not after the session cap: frames other than status frames kept
  // coming the whole time (D070), which is more likely somebody on the scale than
  // nobody. Not after a session that heard nothing either: the watchdog counts
  // those, and a long wait would only delay its recovery. A held pairing (#471)
  // and a stale link (#472) are neither, so they keep their own waits.
  // Read per call, so a reload lands with the next session that ends this way.
  // One policy for both consumers: the poll loop waits it out as a floor under
  // its backoff, and the mqtt-proxy watcher holds the scale for it (#577).
  const noReadingFloor: NoReadingHold = (err) => {
    if (bleFailureKind(err) !== 'no-reading') return undefined;
    if (!(err instanceof SessionTimeoutError) || err.reason !== 'idle') return undefined;
    const sec =
      ctx.config.runtime?.no_reading_rescan_delay ?? RUNTIME_DEFAULTS.no_reading_rescan_delay;
    return sec > 0 ? { ms: sec * 1000, label: 'runtime.no_reading_rescan_delay' } : undefined;
  };

  const plan = await createReadingSource({
    bleHandler: ctx.bleHandler,
    mqttProxy: ctx.mqttProxy,
    esphomeProxy: ctx.esphomeProxy,
    haBluetooth: ctx.haBluetooth,
    adapters,
    targetMac: ctx.scaleMac,
    profile,
    scaleAuth: scaleAuth(),
    noReadingHold: noReadingFloor,
  });

  if (plan.kind === 'watcher') {
    const { watcher } = plan;
    // Proxy liveness (#281). The watcher branch has no watchdog of its own: a
    // wedged transport parks nextReading() forever and looks exactly like a
    // house where nobody has stepped on the scale. Advertisement silence is the
    // one signal that tells the two apart.
    // Read per call, not captured once: buildReadingSource runs before the loop
    // starts, so a captured value made this option neither hot-swappable nor
    // restart-warned, which is neither half of the documented reload contract
    // (#407).
    const limitMs = (): number =>
      (ctx.config.ble?.proxy_liveness_timeout_min ?? DEFAULT_PROXY_LIVENESS_MIN) * 60_000;
    return {
      source: {
        start: () => watcher.start(),
        stop: () => watcher.stop(),
        nextReading: (signal) => raceWithLiveness(watcher, limitMs(), signal),
      },
      failureLogPrefix: plan.failureLogPrefix,
      onSourceReload: () =>
        watcher.updateConfig({
          adapters,
          targetMac: ctx.scaleMac,
          profile,
          scaleAuth: scaleAuth(),
        }),
      onFailure: (err) => {
        if (!(err instanceof TransportWedgedError)) return;
        log.warn(
          `${err.message} Exiting so the container can restart cleanly and rebuild the ` +
            `link. If your proxy is somewhere genuinely quiet and this fires while ` +
            `everything is healthy, raise ble.proxy_liveness_timeout_min or set it to 0.`,
        );
        process.exitCode = 1;
        ctx.abortApp(err);
      },
    };
  }

  // Poll-based loop for native BLE handlers. Watchdog is BlueZ-specific (#154).
  // Post-disconnect grace (#143) applies only to node-ble (plan.appliesGraceFloor).
  //
  // On trip: set non-zero exit code, then ask the app to abort. main()'s
  // finally runs (stops heartbeat, closes embedded broker), then the process
  // exits naturally with code 1 so the container/systemd unit restarts. Avoid
  // process.exit() here so cleanup is not skipped.
  const watchdog = new ConsecutiveFailureWatchdog(
    watchdogMaxFailures,
    ({ consecutiveFailures }) => {
      log.warn(
        `Watchdog triggered: ${consecutiveFailures} consecutive scan failures since last ` +
          `success. Exiting so the container can restart cleanly. ` +
          `If this persists on Raspberry Pi 3/4 with the on-board Bluetooth chip, ` +
          `consider an ESP32/ESPHome BLE proxy. See https://blescalesync.dev/troubleshooting`,
      );
      process.exitCode = 1;
      ctx.abortApp(new Error(`watchdog tripped after ${consecutiveFailures} failures`));
    },
  );

  const applyGraceFloor = plan.appliesGraceFloor;

  return {
    source: new PollReadingSource(ctx, adapters),
    failureLogPrefix: 'No scale found',
    // A skipped connect found the scale, so "No scale found" would send the
    // user looking in the wrong place (#417). So does a session that ran out
    // of time after connecting and subscribing (#460): the scale was there,
    // it just never completed a reading. A link BlueZ keeps listing as
    // connected (#472) is a scale that was found, too, and so is one whose
    // pairing is held back after nobody confirmed it (#471).
    failureLogPrefixFor: (err) => {
      if (bleFailureKind(err) === 'blocked') return 'Scale found but not connected';
      if (err instanceof StaleLinkError) return 'Scale found but not connected';
      if (err instanceof PairingDeferredError) return 'Scale found, waiting to pair';
      if (err instanceof SessionTimeoutError) return 'Scale connected but sent no reading';
      return undefined;
    },
    // An idle cycle waits a few seconds instead of the 5 s -> 60 s failure
    // backoff (#398). Only the node-ble handler tags its failures, so on the
    // other native handlers nothing is tagged, nothing is claimed here, and the
    // backoff applies exactly as it did before.
    //
    // Even a zero delay cannot busy-loop: classifyBleFailure tags 'idle' only
    // when GATT was never attempted and the radio was heard, either by the
    // scan watchdog during the wait (two samples, at least 6 s in) or by the
    // 3 s liveness probe after it. An idle cycle has listened for seconds, in
    // practice for the full discovery timeout. A 'blocked' cycle carries no
    // such guarantee, which is why it is not claimed here and takes the
    // backoff instead.
    //
    // Read from config on every call so an edit lands on the next cycle, the
    // same way scan_cooldown is read in onSuccess below.
    failureDelayMs: (err) =>
      bleFailureKind(err) === 'idle'
        ? (ctx.config.runtime?.idle_rescan_delay ?? RUNTIME_DEFAULTS.idle_rescan_delay) * 1000
        : undefined,
    // A scale that accepts a connection all the time and keeps its weigh-ins
    // (BF915) otherwise shows PAIR through a new session every few minutes, all
    // day (#475). Only a floor: the backoff still advances (D041). The rule is
    // noReadingFloor above.
    failureDelayFloor: noReadingFloor,
    onFailure: (err) => {
      // Idle cycles (radio alive, scale simply not advertising) must not trip
      // the watchdog (#213). Only GATT failures and dead-radio wedges count.
      if (shouldCountAsWatchdogFailure(err)) {
        watchdog.recordFailure();
      } else if (bleFailureKind(err) === 'blocked') {
        log.debug('Connect skipped by a configured precondition; not counting toward watchdog');
      } else if (bleFailureKind(err) === 'no-reading') {
        // The scale sent frames, so the Bluetooth path works; nobody weighed
        // in before the session timed out (#460, D041).
        log.debug('Scale answered but sent no reading; not counting toward watchdog');
      } else if (err instanceof PairingDeferredError) {
        // Listened to the scale's advertisements instead of connecting (#471).
        log.debug('Waiting to pair the scale; not counting toward watchdog');
      } else {
        log.debug('Idle cycle (radio alive, scale not on); not counting toward watchdog');
      }
    },
    onSuccess: async () => {
      watchdog.recordSuccess();

      const cooldown = ctx.config.runtime?.scan_cooldown ?? scanCooldownSecFallback;
      const cooldownMs = cooldown * 1000;
      const effectiveMs = applyGraceFloor
        ? Math.max(cooldownMs, POST_DISCONNECT_GRACE_MS)
        : cooldownMs;
      if (effectiveMs > cooldownMs) {
        log.info(
          `\nWaiting ${effectiveMs / 1000}s before next scan ` +
            `(cooldown ${cooldown}s, post-disconnect grace floor ${POST_DISCONNECT_GRACE_MS / 1000}s)...`,
        );
      } else {
        log.info(`\nWaiting ${cooldown}s before next scan...`);
      }
      await abortableSleep(effectiveMs, ctx.signal);
    },
  };
}
