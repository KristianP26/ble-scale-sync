import type { ScaleAdapter, ScaleAuth, UserProfile } from '../../interfaces/scale-adapter.js';
import type { MqttProxyConfig } from '../../config/schema.js';
import type { RawReading } from '../shared.js';
import {
  PROXY_WATCHER_CAP_MS,
  proxyWatcherPolicy,
  runGattSession,
  selectSessionAdapter,
} from '../session/runner.js';
import { resolveAdapter } from '../../scales/resolve.js';
import {
  BoundedMap,
  BoundedSet,
  ConnectHold,
  evaluateAdvertisement,
  GraceTimers,
  DedupWindow,
  PostReadingWindow,
  logAdvert,
  safeName,
  emitDeduped,
  readsFromAdvertisement,
} from '../advertisement.js';
import { currentProfile } from '../reading-source.js';
import type { NoReadingHold, ProfileSource, Watcher, WatcherConfig } from '../reading-source.js';
import {
  bleLog,
  errMsg,
  IMPEDANCE_GRACE_MS,
  POST_READING_RECONNECT_MS,
  withTimeout,
} from '../types.js';
import { AsyncQueue } from '../async-queue.js';
import { topics } from './topics.js';
import {
  type MqttClient,
  closePersistentClient,
  getOrCreatePersistentClient,
  addDiscoveredMac,
  hasDiscoveredMac,
  getDiscoveredMacs,
  getDisplayUsers,
  addPassiveMac,
  getPassiveMacs,
  isPassiveMac,
  getHeldMacs,
  removeHeldMac,
} from './client.js';
import {
  mqttGattConnect,
  mqttGattDisconnect,
  buildCharMapFromPayload,
  type MqttBleDevice,
} from './gatt.js';
import {
  registerScaleMac,
  publishConfig,
  holdScaleMac,
  endScaleMacHold,
  HOLD_PUBLISH_TIMEOUT_MS,
} from './display.js';
import { toBleDeviceInfo } from './scan.js';
import {
  parseConnectedPayload,
  parseScanResults,
  type ConnectedChar,
  type ScanResultEntry,
} from './payloads.js';
import {
  guardedListener,
  isRetained,
  peerText,
  reportPeerFault,
  warnThrottled,
} from '../peer-input.js';

const DEDUP_WINDOW_MS = 30_000;

/** A shorter bound on the hold release at shutdown, where the process is waiting to exit. */
const HOLD_RELEASE_AT_STOP_TIMEOUT_MS = 2_000;

type GattSlot = { startedAt: number; device?: MqttBleDevice };

type LifecycleHandler =
  | { event: 'reconnect'; handler: () => void }
  | { event: 'offline'; handler: () => void }
  | { event: 'connect'; handler: () => void }
  | { event: 'error'; handler: (err: Error) => void };

/**
 * Persistent event-driven scan watcher for continuous mode.
 * Subscribes once and keeps the message handler attached permanently,
 * queuing matched readings so none are missed while the previous one is
 * processed. There is no cooldown after a reading: the ESP32 reconnects to a
 * scale still on by itself, see PostReadingWindow (#466). After a session that
 * heard the scale and went quiet until its idle timeout there can be one, see
 * ConnectHold (#577).
 */
export class ReadingWatcher implements Watcher {
  private queue = new AsyncQueue<RawReading>();
  private started = false;
  private adapters: ScaleAdapter[];
  private targetMac?: string;
  private config: MqttProxyConfig;
  private profile?: ProfileSource;
  /**
   * Primary user's device auth (the Beurer consent PIN). Both GATT paths below
   * used to pass undefined, so an adapter that authenticates in onConnected saw
   * no PIN on this transport and asked for one that was already set (B-15).
   */
  private scaleAuth?: ScaleAuth;
  /**
   * The one GATT session the ESP32 holds, null when none runs. A session ends
   * it only while it is still this object, so a superseded or stale-reset one
   * cannot tear down its successor (#296).
   */
  private gattSlot: GattSlot | null = null;
  private readonly dedup = new DedupWindow(DEDUP_WINDOW_MS);
  /** When each scale last gave a reading, to tell its still-on reconnect from a failure (#466). */
  private readonly postReading = new PostReadingWindow(POST_READING_RECONNECT_MS);
  /**
   * Last scan result seen per address, keyed lowercase.
   *
   * The ESP32's `connected` payload carries only the address and the discovered
   * characteristics, so an autonomous connect used to resolve against a device
   * with no name and no services at all. Adapters that identify by name then
   * cannot match, and selection fell through to a priority-ordered notify-char
   * scan: a Renpho ES-26BB (2a10 notify, no 2a12) was handed to the R-MSC04
   * adapter purely because it has the higher priority and claims the same
   * notify characteristic (#317). The scan results that precede the connect
   * carry the name; keeping the last one makes the autonomous path resolve on
   * the same information as every other transport.
   */
  private readonly lastScanEntry = new BoundedMap<string, ScanResultEntry>(64, 'lru');
  /** Weight-only fallback timer per address; on elapse the held reading is queued. */
  private readonly grace = new GraceTimers(IMPEDANCE_GRACE_MS, (address, gr) => {
    bleLog.info(
      `Matched: ${gr.adapter.name} (${address}), weight only, no impedance within ${IMPEDANCE_GRACE_MS / 1000}s`,
    );
    bleLog.info(`Reading: ${gr.reading.weight.toFixed(2)} kg`);
    registerScaleMac(this.config, address, gr.adapter).catch(() => {});
    this.queue.push(gr);
  });
  private _client: MqttClient | null = null;
  private _lifecycleHandlers: LifecycleHandler[] = [];
  private _messageHandler:
    ((topic: string, payload: Buffer, packet?: { retain?: boolean }) => void) | null = null;
  /** The last status text logged and when, so a replayed `online` is not a line every time. */
  private lastStatus: { text: string; at: number } | null = null;
  private _subscribedTopics: string[] = [];
  /** Set at start and on every scan-results message; the liveness signal (#281). */
  private lastAdvertAt: number | null = null;
  /** Consecutive scan deferrals with no autonomous connect (#231), keyed by uppercase MAC. */
  private deferCounts = new BoundedMap<string, number>(64, 'lru');
  /** Addresses already told at info level that their GATT session was refused (#422). */
  private readonly refusedGattLogged = new BoundedSet<string>(256);
  /**
   * Scales left alone for a while after a session that heard them and got no
   * reading (#577). Checked when their next advertisement arrives.
   */
  private readonly holds = new ConnectHold();
  /**
   * Set at the top of stop(). A session that is still running when it is called
   * ends later, and a hold started then would publish a config nobody releases.
   */
  private stopping = false;
  /** The error that last started a hold and said so, so the failure log does not warn too. */
  private heldError: unknown;

  constructor(
    config: MqttProxyConfig,
    adapters: ScaleAdapter[],
    targetMac?: string,
    profile?: ProfileSource,
    scaleAuth?: ScaleAuth,
    private readonly noReadingHold?: NoReadingHold,
  ) {
    this.config = config;
    this.adapters = adapters;
    this.targetMac = targetMac;
    this.profile = profile;
    this.scaleAuth = scaleAuth;
  }

  async start(): Promise<void> {
    if (this.started) return;
    // Mark immediately to guard against concurrent start() calls
    this.started = true;
    this.stopping = false;
    // A previous start that failed halfway is undone below, but reset here too:
    // a stale entry would otherwise be removed twice by the next stop().
    this._lifecycleHandlers = [];
    this._subscribedTopics = [];
    this.lastStatus = null;
    // The liveness clock starts at connect, not at the epoch, so a proxy that
    // has simply not spoken yet is not read as one that has stopped.
    this.lastAdvertAt = Date.now();
    // A release that failed in an earlier stop() leaves its MACs held.
    this.holds.clear();
    for (const address of getHeldMacs()) removeHeldMac(address);

    const t = topics(this.config.topic_prefix, this.config.device_id);
    let client: Awaited<ReturnType<typeof getOrCreatePersistentClient>>;
    try {
      client = await getOrCreatePersistentClient(this.config);
      this._client = client;

      // Lifecycle logging: store references for cleanup
      const onReconnect = () => bleLog.info('MQTT reconnecting...');
      const onOffline = () => bleLog.warn('MQTT client offline');
      const onError = (err: Error) => bleLog.warn(`MQTT error: ${err.message}`);
      const onConnect = () => bleLog.info('MQTT connected');
      client.on('reconnect', onReconnect);
      client.on('offline', onOffline);
      client.on('error', onError);
      client.on('connect', onConnect);
      this._lifecycleHandlers = [
        { event: 'reconnect', handler: onReconnect },
        { event: 'offline', handler: onOffline },
        { event: 'error', handler: onError },
        { event: 'connect', handler: onConnect },
      ];

      // Recorded one at a time, as each subscribe resolves. Assigning the whole
      // list after the last one meant a broker that rejected the third left the
      // first two subscribed with nothing tracking them.
      // Scan results carry the readings, so QoS 1.
      await client.subscribeAsync(t.scanResults, { qos: 1 });
      this._subscribedTopics.push(t.scanResults);
      // Status is for logging only.
      await client.subscribeAsync(t.status);
      this._subscribedTopics.push(t.status);
      // Connected drives autonomous ESP32 connects (#201).
      await client.subscribeAsync(t.connected);
      this._subscribedTopics.push(t.connected);
      // Disconnected so MqttBleDevice instances (which only add a message
      // listener, not a broker subscription) receive disconnect events during
      // autonomous connects. Not handled by _messageHandler itself.
      await client.subscribeAsync(t.disconnected);
      this._subscribedTopics.push(t.disconnected);
      bleLog.info('ReadingWatcher started, listening for scan results');

      // Seed the ESP32 known-scale set with the statically configured target MAC
      // so autonomous GATT connect can bootstrap a GATT-only scale that never
      // emits a broadcast reading (#231). Without this, the ESP32 _scale_macs
      // gate stays empty and the autonomous-connect path never fires, which
      // deadlocks the watcher (it defers forever, waiting for a connect that
      // can never come).
      if (this.targetMac) {
        addDiscoveredMac(this.targetMac);
        // Nothing is known about the device yet, so it is only marked as read
        // from advertisements when every adapter that could claim it is one:
        // in practice a forced Mi Scale 2. Only ever adds, because the flag a
        // reading taught earlier in this process outranks this guess (#422).
        if (this.adapters.length > 0 && this.adapters.every(readsFromAdvertisement)) {
          addPassiveMac(this.targetMac);
        }
        await publishConfig(
          this.config,
          getDiscoveredMacs(),
          getDisplayUsers(),
          getPassiveMacs(),
        ).catch((err) =>
          bleLog.warn(`Failed to seed ESP32 scale config for ${this.targetMac}: ${errMsg(err)}`),
        );
      }
    } catch (err) {
      // The client is persistent and shared, and start() runs on EVERY loop
      // iteration, so a broker that connects and then rejects a subscribe used
      // to add four more lifecycle listeners per cycle - unbounded, and
      // unrecoverable, because the next start() reassigned the list they were
      // recorded in. The siblings on the other two transports already tear down
      // here (#404).
      await this.teardownPartialStart();
      throw err;
    }

    // Message handler: store reference for cleanup
    this._messageHandler = guardedListener(
      'the ESP32 proxy',
      'message',
      (topic: string, payload: Buffer, packet?: { retain?: boolean }) => {
        if (topic === t.status) {
          this.logStatus(peerText(payload, 64));
          return;
        }

        // Only the firmware's `status` is ever retained. A retained copy of any
        // other topic is a stored message replayed after a subscribe: it is not
        // what the proxy is doing now and must not start a reading or a connect.
        if (isRetained(packet)) {
          bleLog.debug(`Ignoring a retained message on ${topic}`);
          return;
        }

        // Handle autonomous GATT connect from ESP32 (#201).
        // The ESP32 publishes the same `connected` payload with an extra
        // `autonomous: true` flag when it auto-connects to a known scale MAC.
        if (topic === t.connected) {
          this.handleConnectedMessage(payload);
          return;
        }

        if (topic !== t.scanResults) return;

        const parsed = parseScanResults(payload);
        if (!parsed.ok) {
          reportPeerFault('the ESP32 proxy', 'scan batch', parsed.why);
          return;
        }
        if (parsed.dropped > 0) {
          reportPeerFault(
            'the ESP32 proxy',
            'scan entry',
            `${parsed.dropped} of ${parsed.total} entries dropped`,
          );
        }
        const results = parsed.entries;
        // Stamped before the targetMac filter and only for a batch with at least
        // one valid entry: the proxy is proven alive by hearing ANY device, and
        // the scale itself only advertises while somebody is standing on it
        // (#281). Garbage that parses as an empty batch does not count.
        if (results.length > 0) this.lastAdvertAt = Date.now();
        const candidates = this.targetMac
          ? results.filter((e) => e.address.toLowerCase() === this.targetMac!.toLowerCase())
          : results;

        for (const entry of candidates) {
          // One entry that fails must not take the rest of the batch with it.
          try {
            this.handleScanEntry(entry);
          } catch (err) {
            // The entry parsed, so a throw here is a defect on our side, not bad peer data.
            warnThrottled(
              'peer-throw|the ESP32 proxy|scan entry',
              `Failed to handle a scan entry from the ESP32 proxy: ${peerText(errMsg(err))}`,
            );
          }
        }
        // No match this scan, keep listening
      },
    );
    client.on('message', this._messageHandler);
  }

  /**
   * Log the proxy's status as info when it changes or a minute has passed; a
   * retained `online` replayed after every resubscribe would otherwise be a
   * line each time, while a real online/offline flap stays visible.
   */
  private logStatus(text: string): void {
    const now = Date.now();
    const last = this.lastStatus;
    if (last && last.text === text && now - last.at < 60_000) {
      bleLog.debug(`ESP32 status: ${text}`);
      return;
    }
    this.lastStatus = { text, at: now };
    bleLog.info(`ESP32 status: ${text}`);
  }

  /** A `connected` message: only an autonomous connect starts anything here. */
  private handleConnectedMessage(payload: Buffer): void {
    bleLog.debug(`Connected payload received (${payload.length} bytes)`);
    const parsed = parseConnectedPayload(payload);
    if (!parsed.ok) {
      reportPeerFault('the ESP32 proxy', 'connected payload', parsed.why);
      return;
    }
    const data = parsed.value;
    if (!data.autonomous || !data.address) {
      bleLog.debug(
        'Connected payload is not an autonomous connect, ignoring (host-initiated response)',
      );
      return;
    }
    const address = data.address;
    // The ESP32 fired its autonomous connect, so stop counting deferrals for
    // this MAC. This keeps the host fallback from racing a working autonomous
    // path (#231).
    this.deferCounts.delete(address.toUpperCase());
    bleLog.info(
      `Received autonomous connect from ESP32 for ${address} (${data.chars.length} chars)`,
    );
    if (this.holds.active(address)) {
      // Firmware that has not seen the hold yet, or a connect already under way
      // when it started. The session runs, and one that ends without a reading
      // starts the hold again.
      bleLog.debug(`Autonomous connect for ${address} while it is held back, running the session`);
    }
    const sinceReading = this.postReading.sinceReading(address);
    this.handleAutonomousConnect({ address, chars: data.chars }).catch((err) =>
      this.reportGattFailure('Autonomous GATT reading', address, err, sinceReading),
    );
  }

  /** One validated scan entry: match it, classify it, queue a reading or open a GATT session. */
  private handleScanEntry(entry: ScanResultEntry): void {
    this.lastScanEntry.set(entry.address.toLowerCase(), entry);
    // Before any branch: an expired hold must be released whatever this
    // advertisement is, or the MAC stays out of the retained `scales`.
    if (this.holds.expired(entry.address)) this.releaseHold(entry.address);
    const info = toBleDeviceInfo(entry);
    logAdvert(entry.address, info);
    const adapter = resolveAdapter(info, this.adapters);
    if (!adapter) return;

    const decision = evaluateAdvertisement(adapter, info);

    // A known scale read from its advertisements is passive from its
    // first frame, not only from its first complete reading. Seeded from
    // ble.scale_mac without the flag, the ESP32 auto-connects to it on
    // sight and pauses its scan for the attempt; a broadcast-only scale
    // that refuses connections then never delivers the complete reading
    // that used to be the only thing marking it passive. Limited to known
    // MACs, the only ones the ESP32 connects to, so a neighbour's scale is
    // not added to the ESP32's list before it produces a reading.
    //
    // Only on an advert that shows the scale is this adapter's. Before
    // discovery Mi Scale 2 claims anything advertising 0x181B, and a
    // standard BCS scale is read only through the connect that follows
    // (see handleGattReading). Its bare advert decides 'gatt', and a 'wait'
    // there only means some service data is present, so an adapter with a
    // GATT path of its own counts only a frame it parsed.
    const ownBroadcast =
      decision.kind === 'complete' ||
      decision.kind === 'partial' ||
      (decision.kind === 'wait' && !adapter.charNotifyUuid);
    if (
      ownBroadcast &&
      hasDiscoveredMac(entry.address) &&
      readsFromAdvertisement(adapter) &&
      !isPassiveMac(entry.address)
    ) {
      registerScaleMac(this.config, entry.address, adapter).catch(() => {});
    }

    if (decision.kind === 'complete') {
      // Got the full reading; cancel any pending grace timer for this addr.
      this.grace.cancel(entry.address);

      // registerScaleMac is gated on the emit actually happening: on a
      // duplicate advertisement it would otherwise publish to the ESP32
      // on every repeat. It now runs just after the queue push rather
      // than just before it; both are fire-and-forget, and the ESP32 does
      // not care which order two independent publishes leave in.
      const emitted = emitDeduped(
        this.dedup,
        this.queue,
        entry.address,
        { reading: decision.reading, adapter },
        decision.reading.weight,
      );
      if (emitted) registerScaleMac(this.config, entry.address, adapter).catch(() => {});
      return; // Either way, do not block other candidates in this batch
    }

    // Partial frame for a passive adapter: hold for an impedance frame.
    if (decision.kind === 'partial') {
      this.grace.hold(entry.address, { reading: decision.reading, adapter });
      return;
    }

    // Device still carries broadcast data this adapter parses — a usable
    // reading just hasn't arrived yet. Keep waiting for a stable frame.
    if (decision.kind === 'wait') return;

    // No broadcast source for this device. GATT-connect if the adapter
    // has a GATT path (#201: dual-mode adapters like QN Scale must reach
    // this even though they declare parseBroadcast).
    if (decision.kind === 'none') return; // no charNotifyUuid

    // Already seen over GATT and refused as an advertisement-read scale.
    // Every later advert without service data would otherwise connect it
    // again, only to be dropped after discovery (#422). Both conditions:
    // a reload that forces a GATT adapter onto the MAC must still connect.
    if (readsFromAdvertisement(adapter) && isPassiveMac(entry.address)) {
      bleLog.debug(
        `Skipping GATT for ${entry.address}: ${adapter.name} is read from its advertisements`,
      );
      return;
    }

    // Held after a session without a reading (#577). Only the GATT connect
    // waits: broadcast readings above are never held.
    if (this.holds.active(entry.address)) {
      if (this.holds.announce(entry.address)) {
        bleLog.debug(
          `Not connecting to ${entry.address}: held back after a session without a reading ` +
            '(runtime.no_reading_rescan_delay)',
        );
      }
      return;
    }

    // When auto_connect is enabled (default), the ESP32 connects
    // autonomously and publishes a `connected` payload handled by
    // handleAutonomousConnect(). Defer the host-initiated GATT path so
    // both sides do not try to connect simultaneously and time out
    // (#201), but fall back to it after a few deferrals so a never-firing
    // autonomous path cannot deadlock the scale (#231).
    if (this.config.auto_connect !== false) {
      // The ESP32 connects autonomously when it sees a known scale MAC.
      // But if it never fires (its known-scale set was never seeded, or
      // the autonomous connect keeps failing), deferring forever
      // deadlocks a GATT-only scale (#231). After a few deferrals with no
      // autonomous `connected` event, fall back to host-initiated GATT.
      const key = entry.address.toUpperCase();
      const deferred = (this.deferCounts.get(key) ?? 0) + 1;
      this.deferCounts.set(key, deferred);
      if (deferred < ReadingWatcher.AUTO_CONNECT_FALLBACK_DEFERS) {
        bleLog.debug(
          `Skipping host-initiated GATT for ${entry.address}: auto_connect enabled, ` +
            `waiting for autonomous connect (defer ${deferred}/${ReadingWatcher.AUTO_CONNECT_FALLBACK_DEFERS})`,
        );
        return;
      }
      bleLog.warn(
        `No autonomous connect from ESP32 for ${entry.address} after ${deferred} scans; ` +
          `falling back to host-initiated GATT (#231)`,
      );
      // fall through to the host-initiated GATT path below
    }

    const sinceReading = this.postReading.sinceReading(entry.address);
    this.handleGattReading(entry, adapter).catch((err) =>
      this.reportGattFailure('GATT reading', entry.address, err, sinceReading),
    );
  }

  /**
   * Undo a start() that threw partway through.
   *
   * Deliberately not stop(): that one early-returns unless `started` is still
   * true, logs "ReadingWatcher stopped" at a watcher that never started, and
   * awaits an unsubscribe per topic against a broker that is by hypothesis
   * misbehaving. Listeners come off first here because that is the leak that
   * matters and it cannot hang.
   */
  private async teardownPartialStart(): Promise<void> {
    // Clear the flag first: it exists to guard against a concurrent start, and
    // leaving it set across four broker round-trips widens that window for no
    // benefit, since nothing below depends on it.
    this.started = false;
    this.removeLifecycleHandlers();
    // Belt and braces: today the message handler is only assigned after the
    // try/catch, so a failed start cannot have set it. Moving that assignment
    // inside the try would otherwise reintroduce the leak silently.
    if (this._messageHandler) {
      this._client?.removeListener('message', this._messageHandler);
      this._messageHandler = null;
    }
    for (const topic of this._subscribedTopics) {
      try {
        await this._client?.unsubscribeAsync(topic);
      } catch {
        /* ignore: the broker is why we are here */
      }
    }
    this._subscribedTopics = [];
    this.grace.clear();
    // Nothing has arrived, so the liveness clock must not claim otherwise.
    this.lastAdvertAt = null;
    this._client = null;
  }

  /**
   * mqtt's EventEmitter overload list does not accept the discriminated union
   * as a single call shape, so dispatch by event tag to keep types tight
   * without `any`.
   */
  private removeLifecycleHandlers(): void {
    for (const entry of this._lifecycleHandlers) {
      switch (entry.event) {
        case 'reconnect':
        case 'offline':
        case 'connect':
          this._client?.removeListener(entry.event, entry.handler);
          break;
        case 'error':
          this._client?.removeListener('error', entry.handler);
          break;
      }
    }
    this._lifecycleHandlers = [];
  }

  /** Stop the watcher: remove listeners and unsubscribe from topics. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.holds.clear();
    if (!this.started || !this._client) return;

    this.grace.clear();

    // Remove message handler
    if (this._messageHandler) {
      this._client.removeListener('message', this._messageHandler);
      this._messageHandler = null;
    }

    this.removeLifecycleHandlers();

    // Unsubscribe from topics
    for (const topic of this._subscribedTopics) {
      try {
        await this._client.unsubscribeAsync(topic);
      } catch {
        /* ignore: client may already be disconnected */
      }
    }
    this._subscribedTopics = [];

    // A scale left held stays out of the retained list, and without
    // `ble.scale_mac` nothing lists it again. Read after the awaits above, so a
    // hold still being published when stop() began is included.
    const held = getHeldMacs();
    if (held.length > 0) {
      await withTimeout(
        endScaleMacHold(this.config, held),
        HOLD_RELEASE_AT_STOP_TIMEOUT_MS,
        'Giving the held scales back to the ESP32 timed out',
      ).catch((err) =>
        bleLog.debug(`Could not give the held scales back to the ESP32: ${errMsg(err)}`),
      );
    }

    // The watcher opened the persistent client in start(), so it closes it.
    // Display publishes after this fall back to an ephemeral client, as they
    // already do whenever the persistent one is not connected.
    await closePersistentClient();

    this.started = false;
    this.lastAdvertAt = null;
    this._client = null;
    bleLog.info('ReadingWatcher stopped');
  }

  /** Consume the next reading from the queue. Blocks until one arrives. */
  nextReading(signal?: AbortSignal): Promise<RawReading> {
    return this.queue.shift(signal);
  }

  /** Epoch ms of the last advertisement from any device (#281). */
  lastTransportActivityMs(): number | null {
    return this.lastAdvertAt;
  }

  /**
   * Update matching config (e.g. after SIGHUP config reload). scaleAuth is
   * taken as given, unset included, so removing a PIN takes effect too.
   */
  updateConfig(config: WatcherConfig): void {
    this.adapters = config.adapters;
    this.targetMac = config.targetMac;
    if (config.profile) this.profile = config.profile;
    this.scaleAuth = config.scaleAuth;
  }

  /** No session outlives its cap, so one still marked in progress past it is stale. */
  private static readonly GATT_STALE_MS = PROXY_WATCHER_CAP_MS;

  /**
   * Number of consecutive auto_connect deferrals for one MAC before the watcher
   * falls back to a host-initiated GATT connect (#231). Generous enough that a
   * seeded ESP32 (config seed on start) autonomously connects first; only a
   * never-firing autonomous path (auto-discovery / no scale_mac) reaches it.
   */
  private static readonly AUTO_CONNECT_FALLBACK_DEFERS = 3;

  /**
   * Log that a GATT session to an advertisement-read scale is being dropped.
   * Info once per address so a reporter sees why nothing happens over GATT,
   * debug afterwards: the old firmware reconnects on every weigh-in until it
   * learns the scale is passive, and one line per attempt is noise.
   */
  private logRefusedGatt(kind: string, adapter: ScaleAdapter, address: string): void {
    const line =
      `${kind} connect to ${adapter.name} (${address}) ignored: this scale is read from its ` +
      'advertisements, not over GATT. Disconnecting.';
    const key = address.toUpperCase();
    if (this.refusedGattLogged.has(key)) {
      bleLog.debug(line);
      return;
    }
    this.refusedGattLogged.add(key);
    bleLog.info(line);
  }

  private async handleGattReading(entry: ScanResultEntry, adapter: ScaleAdapter): Promise<void> {
    if (this.gattSlot) {
      if (Date.now() - this.gattSlot.startedAt > ReadingWatcher.GATT_STALE_MS) {
        bleLog.warn('gattInProgress stuck for >90s, auto-resetting');
      } else {
        bleLog.info(`GATT connection already in progress, skipping ${entry.address}`);
        return;
      }
    }
    const slot: GattSlot = { startedAt: Date.now() };
    this.gattSlot = slot;

    const t = topics(this.config.topic_prefix, this.config.device_id);
    let client: MqttClient | undefined;
    let device: MqttBleDevice | undefined;
    // Hoisted so the caller's failure log can name the adapter that actually
    // drove the read, which is the fact #317/#319 were both missing.
    let gattAdapter: ScaleAdapter = adapter;
    // Guard the whole connect+read sequence: if mqttGattConnect (or the client
    // lookup) throws, the finally must still clear gattSlot — otherwise a
    // single failed connect blocks every later GATT retry until the 90s
    // stale-reset (#201).
    try {
      client = await getOrCreatePersistentClient(this.config);
      // Per session, not once at startup: the anchor moves with every export.
      const current = currentProfile(this.profile);
      if (!current) {
        bleLog.warn(
          'No user profile configured for GATT reading. Body composition will be inaccurate. ' +
            'Set a user profile in config.yaml to get correct results.',
        );
      }
      const profile: UserProfile = current ?? {
        height: 170,
        age: 30,
        gender: 'male',
        isAthlete: false,
      };

      bleLog.info(`Connecting via GATT proxy to ${adapter.name} (${entry.address})...`);
      const connected = await mqttGattConnect(client, t, entry.address, entry.addr_type ?? 0);
      device = connected.device;
      slot.device = device;
      // Re-resolve char-aware now that GATT discovery is complete (#319). The
      // advertisement-time match sees a bare vendor service and can land on an
      // adapter wanting characteristics the device does not expose: a Eufy A1
      // (fff1 + fff4, no fff2) was driven by Inlife or QN and died on the
      // missing write char. Every other transport already does this (#177
      // node-ble, #251 esphome, #258 this handler's autonomous path); the
      // host-initiated path was the one that was missed.
      //
      // The scan entry is spread in first: dropping name and services here
      // would strip every name-matched adapter of its match and collapse
      // resolution onto structural matchers only.
      gattAdapter = selectSessionAdapter(
        toBleDeviceInfo(entry),
        { characteristicUuids: [...connected.charMap.keys()] },
        this.adapters,
        { advertisedPick: adapter, address: entry.address },
      )!;
      // Checked only now, against the char-aware adapter. Before discovery Mi
      // Scale 2 claims anything advertising the generic 0x181B service, and a
      // standard BCS scale reaches its own adapter only through this connect;
      // refusing at advertisement time would cut those scales off (#422).
      if (readsFromAdvertisement(gattAdapter)) {
        this.logRefusedGatt('Host-initiated', gattAdapter, entry.address);
        // Awaited for the same ordering as the autonomous path below.
        await registerScaleMac(this.config, entry.address, gattAdapter).catch(() => {});
        return;
      }
      bleLog.debug(`GATT read driven by adapter: ${gattAdapter.name} (${entry.address})`);
      const raw = await runGattSession(
        {
          charMap: connected.charMap,
          device: connected.device,
          adapter: gattAdapter,
          profile,
          address: entry.address.replace(/[:-]/g, '').toUpperCase(),
          scaleAuth: this.scaleAuth,
          deviceName: entry.name,
          manufacturerData: toBleDeviceInfo(entry).manufacturerData,
        },
        { ...proxyWatcherPolicy(entry.address), tagNoReading: true },
      );
      registerScaleMac(this.config, entry.address, gattAdapter).catch(() => {});
      this.postReading.noteReading(entry.address);
      this.queue.push(raw);
      this.deferCounts.delete(entry.address.toUpperCase());
    } catch (err) {
      // Before the finally below sends the disconnect: the ESP32 resumes
      // scanning at once, and must already have been told to leave the scale
      // alone by then.
      await this.startHold('GATT reading', entry.address, err);
      throw err;
    } finally {
      // End the reading session before dropping the disconnect relay: after a
      // timeout the abandoned waitForRawReading still holds its notification
      // listeners on the persistent MQTT client, and only its own disconnect
      // path removes them. Without this, every timed-out session leaked one
      // notify listener, and each leaked listener re-processed every later
      // notification frame (duplicate handshake writes, eventually a write
      // storm that killed live sessions). Harmless after a completed reading:
      // the disconnect callback returns immediately once resolved.
      device?.fireDisconnect();
      device?.cleanup();
      // A superseded session must not tear down the one that replaced it (#296).
      if (this.gattSlot === slot) {
        this.gattSlot = null;
        if (client) await mqttGattDisconnect(client, t).catch(() => {});
      }
    }
  }

  /**
   * Log a GATT session that ended without a reading. A session opened inside
   * the post-reading window is the scale still on after its weigh-in, not a
   * failure; any other one warns.
   */
  private reportGattFailure(
    kind: string,
    address: string,
    err: unknown,
    sinceReading: number | undefined,
  ): void {
    if (sinceReading !== undefined) {
      // A reconnect to a scale still on after its reading (#466): by the ESP32
      // itself, or by the host on the next scan batch.
      this.postReading.reportNoWeighIn(
        address,
        `${kind} for ${address}`,
        sinceReading,
        errMsg(err),
      );
      return;
    }
    // Said at info when the hold began, with this same error text; a warning
    // on top would report a scale that was heard, and left alone on purpose,
    // as a failure.
    if (err !== undefined && err === this.heldError) return;
    bleLog.warn(`${kind} failed for ${address}: ${errMsg(err)}`);
  }

  /**
   * Hold `address` if `err` ended a session that heard it and got no reading
   * (#577). The ESP32 is told before the session's disconnect. Never throws;
   * the caller rethrows the session's own error.
   */
  private async startHold(kind: string, address: string, err: unknown): Promise<void> {
    try {
      if (this.stopping) return;
      const floor = this.noReadingHold?.(err);
      if (!floor) return;
      this.holds.start(address, floor.ms);
      // The #231 fallback must not count the adverts of the session just ended.
      this.deferCounts.delete(address.toUpperCase());
      this.heldError = err;
      bleLog.info(
        `${kind} for ${address}: scale connected but sent no reading, not connecting to it ` +
          `for ${floor.ms / 1000}s (${floor.label}) (${errMsg(err)})`,
      );
      await withTimeout(
        holdScaleMac(this.config, address),
        HOLD_PUBLISH_TIMEOUT_MS,
        'Telling the ESP32 about the hold timed out',
      );
    } catch (holdErr) {
      // The host still holds off if it got as far as starting one. The ESP32
      // may connect on its own meanwhile, and that session then ends the way
      // this one did and holds again.
      bleLog.debug(`Could not tell the ESP32 to leave ${address} alone: ${errMsg(holdErr)}`);
    }
  }

  /**
   * Give a scale back to the ESP32 without delaying the advertisement that found
   * its hold run out. Deferrals reset only on success, or the #231 fallback
   * would never fire while the broker refuses.
   */
  private releaseHold(address: string): void {
    // Taken out first, so one publish runs at a time.
    this.holds.release(address);
    endScaleMacHold(this.config, [address])
      .then(() => {
        // A session that ended meanwhile may have started a new hold.
        if (this.holds.active(address)) return;
        this.deferCounts.delete(address.toUpperCase());
        bleLog.debug(`The hold on ${address} has ended`);
      })
      .catch((err) => {
        if (this.holds.active(address) || this.stopping) return;
        // Already expired, so the next advertisement retries.
        this.holds.start(address, 0);
        bleLog.debug(`Could not give ${address} back to the ESP32, retrying: ${errMsg(err)}`);
      });
  }

  /**
   * Handle an autonomous GATT connect from the ESP32 (#201).
   *
   * The ESP32 already connected and discovered services. We just need to set up
   * the MQTT char abstractions and run the adapter's reading protocol — no
   * mqttGattConnect() needed, saving the entire MQTT round-trip.
   */
  private async handleAutonomousConnect(data: {
    address: string;
    chars: ConnectedChar[];
  }): Promise<void> {
    if (this.gattSlot) {
      // Never skip an autonomous connect. The ESP32 holds exactly one BLE
      // connection and disconnects before every auto-connect, so a newer
      // autonomous event means the older session is already dead on the proxy;
      // dropping it left the reporter with nothing happening for up to 90s
      // while the stale-reset ran down (#296).
      bleLog.warn(
        `Newer autonomous connect for ${data.address} supersedes the in-flight GATT session`,
      );
      this.gattSlot.device?.fireDisconnect();
    }
    const slot: GattSlot = { startedAt: Date.now() };
    this.gattSlot = slot;

    const t = topics(this.config.topic_prefix, this.config.device_id);
    let client: MqttClient | undefined;
    let device: MqttBleDevice | undefined;
    try {
      client = await getOrCreatePersistentClient(this.config);

      // Match the address to an adapter. The ESP32 already discovered the GATT
      // characteristics, so populate them and resolve char-aware FIRST, exactly
      // like the node-ble post-discovery re-resolution (#177). This lets a
      // structural matcher win over a generic-notify-char collision: e.g. a
      // QN-family Elis 1 exposes ae01/ae02 (a positive QN signature) plus the
      // generic fff1/fff2 pair; without the structural pass the higher-priority
      // Eufy P2 adapter stole it via its fff2 notify char and then failed on the
      // missing fff4 (#258).
      const cached = this.lastScanEntry.get(data.address.toLowerCase());
      const info = toBleDeviceInfo(
        cached ?? { address: data.address, name: '', rssi: 0, services: [] },
      );
      const characteristicUuids = data.chars.map((c) => c.uuid.toLowerCase());
      logAdvert(data.address, { ...info, characteristicUuids });
      if (cached?.name) {
        bleLog.debug(
          `Autonomous connect: using cached advertisement name "${safeName(cached.name)}"`,
        );
      }
      // A structural match first; a device nothing matches by descriptor goes
      // to the adapter whose notify characteristic it has.
      const adapter = selectSessionAdapter(info, { characteristicUuids }, this.adapters, {
        byNotifyChar: true,
      });

      if (!adapter) {
        bleLog.warn(
          `Autonomous connect from ${data.address}: no adapter matched ` +
            `(${data.chars.length} chars: ${data.chars.map((c) => c.uuid).join(', ')}), disconnecting`,
        );
        await mqttGattDisconnect(client, t).catch(() => {});
        return;
      }

      // The ESP32 connects to every MAC it was told about, advertisement-read
      // scales included, and a Mi Scale 2 driven over GATT answers the unlock
      // with a status echo until the session cap (#422). The finally below
      // sends the one disconnect that releases the proxy.
      if (readsFromAdvertisement(adapter)) {
        this.logRefusedGatt('Autonomous', adapter, data.address);
        // Awaited, so the config telling the ESP32 to stop connecting reaches
        // the broker before the disconnect in the finally. Fire-and-forget lost
        // that race: publishConfig first awaits its client lookup (#422).
        await registerScaleMac(this.config, data.address, adapter).catch(() => {});
        return;
      }

      const current = currentProfile(this.profile);
      if (!current) {
        bleLog.warn(
          'No user profile configured for GATT reading. Body composition will be inaccurate.',
        );
      }
      const profile: UserProfile = current ?? {
        height: 170,
        age: 30,
        gender: 'male',
        isAthlete: false,
      };

      bleLog.info(`Autonomous GATT connect from ESP32: ${adapter.name} (${data.address})`);
      const { charMap, device: dev } = buildCharMapFromPayload(client, t, data.chars);
      device = dev;
      slot.device = device;
      bleLog.debug(
        `Autonomous connect: charMap built with ${charMap.size} chars, waiting for reading...`,
      );

      const raw = await runGattSession(
        {
          charMap,
          device: dev,
          adapter,
          profile,
          address: data.address.replace(/[:-]/g, '').toUpperCase(),
          scaleAuth: this.scaleAuth,
          deviceName: info.localName,
          manufacturerData: info.manufacturerData,
        },
        { ...proxyWatcherPolicy(`${data.address} (autonomous)`), tagNoReading: true },
      );
      registerScaleMac(this.config, data.address, adapter).catch(() => {});
      this.postReading.noteReading(data.address);
      bleLog.info(
        `Autonomous GATT reading complete: ${raw.reading.weight.toFixed(2)} kg from ${data.address}`,
      );
      this.queue.push(raw);
    } catch (err) {
      // Same order as the host-initiated path: the hold reaches the ESP32 first.
      await this.startHold('Autonomous GATT reading', data.address, err);
      throw err;
    } finally {
      // Same teardown as the host-initiated path: end the session so a timed-out
      // reading releases its notification listeners.
      device?.fireDisconnect();
      device?.cleanup();
      if (this.gattSlot === slot) {
        this.gattSlot = null;
        if (client) await mqttGattDisconnect(client, t).catch(() => {});
      }
    }
  }
}
