import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { isLoopback } from '../ble/loopback.js';
import { isSupervisorUrl } from '../ble/handler-ha-bluetooth/supervisor.js';
import { isValidScaleId, SCALE_ID_HINT } from '../ble/scale-id.js';
import { cliCommand } from '../cli-invocation.js';
import { findTokenDirCollisions, expandHome } from './token-dirs.js';
import { QN_BLE_OPTIONS } from '../scales/qn-scale/options.js';
import { RMSC04_BLE_OPTIONS } from '../scales/renpho-msc04-options.js';

// --- Sub-schemas ---

export const EsphomeEndpointSchema = z
  .object({
    host: z.string().min(1, 'ESPHome host is required'),
    port: z.number().int().min(1).max(65535).default(6053),
    encryption_key: z.string().optional().nullable(),
    password: z.string().optional().nullable(),
    client_info: z.string().default('ble-scale-sync'),
  })
  .refine((c) => !(c.encryption_key && c.password), {
    message: 'Set either encryption_key (Noise) or password (legacy), not both',
    path: ['encryption_key'],
  });

export const EsphomeProxySchema = z
  .object({
    host: z.string().min(1, 'ESPHome host is required'),
    port: z.number().int().min(1).max(65535).default(6053),
    encryption_key: z.string().optional().nullable(),
    password: z.string().optional().nullable(),
    client_info: z.string().default('ble-scale-sync'),
    // Additional ESPHome proxies for a mesh setup. Optional; an empty list
    // (the default) preserves the original single-proxy behavior. GATT
    // connects route to the proxy that last saw the scale (#116).
    additional_proxies: z.array(EsphomeEndpointSchema).default([]),
    /**
     * Seconds without a single BLE advertisement from a proxy before its client
     * is torn down and rebuilt. 0 (the default) disables the watchdog entirely.
     *
     * Off by default on purpose. A home proxy normally sees some BLE traffic
     * constantly, so a long silence means the transport died (#303: a single
     * ECONNRESET produced 4h35m of nothing while the proxy itself stayed
     * healthy). But a rebuild is a real teardown, and there is a documented
     * setup where it would fire forever without helping: a proxy already
     * adopted by Home Assistant only serves one advertisement subscription, so
     * the rebuild succeeds and advertisements still never arrive. Opt in with
     * 180 to 600 once you have seen the silence in your own log.
     */
    advertisement_timeout: z.number().int().min(0).max(86400).default(0),
  })
  .refine((c) => !(c.encryption_key && c.password), {
    message: 'Set either encryption_key (Noise) or password (legacy), not both',
    path: ['encryption_key'],
  });

/**
 * Home Assistant as the BLE radio: the app subscribes to HA's
 * `bluetooth/subscribe_advertisements` websocket stream, which carries every
 * advertisement any HA Bluetooth scanner hears (local adapter, ESPHome proxies,
 * SMLIGHT SLZB, Shelly). Passive only; scales that need a GATT connection are
 * not reachable this way.
 */
export const HaBluetoothSchema = z
  .object({
    url: z
      .string()
      .min(1, 'Home Assistant URL is required')
      .refine((v) => /^(https?|wss?):\/\//.test(v), {
        message: 'Must start with http://, https://, ws:// or wss://',
      }),
    // Long-lived access token of an administrator user; the subscription is
    // admin-only. Keep it in .env and reference it as ${HA_TOKEN}. The add-on's
    // Supervisor URL needs none: the app reads the add-on's own token itself.
    token: z
      .string()
      .min(1, 'Home Assistant long-lived access token is required')
      .optional()
      .nullable(),
    // Optional: only accept advertisements heard by this HA scanner (its `source`
    // id as shown in HA's Bluetooth advertisement monitor, e.g. the proxy's MAC).
    source: z.string().optional().nullable(),
  })
  .superRefine((c, ctx) => {
    if (c.token || isSupervisorUrl(c.url)) return;
    ctx.addIssue({
      code: 'custom',
      message: 'Home Assistant long-lived access token is required',
      path: ['token'],
    });
  });

const TlsFilePathSchema = z
  .string()
  .min(1, 'Must not be empty')
  .refine((v) => isAbsolute(expandHome(v)), {
    message: 'Must be an absolute path or start with ~/',
  });

export const MqttProxySchema = z
  .object({
    broker_url: z
      .string()
      .min(1, 'MQTT broker URL must not be empty')
      .refine((v) => /^mqtts?:\/\//.test(v), {
        message: 'Must start with mqtt:// or mqtts://',
      })
      .optional()
      .nullable(),
    device_id: z.string().default('esp32-ble-proxy'),
    username: z.string().optional().nullable(),
    password: z.string().optional().nullable(),
    topic_prefix: z.string().default('ble-proxy'),
    embedded_broker_port: z.number().int().min(1).max(65535).default(1883),
    embedded_broker_bind: z
      .string()
      .regex(/^\S+$/, 'Must be a non-empty hostname or IP with no whitespace')
      .default('0.0.0.0'),
    // PEM files of the embedded broker's TLS identity. Absolute on purpose: a
    // relative path would have to be resolved against the config directory in
    // every loader and in the wizard scan, the F-11 class of bug.
    embedded_broker_tls_cert: TlsFilePathSchema.optional().nullable(),
    embedded_broker_tls_key: TlsFilePathSchema.optional().nullable(),
    auto_connect: z
      .boolean()
      .default(true)
      .describe(
        'When true (default), the ESP32 autonomously connects to known scale MACs ' +
          'the instant they appear in a scan, eliminating the MQTT round-trip latency. ' +
          'Set to false to use the legacy host-initiated connect flow.',
      ),
  })
  // A LAN-exposed embedded broker needs a username AND a password. Checking
  // only the username let a missing or empty password through, and the broker
  // then accepted that username with an empty password from anyone on the LAN.
  .superRefine((c, ctx) => {
    // Before the broker_url return below: a TLS key next to broker_url would
    // look like encryption and do nothing.
    const tlsCert = !!c.embedded_broker_tls_cert;
    const tlsKey = !!c.embedded_broker_tls_key;
    if (tlsCert !== tlsKey) {
      ctx.addIssue({
        code: 'custom',
        message: 'embedded_broker_tls_cert and embedded_broker_tls_key must be set together.',
        path: [tlsCert ? 'embedded_broker_tls_key' : 'embedded_broker_tls_cert'],
      });
    }
    if (c.broker_url && (tlsCert || tlsKey)) {
      ctx.addIssue({
        code: 'custom',
        message:
          'embedded_broker_tls_cert/key only apply to the embedded broker. ' +
          'Remove them, or remove mqtt_proxy.broker_url.',
        path: [tlsCert ? 'embedded_broker_tls_cert' : 'embedded_broker_tls_key'],
      });
    }
    if (c.broker_url) return;
    if (isLoopback(c.embedded_broker_bind)) return;
    if (c.username && c.password) return;
    ctx.addIssue({
      code: 'custom',
      message:
        'Embedded broker bound to a non-loopback interface must have username/password set. ' +
        'Either add mqtt_proxy.username + mqtt_proxy.password (non-empty), or change ' +
        'embedded_broker_bind to 127.0.0.1.',
      path: [c.username ? 'password' : 'username'],
    });
  });

/**
 * `ble.*` keys a scale adapter owns (D076): the adapter module defines their
 * schema, BleSchema validates them, and buildAdapterRuntimeConfig passes each
 * one to configure() without a per-key mapping.
 */
export const ADAPTER_BLE_OPTIONS = { ...QN_BLE_OPTIONS, ...RMSC04_BLE_OPTIONS };

export const BleSchema = z
  .object({
    scale_mac: z
      .string()
      .refine((v) => isValidScaleId(v), {
        message: `Must be ${SCALE_ID_HINT}`,
      })
      .optional()
      .nullable(),
    bind_key: z
      .string()
      .regex(/^[0-9a-fA-F]{32}$/, 'Must be a 32-character hex bind key (16 bytes)')
      .optional()
      .nullable(),
    noble_driver: z.enum(['abandonware', 'stoprocent']).optional().nullable(),
    handler: z.enum(['auto', 'mqtt-proxy', 'esphome-proxy', 'ha-bluetooth']).default('auto'),
    adapter: z
      .string()
      .regex(/^hci\d+$/, 'Must be a Linux HCI adapter name (e.g., hci0, hci1)')
      .optional()
      .nullable(),
    /**
     * Override protocol auto-detection with a named scale adapter (#318/#319).
     * Note the distinction from `adapter` above, which selects the host's
     * Bluetooth controller: this one selects the scale protocol.
     */
    force_scale_adapter: z.string().min(1).optional().nullable(),
    /**
     * Seconds of scale silence that end one GATT session (default 120); every
     * notification restarts the clock, except a reply the scale sends to our own
     * command (D070). Native BLE handlers and the single-shot mqtt-proxy scan;
     * esphome-proxy and the mqtt-proxy watcher (continuous mode) ignore it. Some
     * scales refuse to run a standalone weigh-in while a host holds the session
     * open (the Beurer BF500 shows "APP", #83), so a shorter session frees the
     * scale sooner. The cost is more Bluetooth adapter churn per hour, since a
     * timed-out read resets the adapter on node-ble and disconnects on Noble.
     */
    session_timeout_sec: z.number().int().min(5).max(600).optional().nullable(),
    // Spread in place, not .extend()ed: parsed key order is shape order.
    ...ADAPTER_BLE_OPTIONS,
    /**
     * Delete a bond the scale has forgotten and pair again, instead of stopping
     * at the diagnostic (#290, #335).
     *
     * When a peripheral discards its half of the pairing, BlueZ replays the
     * dead key forever: every connect fails during encryption and the host
     * never invalidates anything, so the scale is unreachable until someone
     * runs `bluetoothctl remove` by hand. With this on, the bond is cleared once
     * per connect, on three attempts that show the scale refusing the key.
     * Every BlueZ gives a refused key and a weak radio link the same
     * `le-connection-abort-by-local` (#471), so the error alone is not enough.
     * BlueZ 5.83 and later (Home Assistant OS 16.2 and later) say why a
     * connection ended, and only a reported refusal counts there. With older
     * BlueZ it goes by how the connection ended: over a refused key this host
     * ends it itself, shortly after the error, while a weak radio link drops
     * it with the error. A connect timeout never counts.
     *
     * Opt-in, because on these scales a bond dropped in error costs a physical
     * re-pair at the device.
     */
    auto_clear_stale_bond: z.boolean().optional().nullable(),
    /**
     * Longest wait, in minutes, before a bonding scale is connected and asked
     * to pair again after a pairing nobody confirmed on it (#471, D063).
     * Default 60; 0 tries again on every scan, as releases before it did.
     *
     * A Beurer scale shows a fresh code for every pairing and waits for SET.
     * Nobody standing there used to mean a new code every two or three
     * minutes, all night. Now, once our pairing agent has handled such a
     * request and the cycle ends with the scale still unpaired, the scale is
     * not connected to again for 2 minutes three times, then twice as long
     * each time (4, 8, 16, 32 minutes and so on) until the wait reaches this
     * cap, and then for the cap each time (`pairingRetryDelayMs`). It goes at
     * once when the scale comes back after a scan without it, when its
     * advertisement shows a new weigh-in (Beurer BF720 family), when it is
     * paired by other means, or after a restart.
     *
     * Read on every cycle (hot-swap). node-ble only, and only in continuous
     * mode: a single run is a fresh process and starts without the memory.
     */
    pairing_retry_max_min: z.number().int().min(0).max(1440).optional().nullable(),
    /**
     * Power-cycle the HCI controller with `btmgmt` after every GATT session
     * (#80). Default true; `false` skips that one step and nothing else.
     *
     * The cycle exists for the Broadcom "zombie discovery" state, where BlueZ
     * reports Discovering=true while the controller has stopped scanning.
     * This switch was added to test whether the cycle makes a Beurer scale
     * reject its stored key on the next connect; #417 showed it is not the
     * cause (that is the missing host IdKey, see adapter_privacy), and it is
     * kept as a diagnostic switch. The D-Bus reset, the failed-GATT cleanup and
     * the reactive recovery tiers all still run, and so does the reactive
     * power-cycle when BlueZ does not complete a Disconnect (a link it keeps
     * listing as connected, #472, D062).
     *
     * node-ble only: noble resets the adapter only reactively, and the proxy
     * transports never touch the host adapter.
     */
    preemptive_adapter_reset: z.boolean().optional().nullable(),
    /**
     * Turn on LE privacy on the host adapter with an IRK derived from its
     * address, so pairing hands the scale a host identity key (#417).
     *
     * A Beurer BF915 keeps a bond only from a peer that distributed an IRK, and
     * Linux distributes one only while the adapter has privacy enabled, which
     * is off by default. Without it every bond BlueZ makes is rejected on the
     * next reconnect with `PIN or Key Missing`.
     *
     * Off by default because privacy is adapter-wide: every LE connection and
     * active scan on that adapter, including Home Assistant's own Bluetooth
     * integration, then uses a random address. Read once at start-up
     * (restart-required). node-ble on Linux only.
     */
    adapter_privacy: z.boolean().optional().nullable(),
    /**
     * Keep pairings made with Bluetooth's public debug key, by running
     * `btmgmt debug-keys on` before each connect (#566).
     *
     * A Beurer BF500 pairs with the debug key, and the Linux kernel drops such
     * a key as soon as the pairing ends unless the adapter has the debug-keys
     * setting on, so the scale asks for a new pairing on every connection
     * while BlueZ still lists it as bonded.
     *
     * Off by default because the debug key pair is public: the setting keeps
     * debug-key pairings of every device on the adapter, not only the scale,
     * and anyone who records such a pairing can work out its key. Normal
     * pairings are not affected. Read once at start-up (restart-required).
     * node-ble on Linux only.
     */
    adapter_debug_keys: z.boolean().optional().nullable(),
    /**
     * Minutes of total advertisement silence before a proxy transport is
     * treated as wedged rather than idle (#281). 0 disables the check.
     *
     * `mqtt-proxy` and `esphome-proxy` have no in-app liveness recovery: a
     * wedged link and a house where nobody has weighed in look identical,
     * because the reading wait never resolves in either case. Advertisements
     * are the signal that separates them, since they flow constantly from any
     * nearby device while the link is alive.
     *
     * The window is deliberately long. Getting this wrong means restart-looping
     * somebody whose proxy sits somewhere genuinely quiet, which is worse than
     * the bug it fixes.
     */
    proxy_liveness_timeout_min: z.number().int().min(0).max(1440).optional().nullable(),
    mqtt_proxy: MqttProxySchema.optional(),
    esphome_proxy: EsphomeProxySchema.optional(),
    ha_bluetooth: HaBluetoothSchema.optional(),
  })
  .refine((ble) => ble.handler !== 'mqtt-proxy' || ble.mqtt_proxy !== undefined, {
    message: 'mqtt_proxy config is required when handler is "mqtt-proxy"',
    path: ['mqtt_proxy'],
  })
  .refine((ble) => ble.handler !== 'esphome-proxy' || ble.esphome_proxy !== undefined, {
    message: 'esphome_proxy config is required when handler is "esphome-proxy"',
    path: ['esphome_proxy'],
  })
  .refine((ble) => ble.handler !== 'ha-bluetooth' || ble.ha_bluetooth !== undefined, {
    message: 'ha_bluetooth config is required when handler is "ha-bluetooth"',
    path: ['ha_bluetooth'],
  });
// NOTE: force_scale_adapter also requires a scale_mac, but that pairing is NOT
// checked here. Schema validation runs before applyEnvOverrides (yaml-load.ts),
// so a config.yaml that names a forced adapter and takes its MAC from the
// documented SCALE_MAC Docker override would be rejected while being perfectly
// valid. The check lives in src/run.ts (and in forced-adapter.ts for
// `validate`), after the effective MAC is known.

export const ScaleSchema = z.object({
  weight_unit: z.enum(['kg', 'lbs']).default('kg'),
  height_unit: z.enum(['cm', 'in']).default('cm'),
  /** Unit requested on the physical scale; independent from exported values. */
  display_unit: z.enum(['weight_unit', 'kg', 'lbs', 'st']).default('weight_unit'),
});

export const ExporterEntrySchema = z
  .object({
    type: z.string().min(1, 'Exporter type is required'),
  })
  .passthrough();

const WeightRangeSchema = z
  .object({
    min: z.number().positive('Must be a positive number'),
    max: z.number().positive('Must be a positive number'),
  })
  .refine((range) => range.max > range.min, {
    message: 'max must be greater than min',
  });

/**
 * True for a date string that names a day that actually exists, and is not in
 * the future.
 *
 * The regex above only fixes the SHAPE, so `2024-02-31` and `9999-99-99` both
 * passed validation and went straight into the age arithmetic that drives every
 * body-composition estimate. `new Date('2024-02-31')` is not a safety net
 * either: it normalises to 2024-03-02 rather than failing, which is why the
 * components are compared back against the parsed date instead of merely
 * checking for NaN.
 */
function isRealCalendarDate(value: string): boolean {
  const [y, m, d] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  if (Number.isNaN(parsed.getTime())) return false;
  if (
    parsed.getUTCFullYear() !== y ||
    parsed.getUTCMonth() !== m - 1 ||
    parsed.getUTCDate() !== d
  ) {
    return false;
  }
  return parsed.getTime() <= Date.now();
}

export const UserSchema = z.object({
  name: z.string().min(1, 'User name is required'),
  slug: z
    .string()
    .regex(/^[a-z0-9-]+$/, 'Slug must contain only lowercase letters, numbers, and hyphens'),
  height: z.number().positive('Must be a positive number (e.g., 183)'),
  birth_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be a date in YYYY-MM-DD format (e.g., "1990-06-15")')
    .refine(isRealCalendarDate, {
      message: 'Must be a real calendar date, not in the future (e.g., "1990-06-15")',
    }),
  gender: z.enum(['male', 'female']),
  is_athlete: z.boolean(),
  weight_range: WeightRangeSchema,
  last_known_weight: z.number().nullable().default(null),
  exporters: z.array(ExporterEntrySchema).optional(),
  // Beurer SIG-standard scales (BF720 / BF105) gate measurements behind a
  // User Control Point consent code. Obtain it once by pairing the scale with
  // the Beurer / openScale app (or read it off the scale's control unit), then
  // put it here. z.coerce so a `${ENV}` reference (resolved to a string before
  // schema parse) still validates.
  beurer_pin: z.coerce.number().int().min(0).max(9999).optional(),
  beurer_user_index: z.coerce.number().int().min(0).max(255).optional(),
  /**
   * Write this user's profile (date of birth, gender, height, activity level)
   * into the scale when it has nothing stored. Removing the batteries wipes
   * every slot on a Beurer BF7xx/BF9xx (#229), and the vendor app is otherwise
   * the only way to recreate one. Opt in: the field heuristics are validated
   * against a single captured device.
   */
  beurer_provision: z.boolean().optional(),
  /**
   * Register a NEW user record on the scale instead of consenting to an
   * existing one (#335).
   *
   * A SIG user record exists only after User Control Point "Register New User",
   * and normally only the vendor app performs it, so a scale set up that way
   * refuses every consent code from any other client: there is no record it is
   * entitled to.
   *
   * NOT the first move on a BF915, where the scale's own menu profiles ARE the
   * SIG slots: a factory reset followed by creating U:1 in the menu, with no
   * BLE operation at all, leaves Register New User returning index 2, and
   * consent on index 1 returns the values typed into the menu. On that model
   * the profile and its displayed four-digit consent code come from the menu
   * and this only burns slots (#335).
   *
   * One-shot and opt-in, because it writes a record to the device and the slots
   * are finite. Turn it on once, read the assigned index out of the log, put
   * that in `beurer_user_index`, then turn it off.
   */
  beurer_register_new_user: z.boolean().optional(),
  /**
   * false: a weigh-in the scale measured no body composition for (no usable
   * impedance, no body fat of its own, or one the adapter did not use) exports
   * no body fat, water, bone mass, muscle mass, visceral fat or physique rating
   * instead of estimating them from BMI (#497). Weight, impedance, BMI, BMR and
   * metabolic age still go out. Per user, so a weigh-in follows the matched
   * user's choice. No default, so a config without the key loads as before.
   */
  estimate_body_composition: z.boolean().optional(),
});

export const RuntimeSchema = z.object({
  continuous_mode: z.boolean().default(false),
  scan_cooldown: z.number().int().min(5).max(3600).default(30),
  dry_run: z.boolean().default(false),
  debug: z.boolean().default(false),
  /**
   * Continuous-mode watchdog: exit the process after this many consecutive scan
   * failures (after at least one successful scan). Docker `restart: unless-stopped`
   * then performs a clean BlueZ recovery. Set to 0 to disable.
   */
  watchdog_max_consecutive_failures: z.number().int().min(0).max(1000).default(10),
  /**
   * Auto-reload config.yaml on edit (continuous mode only). When false, only
   * SIGHUP triggers a reload. Useful on flaky filesystems or when restart-based
   * deploys are preferred. Default true.
   */
  watch_config: z.boolean().default(true),
  /**
   * Seconds to wait after a continuous-mode cycle that found no scale, when the
   * radio itself is healthy (`bleFailureKind === 'idle'`).
   *
   * Idle cycles used to go through the same exponential failure backoff as a
   * dead radio, so a house where nobody had stepped on the scale reached the
   * 60 s cap within five cycles and then spent a minute per cycle not
   * listening. A scale that only advertises while somebody is standing on it
   * can weigh in entirely inside that window (#398).
   *
   * Real failures - GATT errors, a wedged controller - keep the 5 s -> 60 s
   * backoff, which is the right thing for those.
   */
  idle_rescan_delay: z.number().int().min(0).max(3600).default(5),
  /**
   * Minimum seconds to wait after a continuous-mode session that connected,
   * heard the scale and then went quiet until its idle timeout
   * (`bleFailureKind === 'no-reading'`, D041), when that is longer than the
   * 5 s -> 60 s retry backoff (#475). The backoff still advances; 0 keeps it
   * exactly as before.
   *
   * For a scale that accepts a connection all the time and keeps its weigh-ins
   * until the next one: a Beurer BF915 showed PAIR through 10 to 15 sessions an
   * hour, all day. A weigh-in made during the wait arrives with the next
   * session; more than 5 minutes late it is a past measurement, which only the
   * exporters that can backdate receive (D027). A scale that does not keep its
   * weigh-ins can lose one made during the wait.
   *
   * node-ble and the mqtt-proxy watcher: nothing else tags 'no-reading'. On the
   * proxy the wait is a hold, not a floor under a backoff: the host does not
   * connect to that scale and the ESP32 is told not to either, other scales and
   * broadcast readings carry on, and there is no backoff to move (#577). A
   * reading starts no hold, a later session that goes quiet does (D058). Must
   * stay far below 2^31 - 1 ms, above which setTimeout fires after 1 ms.
   */
  no_reading_rescan_delay: z.number().int().min(0).max(3600).default(0),
  /**
   * Keep a reading whose export failed and retry it on a later cycle (#412).
   *
   * On by default. The failure it covers is silent and total: a cloud target
   * that is down for an hour loses the weigh-in with no artefact anywhere, and
   * a reporter lost four that way in a week. Bounded at 72 hours, 5 attempts
   * and 50 entries, and only for exporters that can record a past reading.
   *
   * Turning it off restores the previous behaviour exactly, including keeping
   * no queue on disk (the de-duplication marks in `.scale-dedup-marks.json`
   * are written either way). See ADR D014: this persists body composition and a user
   * name by default, which is why it is a decision and not just a flag.
   */
  retry_failed_exports: z.boolean().default(true),
});

export const DockerSchema = z.object({
  mode: z.enum(['pull', 'build']).default('pull'),
});

const AppConfigObjectSchema = z.object({
  version: z.literal(1),
  ble: BleSchema.optional(),
  scale: ScaleSchema.default({
    weight_unit: 'kg',
    height_unit: 'cm',
    display_unit: 'weight_unit',
  }),
  unknown_user: z.enum(['nearest', 'log', 'ignore']).default('nearest'),
  /**
   * What to do with a reading outside the `weight_range` of the user it goes
   * to, whether the weight or the scale's user slot picked that user.
   *
   * `warn` (default) is the behaviour every install has had: log it and export
   * it anyway. `skip` stops before the exporters and before the
   * `last_known_weight` write.
   *
   * The distinction matters because `weight_range` was only ever a MATCHING
   * input, never a guard. A reading nobody's range covers still resolves to
   * somebody, through the single-user tier or the `last_known_weight` proximity
   * tier, and then exports normally. A reporter stood on the scale holding a
   * suitcase, got 178 kg at 0 ohm, and it went to Garmin and to a retained MQTT
   * topic. Worse, `last_known_weight` was rewritten to 178, so the NEXT genuine
   * weigh-in tie-broke to the other user and was dropped (#395).
   *
   * The default stays `warn` so no existing install silently starts discarding
   * readings, but `skip` is the safer setting for a multi-user household.
   */
  out_of_range: z.enum(['warn', 'skip']).default('warn'),
  users: z
    .array(UserSchema)
    .min(1, 'At least one user is required')
    /**
     * The slug is an identity, not a label. Nothing enforced that it was
     * unique, and everything downstream assumes it is: `getExportersForUser`
     * caches by slug and resolves the user with `users.find`, so a second user
     * with the same slug silently inherited the first one's exporters - and
     * with them the first one's Garmin account. The exporter cache made it
     * stick for the life of the process.
     */
    .superRefine((users, ctx) => {
      const seen = new Set<string>();
      users.forEach((user, i) => {
        if (seen.has(user.slug)) {
          ctx.addIssue({
            code: 'custom',
            path: [i, 'slug'],
            message:
              `Duplicate user slug '${user.slug}': each user needs its own slug. ` +
              'Exporters, the retry queue and last_known_weight are all keyed by it.',
          });
          return;
        }
        seen.add(user.slug);
      });
    }),
  global_exporters: z.array(ExporterEntrySchema).optional(),
  runtime: RuntimeSchema.optional(),
  docker: DockerSchema.optional(),
  update_check: z.boolean().default(true),
});

/**
 * The config schema for a config.yaml in `configDir`.
 *
 * Two accounts sharing one token directory means one user's readings upload
 * into the other's account; see findTokenDirCollisions. A relative token_dir
 * is taken from the config's own directory (F-11), so the check needs to know
 * it. Without one it compares from the working directory.
 */
export function createAppConfigSchema(configDir?: string) {
  return AppConfigObjectSchema.superRefine((config, ctx) => {
    for (const c of findTokenDirCollisions(config, configDir)) {
      ctx.addIssue({ code: 'custom', path: c.path, message: c.message });
    }
  });
}

export const AppConfigSchema = createAppConfigSchema();

// --- Standalone types ---

export type WeightUnit = 'kg' | 'lbs';
export type ScaleDisplayUnit = WeightUnit | 'st';

// --- Inferred types ---

export type MqttProxyConfig = z.infer<typeof MqttProxySchema>;
export type EsphomeProxyConfig = z.infer<typeof EsphomeProxySchema>;
export type HaBluetoothConfig = z.infer<typeof HaBluetoothSchema>;
export type BleConfig = z.infer<typeof BleSchema>;
export type ScaleConfig = z.infer<typeof ScaleSchema>;
export type ExporterEntry = z.infer<typeof ExporterEntrySchema>;
export type UserConfig = z.infer<typeof UserSchema>;
export type RuntimeConfig = z.infer<typeof RuntimeSchema>;
export type AppConfig = z.infer<typeof AppConfigSchema>;
export type UnknownUserStrategy = AppConfig['unknown_user'];

// --- Error formatting ---

export function formatConfigError(error: z.ZodError): string {
  const lines = ['Configuration error in config.yaml:', ''];

  for (const issue of error.issues) {
    const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
    lines.push(`  ${path}`);
    lines.push(`    ${issue.message}`);
    lines.push('');
  }

  lines.push(
    `Run '${cliCommand('validate')}' to check your config, or '${cliCommand('setup')}' to reconfigure.`,
  );

  return lines.join('\n');
}
