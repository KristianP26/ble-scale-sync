/**
 * QN-family constants, and the decode narrative that goes with them.
 *
 * Most of this file is evidence rather than code: which capture a value came
 * from, which unit it was hardware-confirmed on, and what was ruled out. It is
 * the only record in the repository of several of those findings. Do not tidy a
 * comment away here without checking what it is the proof of.
 *
 * One wart carried over from the single-file version: the 0xB1/0xB4 narrative
 * below is attached to RESULT_RECORD_CLOCK_TOLERANCE_SEC, while what it
 * actually documents is RESULT_OPCODE_B4 and RESULT_OPCODE_B1 a few lines down.
 */

import { uuid16 } from '../body-comp-helpers.js';

/**
 * Ported from openScale's QNHandler.kt
 *
 * QN / FITINDEX ES-26M style scales (vendor protocol on 0xFFE0 / 0xFFF0).
 *
 * Two very similar layouts:
 *   Type 1 (0xFFE0): FFE1 notify, FFE2 indicate, FFE3 write-config, FFE4 write-time
 *   Type 2 (0xFFF0): FFF1 notify, FFF2 write-shared
 *
 * Some newer firmware (e.g. Renpho ES-CS20M / Elis 1) also exposes an AE00
 * service (AE01 write, AE02 notify) that must be initialized before the scale
 * starts sending measurement data on FFF1.
 *
 * The handshake is notification-driven (matching openScale and the official
 * Renpho app): the scale sends 0x12 (scale info) when FFF1 CCCD is written,
 * and each subsequent command is sent in response to a specific frame:
 *
 *   0x12 (scale info) -> AE01 init (if AE00) -> 0x13 config
 *   0x14 (ready ACK)  -> 0x20 time sync + A2 user profile + "pass" auth
 *                        (no A2 on the 19-byte dialect with ble.qn_weight_ack,
 *                        nor on the 18-, 19- and 20-byte ones with
 *                        ble.qn_user_key)
 *   0x21 (config req)  -> A00D profile frame + 0x22 start measurement
 *   0x10 (weight)      -> parse weight + 0x1F acknowledge stable reading
 *                        (19-byte dialect: nothing; with ble.qn_result_ack a
 *                        0x1F after the result block's 0x16 instead)
 *
 * 0x10 frame (original format, 11 bytes on the wire, `10 0b ..`; 10 in
 * openScale's and our older synthetic tests):
 *   [3-4]   weight (BE uint16, / weightScaleFactor)
 *   [5]     stability (1 = stable, 0 = measuring)
 *   [6-7]   resistance R1 (BE uint16)
 *   [8-9]   resistance R2 (BE uint16)
 *
 * 0x10 frame (ES-30M / VA format, 14 or 15 bytes with the length at [1],
 * picked by that shape, never after a classic 0x12; ES30M_MIN_FRAME_LEN):
 *   [3]     user slot
 *   [4]     state (0x00=measuring, 0x01=stabilizing, 0x02=stable)
 *   [5-6]   weight (BE uint16, / weightScaleFactor)
 *   [7-8]   resistance R1 (BE uint16)
 *   [9-10]  resistance R2 (BE uint16)
 *
 * 0x10 frame (19-byte dialect, 20 bytes, weight at [5..6] /100): see
 *   LIVE20_FRAME_LEN below.
 *
 * 0x12 frame (scale info). Every real one carries its own length at [1]: the
 * classic ones are 15 bytes (ES-CS20M) or 17 (the maintainer's unit, #283),
 * the long ones 18 to 20. openScale's and our older synthetic tests use an
 * 11-byte classic frame, which no capture shows:
 *   [2]     protocol type (echoed back in all config commands)
 *   [10]    flags; bit 0 names the weight divisor, set /100, clear /10
 *           (INFO_DIVISOR_BIT)
 *
 * 0x12 frame (long format, byte[1] == packet length):
 *   [1]     length (18 on the Renpho ES-26M, 20 on the GE CS 10 G)
 *   [2]     protocol/verify byte (0xff on every captured frame)
 *   [3-8]   MAC address, little endian
 *
 *   The two dialects agree on the layout and differ in the value the firmware
 *   ACCEPTS BACK. The 18-byte ES-26M was hardware verified rejecting 0xff and
 *   working on 0x00 (45e4d6e); on the 20-byte GE CS 10 G the vendor app echoes
 *   0xff, and its 0x22 start command is then byte identical to ours (#235).
 *   Note that only the 0x22 matches the app byte for byte: the app's 0x13 and
 *   0x20 are each one byte longer than ours. The 0x20 delta is one trailing
 *   byte before the checksum, the UTC offset (0x08 in the captures), sent
 *   behind `ble.qn_time_sync_long` (see TIME_SYNC_TRAILER). The 0x13 delta IS
 *   in the #235 captures: bytes `[0..6]` match ours and the whole difference
 *   is a pair at `[7..8]` where we send one byte. What that pair means is not
 *   decoded; it is reproducible behind `ble.qn_config_long` (see
 *   CONFIG_TRAILER in frames.ts).
 */

// Type 2 UUIDs (most common variant)
export const CHR_NOTIFY = uuid16(0xfff1);
export const CHR_WRITE = uuid16(0xfff2);

// Type 1 UUIDs (alternate variant, service 0xFFE0)
export const CHR_NOTIFY_T1 = uuid16(0xffe1);
export const CHR_WRITE_T1 = uuid16(0xffe3);

/**
 * The two frames the Arboleaf vendor app sends between START (0x22) and the
 * first live 0x10 weight frame, replayed verbatim from the HCI capture in #331
 * (Arboleaf CS10E, iOS PacketLogger, identifying data stripped by the
 * reporter). The scale answers each with `a5 04 <sub-index> <checksum>` and
 * only then starts streaming.
 *
 *   a4 0f 01 21 0a 48 08 f1 0a 33 08 da 08 80 c7
 *   a4 0f 01 22 06 78 09 f3 07 db 01 c1 01 a5 9a
 *
 * Opcode 0xA4, length 0x0F, then 0x01, a sub-index (0x21 then 0x22), ten
 * payload bytes, and the family's usual sum-of-preceding-bytes checksum, which
 * both frames satisfy.
 *
 * THE PAYLOAD IS NOT DECODED. The five uint16 pairs in each frame look like
 * per-user calibration or a previous measurement handed back, the same shape as
 * the 0xA2 weight anchor, so replaying one person's bytes on another person's
 * scale may or may not be right. That is exactly why this is opt-in
 * (`ble.qn_a4_prelude`) and off by default: the reporter's own log shows the
 * add-on going silent precisely where these two frames belong, so it is worth
 * being able to try, but it is not something to hand the rest of the QN family
 * on spec. If it works for more than one unit, the payload deserves decoding
 * before this becomes a dialect default.
 *
 * Two Android captures of another reporter's Arboleaf (#75, #331) back that
 * caution. The app sends the same two frames there with DIFFERENT payload
 * bytes (`a4 0f 01 21 0a 5b 09 53 0a e9 09 d5 0c a1 14`), so the payload is per
 * user or per session, not a constant. Both send them only after the two
 * weight-anchor A2 frames, and in the later capture the first live 0x10
 * arrives before them, so on that unit they are not what opens the stream.
 * With `ble.qn_weight_ack` set on any dialect but the 20-byte extended one
 * they therefore go out after that A2 pair; the extended order is unchanged.
 *
 * The values in the #75 frames are of the same size and spread as the
 * 19-byte dialect's result block (see LIVE20_FRAME_LEN) from that same unit,
 * so the payload looks like a previous measurement record of the person who
 * captured it, handed back to the scale. Hypothesis only: one value lines up
 * exactly, the rest are 3 to 10 percent apart. Replaying it on another
 * person's scale is one more reason this stays off by default.
 */
export const A4_PRELUDE: readonly (readonly number[])[] = [
  [0xa4, 0x0f, 0x01, 0x21, 0x0a, 0x48, 0x08, 0xf1, 0x0a, 0x33, 0x08, 0xda, 0x08, 0x80, 0xc7],
  [0xa4, 0x0f, 0x01, 0x22, 0x06, 0x78, 0x09, 0xf3, 0x07, 0xdb, 0x01, 0xc1, 0x01, 0xa5, 0x9a],
];

/** Gap between the two prelude frames, matching the capture's pacing. */
export const A4_PRELUDE_GAP_MS = 200;

// AE00 service UUIDs (newer firmware, e.g. Renpho ES-CS20M)
export const CHR_AE01 = uuid16(0xae01);
export const CHR_AE02 = uuid16(0xae02);

// Service UUIDs for matching
export const SVC_T1 = 'ffe0';
export const SVC_T2 = 'fff0';
// AE00 vendor service (JieLi chip; newer QN firmware, e.g. Renpho Elis 1). Not
// shared with the fff0 Inlife/1byone/Eufy cluster (#235), but not unique to QN
// either: a 0x1A10 / 55AA-family scale carries it too (#436), which
// qnMatches() handles before it trusts AE00.
export const SVC_AE00 = 'ae00';

// SIG Body Composition / Weight Scale services. A 'renpho'-named device that
// advertises these but NO QN vendor service is a Renpho ES-WBE28 (#191),
// handled by RenphoScaleAdapter — see matches().
export const SVC_SIG_BCS = '181b';
export const SVC_SIG_WSS = '181d';

// SIG User Control Point + Weight Measurement. Together these identify a SIG
// consent scale (Beurer BF7xx/BF9xx), which also exposes a vendor 0xFFF0
// service and would otherwise be claimed by the nameless fallback in matches()
// (#229). The User Control Point belongs to the User Data service, which QN
// scales do not implement.
export const CHR_SIG_USER_CONTROL_POINT = uuid16(0x2a9f);
export const CHR_SIG_WEIGHT_MEASUREMENT = uuid16(0x2a9d);

/** Seconds from Unix epoch to 2000-01-01 00:00:00 UTC. */
export const SCALE_EPOCH_OFFSET = 946684800;

/**
 * Sub-command of the A00D frame `a0 0d 04 <mask> 00 .. <checksum>`, which the
 * handshake used to send in reply to every 0x21 config request (#461).
 *
 * It is not a history response. In the vendor's published Android SDK (qnsdkX
 * 2.37.2) this exact frame, sub-command 0x04 with a bit mask at [3], is the
 * command that DELETES USERS from the scale: bit i-1 set means slot i is
 * deleted, so 0xFC clears slots 3 to 8 and 0xFE slots 2 to 8. The scale's
 * answer `a1 .. 04 <mask> 01` is that command's success reply, and the scales
 * in our logs send exactly that: #461 `a1 06 04 fc 01 a8`, #213, #253 and #75
 * `a1 06 04 fe 01 aa`. The classic scale in #283 does not answer it at all.
 *
 * The bytes came from openScale (0xFE, from an ES-30M capture) and from
 * vendor-app captures (0xFC on #235 and #75, 0xFE on #331). The vendor apps do
 * send it, but in the SDK only with the slots an app asks to delete, which
 * reads as an app removing users its account does not own (hypothesis). Sent
 * blind with a fixed mask, it could delete other people's slots on a shared
 * scale, together with any weigh-ins the scale still held for them.
 *
 * So it is no longer sent by default on any dialect: the SDK never sends it
 * unless an app asks for a deletion, so the firmware cannot depend on it, and
 * the classic scale ignores it. The byte it carried used to be read as
 * selecting between a live stream and stored history; that reading is
 * withdrawn, the captures that seemed to support it are the vendor apps
 * deleting slots. `ble.qn_report_byte` still sends the frame with the given
 * mask, for an install that worked with it and stops working without it.
 */
export const USER_DELETE_SUBCOMMAND = 0x04;

/**
 * User key at [4..5] of the A00D #2 profile frame ("visit"), the one the
 * vendor apps send (#463).
 *
 * Per the vendor's published SDK the key is a secret the app chooses when it
 * registers a user on the scale (1 to 9999), and the scale keeps it per user
 * slot. Four vendor apps send 1000 here: the GE app (#235), the Arboleaf app
 * (#331), the Feelfit app on a Physiq (#463) and the Arboleaf app on a 20-byte
 * CS10G, which accepts it for the slot that app registered (#501). openScale
 * sends 8, which the 18-byte Renpho in #213 and #253 accepts
 * (`a1 06 02 01 01`) and which the Physiq (#461), a never-paired Renpho Elis 1
 * (#75), two Arboleafs (#75, #331), the GE CS 10 G (#235) and the CS10G (#501)
 * refuse (`a1 06 02 01 00`). Every refused unit that was weighed during the
 * connection then streamed no live weight, and every accepting one streamed;
 * that the refusal is the cause is a hypothesis, as other frames always
 * differed too.
 *
 * Neither value can be the default for the whole family, and the scale's own
 * record of the key is only readable over a characteristic the Physiq lacks.
 * So `ble.qn_user_key` sets it per install, and this is the value used when
 * the 19-byte dialect sends the vendor frame without that option (D033).
 */
export const VENDOR_APP_USER_KEY = 0x03e8;

/**
 * Algorithm byte at [10] of the profile frame, the default when
 * `ble.qn_algorithm` is unset. Per the vendor's published SDK the scale never
 * reports it: the app picks a body-fat method from its own settings for the
 * scale model and maps it to this byte (method 5 maps to 4), adding
 * VISIT_ATHLETE_STEP for an athlete older than 17 (VISIT_ATHLETE_MIN_AGE).
 * For an 8-electrode scale whose settings name no method the SDK sends 7.
 * The Feelfit capture on the 18-byte Physiq carries 0x0e for an athlete
 * (#463); the GE and Arboleaf (19-byte) app frames in frames.ts carry 0x04. The
 * 19-byte dialect keeps 0x04 for everyone: an athlete value there is untested
 * (D047). Nothing in the frames tells which value a unit expects, so this
 * stays the default and the option sets another one (#331, D095).
 */
export const VISIT_ALGORITHM = 0x04;
export const VISIT_ATHLETE_STEP = 10;
export const VISIT_ATHLETE_MIN_AGE = 18;

/**
 * Scrambled impedance (#461).
 *
 * Some QN scales say in their advertisement that they scramble the resistance
 * bytes they send. The vendor's published Android SDK (qnsdkX 2.37.2) reads it
 * like this, and does nothing else to a 4-electrode resistance (no scaling):
 *
 *   - the manufacturer data (after the company id, 0xFFFF or 0x01A8) carries a
 *     model marker at [11]; the markers below belong to the scales the SDK
 *     drives with its newer ("VA") protocol, whose model number is the value;
 *   - on those, bit 2 of [15] set means "resistance scrambled";
 *   - a scrambled resistance has bits 3 and 5, and bits 0 and 4, swapped in
 *     each of its two bytes before the bytes form the big-endian value.
 *
 * Two real units bracket it. The #461 Physiq advertises marker 0x61 with [15]
 * = 0x15 (flag set) and sends 4303, 4301 and 4317, which unscramble to 502,
 * 500 and 501 ohm. The #75 Renpho Elis 1 advertises 0x60 with [15] = 0x01
 * (flag clear) and sends 507/505 as they are. Every QN unit we have logs from
 * then lies between 493 and 513 ohm.
 *
 * Not a tenth of an ohm: 4303 / 10 lands in the body range only because the
 * scrambled high byte of 0x01 is 0x10, and the vendor SDK never divides. Not
 * decided from the value either: the high bytes 0x00, 0x02 and 0x04 unscramble
 * to themselves, so a resistance of 151-255, 512-767 or 1024-1200 mostly stays
 * inside the body range either way, off by up to 39 ohm, with nothing to show
 * for it. So the advertised flag decides whenever the session has an
 * advertisement, whatever it says.
 *
 * One exception, on the 18-byte dialect only, for a session that got no
 * advertisement at all (#463, D071): a resistance whose high byte is 0x10 or
 * 0x12 (4096-4351, 4608-4863) is read unscrambled. No body sends that as it
 * is, the processor would drop it as sent, and its unscrambled value is
 * 256-511 or 768-1023, inside the body range: of the values unscrambling would
 * move into the range, exactly these are 4096 or more. The other twenty
 * (135-143, and eleven between 1201 and 1214) sit at the edge of the range,
 * where a clear resistance can be, so they stay as sent, as does every value
 * already in the range. That is why a scrambled 151-255, 512-767 or 1024-1200
 * still cannot be told from a clear one without the advertisement. The vendor
 * SDK has no such rule; it never connects without the advertisement.
 *
 * The SDK also defines a flag for its older scale family (bit 0 of [12]), but
 * its category there depends on the advertised name and services as well, and
 * no unit of that kind in our logs sets it, so it is not read here.
 */
export const SCRAMBLE_MARKER_OFFSET = 11;
/** High bytes of an 18-byte resistance read unscrambled without an advertisement (D071). */
export const SCRAMBLED_ONLY_HIGH_BYTES: readonly number[] = [0x10, 0x12];
export const SCRAMBLE_FLAG_OFFSET = 15;
export const SCRAMBLE_FLAG_BIT = 0x04;

/** Company ids the SDK accepts on a QN advertisement. */
export const QN_COMPANY_IDS: readonly number[] = [0xffff, 0x01a8];

/** Model marker at [11] -> model number, for the scales that may scramble. */
export const SCRAMBLE_CAPABLE_MARKERS: ReadonlyMap<number, number> = new Map([
  [0x60, 128],
  [0x65, 128],
  [0x66, 128],
  [0x68, 128],
  [0x61, 129],
  [0x62, 129],
  [0x51, 134],
  [0x52, 134],
  [0x67, 152],
  [0x69, 152],
  [0x80, 143],
]);

/** A resistance at or above this means no contact, as in the vendor SDK. */
export const NO_CONTACT_RESISTANCE = 60000;

/**
 * Grace period (ms) to wait for an impedance frame after the first stable
 * R1=R2=0 frame on long-frame variants (e.g. ES-26M). If an impedance frame
 * arrives within this window, it supersedes the weight-only reading. If not,
 * the weight-only reading is accepted on the next stable frame.
 */
export const IMPEDANCE_GRACE_MS = 1500;

/**
 * Bit of the 0x12 flags byte [10] that names the weight divisor: set is /100,
 * clear /10, as the vendor's published SDK reads it on its classic and its VA
 * decoder alike; the rest of the byte is unit and feature flags. openScale
 * compares the whole byte with 1, which made the 17-byte classic frames
 * ([10] 0x03: the maintainer's unit, #283) /10 although those scales send
 * /100. Every 0x12 in our logs sets the bit (0x01, 0x03, 0x07, 0x0f, 0x17;
 * 0x05 in an external write-up) and every weight whose true value is known
 * came in hundredths. /10 is the SDK's word only: no unit has sent the bit
 * clear (D068).
 */
export const INFO_DIVISOR_BIT = 0x01;

/**
 * Shortest live 0x10 read in the ES-30M (VA) layout: [3] user slot, [4]
 * state, [5..6] weight, [7..10] the two resistances. Every such frame in our
 * logs is 14 bytes (`10 0e ff 01 ..`, #253, #84) or 15 (`10 0f ff 01 ..`,
 * #463), with its length at [1], after an 18-byte 0x12; every classic frame
 * is 11 bytes (`10 0b ..`). The frame picks the layout, not the divisor, and a
 * session whose 0x12 was classic never reads it: the vendor's published SDK
 * reads a 14-byte classic frame too, in the original layout (D068).
 */
export const ES30M_MIN_FRAME_LEN = 14;

/**
 * Band a live 0x10 weight must fall in for the divisor its 0x12 frame named to
 * be taken as is. Outside it, or with no 0x12 at all, the divisor is in doubt
 * and both readings of the raw value are weighed (review C-06, see
 * `QnScaleAdapter.resolveWeight`). Until D068 the long 0x12 named /10
 * whatever its flags said, and this band turned its captured ES-26M frames
 * (978.5 kg that way) back into 97.85 kg; under 25 kg it could not.
 */
export const WEIGHT_CERTAIN_MIN_KG = 5;
export const WEIGHT_CERTAIN_MAX_KG = 250;

/**
 * How close to a user's `last_known_weight` a candidate weight must be to count
 * as that user's, as a share of it. The two candidates differ tenfold, so this
 * only has to separate a body from a tenth or ten times of one.
 */
export const LAST_KNOWN_WEIGHT_TOLERANCE = 0.15;

/**
 * Max age (seconds) of a 0x23 stored record relative to session start for it to
 * count as the weigh-in of this session. Mirrors openScale QNHandler's
 * MAX_STORED_RECORD_AGE_BEFORE_SESSION_SECONDS, which needs it because openScale
 * dates such a record by its receipt (#213 / #75). An older record is not read,
 * except on the 18-byte dialect with `ble.qn_user_key`, where it is the scale's
 * memory and goes out as history with its own time (#463, D065). While an
 * 18-byte weigh-in waits for the scale's stored ones (STORED_ANSWER_HOLD_MS),
 * a record from the last 90 s is not taken for this session's weigh-in: that
 * one is the weigh-in being held.
 */
export const MAX_STORED_RECORD_AGE_SEC = 90;

/**
 * Bounded re-query of the 0x22 stored-data command when a 0x23 record is stale
 * or empty. V10 firmware may return an old slot first and only save the fresh
 * weigh-in a moment later, so we re-ask a few times (openScale retries 10x/5s;
 * we use a shorter window to fit the scale's brief connection). #213 / #75.
 */
export const MAX_STORED_QUERY_ATTEMPTS = 6;
export const STORED_QUERY_RETRY_MS = 3000;

/**
 * Cap on AE00 challenge responses per session. The captured vendor exchange
 * contains exactly one scale-issued challenge; more than a couple means the
 * scale is rejecting the response, and answering forever would be a write storm.
 */
export const MAX_AE00_RESPONSES = 3;

/**
 * Smallest 0x12 scale-info frame that carries a usable vendor protocol type at
 * byte[2]. The 18-byte Renpho ES-26M frame does not: that hardware was verified
 * working with proto 0x00 (45e4d6e). The 20-byte GE CS 10 G frame does: the
 * vendor app echoes its byte[2] (0xff) in 0x13/0x20/0x22 on the same scale, and
 * the frame carries two extra fields before the checksum, so it is a later
 * revision of the same layout (#235).
 */
export const EXTENDED_INFO_FRAME_LEN = 20;

/**
 * The feature flags of a long 0x12 frame sit at [18], and only a frame longer
 * than 19 bytes has them: on a 19-byte frame that byte is the checksum. Bit 5
 * is what the vendor's published SDK calls the dynamic package. The SDK sends
 * its 0xB7 only to a scale with the bit set, and the weigh-ins of the scales
 * that have it (GE CS 10 G 0x2b, CS10G 0x3b, CS10E 0xeb) all come as 0xB1 or
 * 0xB4 result frames. The Arboleaf CS10K sends 0x0b, no bit, and weighs in
 * with the 19-byte dialect's 0x10 result block (#530). The bit is a
 * correlation over five units, not a documented switch.
 */
export const INFO_FEATURES_OFFSET = 18;
export const INFO_DYNAMIC_PACKAGE_BIT = 0x20;

/**
 * Smallest long 0x12 frame whose byte[2] is echoed back on the first attempt.
 *
 * Separate from EXTENDED_INFO_FRAME_LEN on purpose: that constant decides which
 * dialect the scale speaks (and therefore whether the measurement trigger and
 * the result-frame decode apply), this one decides only which protocol byte to
 * open with. The 18-byte frame opens with 0x00 because a working unit sits
 * behind that value; anything longer opens with the echo.
 */
export const PROTO_ECHO_MIN_INFO_FRAME_LEN = 19;

/** Protocol byte for a long frame whose byte[2] is not echoed back. */
export const LEGACY_PROTO_TYPE = 0x00;

/**
 * Measurement trigger for the extended dialect (#235).
 *
 * On the GE CS 10 G the vendor app writes this frame twice immediately after the
 * 0x22 START, and the 0x10 weight stream begins straight afterwards. Without it
 * the scale accepts the whole handshake, answers 0x14 and 0x21, and then goes
 * quiet: @hedoric's retest on the proto fix confirmed every other command is now
 * byte identical to the app's and this is the only remaining difference.
 *
 * Payload bytes [3..4] are a big-endian u16 of kg*100: the capture's 0x1e23 is
 * 7715, i.e. 77.15 kg, against a subject who weighed about 78. They are the
 * weight the scale last knew for the selected user, and the scale gates the
 * weigh-in on them. @hedoric's A/B on one scale in one session: 76 kg against
 * this hardcoded 77.15 completes every time, 65 kg against it hands over a
 * clean handshake and then silence every time, and the same 65 kg person
 * through the vendor app -- which sends her real last-known weight -- completes.
 * So replaying the constant only ever served people who happen to weigh about
 * 77 kg. `buildMeasurementTrigger` derives it from the configured user instead.
 *
 * It is a well formed QN frame (checksum = sum of the preceding bytes) but a
 * DIFFERENT one from the A2 user profile we already send at ready time, which
 * carries 0x32 and the user's age. That frame is left as openScale has it: it
 * shares this shape, and under the reading above its payload would decode as an
 * implausible ~128 kg, but no capture shows the vendor app sending it and one
 * blind edit per release is enough.
 */
export const TRIGGER_WEIGHT_FALLBACK_KG = 77.15;

/**
 * How many times the vendor app repeats the trigger, and the gap left between
 * the copies.
 *
 * The count is from captures on both long dialects (#235 GE CS 10 G, #331 and
 * #75 Arboleaf). The 150 ms gap is NOT: the #235 work recorded no timing, and
 * the Arboleaf capture's own gap is 71 ms. It is kept for the es26m anchor as
 * well, because in that capture the second copy reaches the scale only after
 * the scale has acked the first (`a3 04 01 a8`, 62 ms after it), and a 71 ms
 * gap at the host can arrive shorter than that through a proxy transport.
 * 150 ms holds the captured order, A2 -> a3 -> A2, with margin.
 */
export const TRIGGER_REPEATS = 2;
export const TRIGGER_GAP_MS = 150;

/**
 * Delay from the 0x22 START to the first of the two weight-anchor A2 frames on
 * every dialect except the 20-byte extended one (`ble.qn_weight_ack`, #331).
 *
 * From an Android btsnoop of the Arboleaf app completing a weigh-in on the
 * 19-byte es26m dialect (#331, 2026-09-29): START, then the first A2 75.0 ms
 * later. It is a host-side time, so through a proxy it is a minimum rather
 * than an exact value. The extended dialect does not use it: its burst starts
 * straight after START, which is what was confirmed on that hardware.
 */
export const POST_START_ANCHOR_DELAY_MS = 75;

/**
 * How long the 20-byte extended dialect waits for the scale's answer to the
 * profile frame before it sends the 0x22 START and the weight anchor anyway,
 * with `ble.qn_user_key` (#501).
 *
 * The Arboleaf CS10G app sends both only once the scale has answered the
 * profile frame (`a1 <len> 02 ..`), as the vendor's published SDK does, and the
 * 18-byte dialect already sends its 0x22 on that answer (D065). Through the
 * ESP32 proxy the CS10G's answer reached the host 0.26 to 0.40 s after the
 * frame was written (#501), so 1 s leaves room for a slower link; an answer
 * lost in transit costs that second and nothing else.
 */
export const VISIT_ANSWER_TIMEOUT_MS = 1000;

/**
 * Completed-weigh-in result frames on the extended dialect (#235).
 *
 * The 20-byte GE CS 10 G / "Fit Plus" does NOT stream 0x10 live frames after a
 * full body-composition weigh-in. Once the impedance sweep finishes it sends a
 * burst of result frames the adapter had been dropping at the ignore branch, so
 * the handshake succeeded end to end yet nothing ever reached the exporters:
 *
 *   0xB1 .. 03 01 : live sweep record, 44 bytes. THE weight source.
 *       [2]     how many parts the record came in, [3] which part this is:
 *               03 01 here, one 119-byte part 01 01 on a 20-byte CS10E over
 *               an ESPHome proxy (#331). The fields below are the first part's.
 *       [4]     user slot (#501)
 *       [5-6]   weight, LE uint16, /100 kg
 *       [7..]   impedance channels and the scale's own results; the one-part
 *               layout is at decodeExtendedResult (#331)
 *   0xB4 .. 04 01 : stored history record, 44 bytes. Weight only when fresh.
 *       [7-10]  record timestamp, LE uint32 (scale 2000-epoch)
 *       [11-12] recorded weight, LE uint16, /100 kg
 *       [13..]  impedance channels, all zero on a record the scale has not
 *               finished computing
 *
 * The 0xB4 was originally read as the authoritative final weight. It is not: it
 * is a HISTORY record, and the timestamp at [7] proves it. In @hedoric's own
 * three-connect log the first connect's 0xB4 carries 67.10 kg stamped six days
 * earlier with an all-zero impedance body, while the 0xB1 in the same burst
 * carries the live 75.25 kg; the third connect's 0xB4 is stamped 178 seconds
 * before the session began, which is the PREVIOUS connect's weigh-in. Preferring
 * 0xB4 therefore publishes a stale weight, and on that first connect it would
 * have exported 67.10 kg to Garmin for a 75 kg user. The middle connect sends no
 * 0xB4 at all, so 0xB1 is not a fallback in any case: it is the live value.
 *
 * The 0xB4 is still accepted when it was written during this session (its
 * timestamp no more than RESULT_RECORD_CLOCK_TOLERANCE_SEC before the session
 * opened), since a genuinely current record is the scale's own averaged figure.
 * That is deliberately stricter than the backward-looking window the 0x23
 * stored records use (MAX_STORED_RECORD_AGE_SEC): see the 0xB4 branch in
 * dialects/ext20.ts for why. Anything older is left to the stored-record path.
 *
 * @hedoric hardware-verified the live values against the scale's own display:
 * 75.20 kg, BMI 20.2 in the 0xB1 03 03 tail, cross-checked as
 * 75.20 / 1.93^2 = 20.19. Every frame carries the standard QN trailing sum.
 *
 * Impedance is deliberately NOT forwarded to the BIA estimator. Per the
 * vendor's published SDK the channels are the 8-electrode segment impedances
 * in 0.1 ohm (EIGHT_CHANNEL_ORDER): a few hundred ohm on each limb and a few
 * tens on the trunk, none of them the single whole-body value computeBiaFat
 * expects (it divides height^2 / impedance). The reading carries impedance 0,
 * so without the scale's own composition the body composition falls back to
 * the same profile-based estimate broadcast-only scales use.
 */
/**
 * How far before the session's start a 0xB4 record may be stamped and still
 * count as this weigh-in. Covers clock offset between the scale and the host,
 * nothing more: anything genuinely earlier is a previous measurement.
 */
export const RESULT_RECORD_CLOCK_TOLERANCE_SEC = 10;

export const RESULT_OPCODE_B4 = 0xb4;
export const RESULT_OPCODE_B1 = 0xb1;
export const RESULT_MIN_WEIGHT_KG = 5;
export const RESULT_MAX_WEIGHT_KG = 300;

/**
 * The extended dialect's 0xB1 record without the four header bytes and the
 * checksum: what the parts of a split record add up to, and what the one-part
 * frame (119 bytes) carries between them (#501, D103).
 */
export const EXTENDED_RESULT_RECORD_LEN = 114;

/**
 * How long a split 0xB1 whose first part carried the weight waits for its
 * other parts when a configured user's profile frame went out (#501, D103).
 * Parts 2 and 3 came 0 to 97 ms apart in the log of 2026-11-09, and in the two
 * whole triples of 2026-11-15 part 2 came 1 ms and part 3 93 and 104 ms after
 * part 1; the first part came 0.12 to 0.2 s after the last 0xB4. So 5 s is
 * generous; the cost is only paid when parts are lost, as a weigh-in 5 s later.
 */
export const EXTENDED_RESULT_PARTS_HOLD_MS = 5_000;

/**
 * How far a 0xB1 put together from several parts may have its BMR from
 * Katch-McArdle on its own lean mass (370 + 21.6 x lean kg) and still count as
 * the parts of one weigh-in (#501, D103): JOINED_BMR_TOLERANCE_BASE_KCAL plus
 * JOINED_BMR_TOLERANCE_PER_KG_KCAL per kg of weight (joinedBmrToleranceKcal).
 * The rounding of the inputs alone can move the difference by up to about
 * 0.6 + 0.0108 x weight kcal (BMR to a whole kcal, body fat to 0.1 %, weight
 * to 0.01 kg), so the allowance grows with the weight. The two whole triples of
 * the CS10G logged on 2026-11-15 are within 0.4 kcal at 78.5 kg, where 1.9 is
 * allowed, and the two of 2026-12-01 within 0.9 kcal at 80.05 kg; the mix of two
 * weigh-ins in the fixtures is further off. One-part records do not need it:
 * they cannot mix two weigh-ins.
 */
export const JOINED_BMR_TOLERANCE_BASE_KCAL = 1;
export const JOINED_BMR_TOLERANCE_PER_KG_KCAL = 0.011;

/**
 * The 19-byte dialect's weigh-in stream (Arboleaf, #331, D037).
 *
 * After START this dialect streams 20-byte 0x10 frames:
 *
 *   [0]     0x10
 *   [1]     total length, 0x14 (0x15/0x16 carry their own, 0x10)
 *   [2]     the scale's user slot the weigh-in is for (254 a guest), first
 *           part only; 0x01 in every log so far
 *   [3]     status: 0x00 measuring, 0x01 stable, 0x02 result block
 *   [4]     part: high nibble the part count, low nibble the index (0x11 = 1/1)
 *   [5..6]  weight, BE u16 /100 kg, first part only. /100 whatever
 *           weightScaleFactor says
 *   [7..18] zero while measuring
 *   [19]    sum of the preceding bytes
 *
 * The first DEBUG log of a complete weigh-in (#331, 2026-10-06): the scale
 * streams status 0x00 frames, sends one stable frame
 * (`10 14 01 01 11 1e 05 .. 5a`, 76.85 kg), then stays silent for 13.15 s while
 * it runs its BIA, then sends `23 00 .. 00 23`, a three-part result block
 * (`[4]` 0x31, 0x32, 0x33) and two 16-byte frames, `15 10 ff ..` and
 * `16 10 ff ..`. 0x16 is the last frame of the weigh-in, 13.96 s after the
 * stable one. Every one of those frames closes under the sum checksum.
 *
 * The result block and 0x15/0x16 are decoded per the vendor's published SDK
 * (qnsdkX 2.37.2), which reads them for its 8-electrode scales; see
 * EIGHT_CHANNEL_ORDER and RESULT16_FRAME_LEN. `23 00 .. 00 23` is the scale's
 * answer to our 0x22 when it holds no stored weigh-ins (0 parts at `[4]`), not
 * the end of the BIA: the same SDK reads 0x22 as a request for the stored
 * records of a mask of user slots, and those come back as 0x23 (see
 * STORED_OPCODE_COMPOSITION).
 */
export const LIVE20_FRAME_LEN = 20;
export const LIVE20_STATUS_MEASURING = 0x00;
export const LIVE20_STATUS_STABLE = 0x01;
export const LIVE20_STATUS_RESULT = 0x02;

/**
 * 0x15 and 0x16, the 16-byte frames that close a 19-byte weigh-in (#331): the
 * scale's own results, per the vendor's published SDK (qnsdkX 2.37.2). `[2]` is
 * 0xff, `[15]` the sum checksum; values are BE u16 unless noted.
 *
 *   0x15  [3..4] BMI x0.1, [5..6] water x0.1 %, [7..8] muscle, [9] visceral
 *         fat (1 byte), [10] body age (1 byte), [11..12] BMR kcal,
 *         [13..14] protein x0.1 %
 *   0x16  [3] heart index x0.1 (1 byte), [4..5] bone, [6..7] lean body mass
 *         x0.1 %, [8..9] subcutaneous fat x0.1 %, [10..11] skeletal muscle
 *         x0.1 %, [12..13] score x0.1, [14] body type (1 byte)
 *
 * Muscle and bone are x0.1 % of the body weight when bit 0 of the ready
 * frame's (0x14) `[3]` is set, and kg x0.01 otherwise; every 19-byte log so far
 * has it set. The SDK itself does not read the 8-electrode BMR, lean mass or
 * score, so those three are the least certain. The BMR is nonetheless
 * 370 + 21.6 x the fat-free mass the scale's own body fat gives (Katch-McArdle)
 * to within 1.3 kcal on every logged block, and with the body age it is close
 * to what the vendor app showed for another weigh-in the same day; both are
 * exported with the scale's own composition (D078).
 */
export const RESULT16_FRAME_LEN = 16;
export const RESULT16_OPCODE_COMPOSITION = 0x15;
export const RESULT16_OPCODE_DONE = 0x16;

/**
 * The end-of-measurement frame, `1f 05 <protocol type> <code> <sum>`, per the
 * vendor's published SDK. For an 8-electrode scale the SDK sends it with code
 * 0x10 as soon as the 0x16 of a complete result block (three parts, 0x15,
 * 0x16) arrives, for every user slot and for an all-zero block too, and with
 * code 0xff for a block it could not complete; it sends nothing for stored
 * records. This adapter sends the 0x10 form only with `ble.qn_result_ack`
 * (#331).
 */
export const RESULT_ACK_OPCODE = 0x1f;
export const RESULT_ACK_MEASURED = 0x10;

/**
 * The ten 8-electrode impedance channels, in the order the vendor's published
 * SDK (qnsdkX 2.37.2) reads them: left and right hand, left and right foot,
 * trunk, each at 20 and 100 kHz.
 *
 * The 19-byte dialect's result block (#331) is three 20-byte 0x10 frames, status
 * 0x02, part bytes 0x31, 0x32 and 0x33. Each channel is a BE u16 in 0.1 ohm,
 * unscrambled byte by byte first on a scale that flags its resistance as
 * scrambled (SCRAMBLE_FLAG_BIT); nothing else in these frames is scrambled.
 *
 *   part 1  [2] slot, [5..6] weight, [7..18] original LH20, LH100, RH20,
 *           RH100, LF20, LF100
 *   part 2  [2..3], [5..6], [7..8], [9..10] original RF20, RF100, T20, T100;
 *           [11..18] adjusted LH20, LH100, RH20, RH100
 *   part 3  [2..3], [5..6] .. [13..14] adjusted LF20, LF100, RF20, RF100,
 *           T20, T100; [15..16] the scale's body fat, BE u16 0.1 %;
 *           [17] heart rate (scales that measure one); [18] handle grip
 *
 * "Adjusted" is the scale's own correction of the measured channels. Three
 * real blocks (#331) agree with the layout: every frame closes under the sum
 * checksum, the measured trunk reads higher at 100 kHz than at 20 kHz and the
 * adjusted one lower, and the scale's muscle (0x15) equals its fat-free mass
 * minus its bone (0x16) to within 0.1 kg. None of the channels is a whole-body
 * impedance, so none of them goes into this app's BIA formula.
 */
export const EIGHT_CHANNEL_ORDER = [
  'LH20',
  'LH100',
  'RH20',
  'RH100',
  'LF20',
  'LF100',
  'RF20',
  'RF100',
  'T20',
  'T100',
] as const;

/**
 * 8-electrode stored weigh-ins (#331), per the vendor's published SDK (qnsdkX
 * 2.37.2). The scale answers our 0x22 with every weigh-in it kept while
 * nothing was connected, for the user slots in the 0x22 mask, each as five
 * frames: three 20-byte 0x23, one 19-byte 0x24 and one 0x25 of at least 16
 * bytes (`[1]` of 0x25 is 0x0f, not its length):
 *
 *   0x23 part 1  [1] slot (STORED_UNASSIGNED_SLOT: nobody), [2] records in the
 *                batch, [3] this record's number, [4] 0x31, [5..8] time, LE u32
 *                seconds since 2000-01-01 UTC, [9..10] weight BE /100 kg,
 *                [11..18] original LH20, LH100, RH20, RH100
 *   0x23 part 2  [1..2], [5..6] .. [13..14] original LF20 .. T100;
 *                [15..18] adjusted LH20, LH100; [3] record number, [4] 0x32
 *   0x23 part 3  [1..2], [5..6] .. [17..18] adjusted RH20 .. T100; [4] 0x33
 *   0x24         0x15's payload at [3..14], body fat [15..16], heart rate [17]
 *   0x25         0x16's payload at [3..14]
 *
 * A 0x23 with 0 parts at `[4]` (high nibble) means no stored weigh-ins. The SDK
 * drops a record stamped in the future or more than a year ago, and sends
 * nothing back for one. Which profile the scale computed a stored record's
 * body composition with is not in the record.
 */
export const STORED_OPCODE_COMPOSITION = 0x24;
export const STORED_OPCODE_DONE = 0x25;
export const STORED_UNASSIGNED_SLOT = 0xf0;

/**
 * How far the scale's own BMI (0x15) may be from the weight over the square of
 * the height in our profile frame for its composition to count as computed for
 * that profile (#331). The scale rounds BMI to 0.1; two real weigh-ins sit
 * within 0.05 of the height that was sent, and one centimetre of height moves
 * BMI by at least 0.15 for any adult (BMI 15 or more, 2 m or less). The small
 * addition only absorbs floating point.
 */
export const BMI_MATCH_TOLERANCE = 0.1 + 1e-9;

/**
 * Bounds on a stored weigh-in's time. The vendor's published SDK drops a
 * record stamped after "now" or more than a year before it; the minute of slack
 * on the future side is for a scale clock running slightly ahead of ours.
 */
export const STORED_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;
export const STORED_FUTURE_TOLERANCE_MS = 60_000;

/**
 * When a stored weigh-in is the one already reported live (#331).
 *
 * The scale may hand a weigh-in over as a stored record in the session after
 * the one that streamed it, and a proxy reconnects within seconds. A
 * record within 0.05 kg of one of the last few live results, stamped from two
 * minutes before that result's 0x16 to half a minute after it (the scale's
 * clock may run ahead of ours), is that weigh-in again. A live result block
 * that arrives with no measurement in its session and repeats a live result of
 * the last ten minutes is dropped the same way.
 */
export const LIVE_MATCH_WEIGHT_KG = 0.05;
export const LIVE_MATCH_BEFORE_MS = 120_000;
export const LIVE_MATCH_AFTER_MS = 30_000;
export const LIVE_REPLAY_WINDOW_MS = 10 * 60_000;
export const RECENT_LIVE_RESULTS = 4;

/**
 * How long after the scale accepted the profile (and after our 0x22) its first
 * answer to the 0x22 must come for a 19-byte weigh-in to count as measured in
 * this session (#331).
 *
 * The scale answers the 0x22 once it has finished measuring: 0.9 s after
 * accepting the profile with a result it had before the link came up, and 5.7
 * to 18.1 s after it in five sessions where it measured with the link up. Its
 * BIA runs about 13 s from the stable frame and it sends no 0x10 during it, so
 * for a weight that settled before the scale accepted the profile this answer
 * is the only sign that it finished measuring after.
 */
export const MEASURED_ANSWER_MIN_MS = 3_000;

/**
 * How long after the scale accepted the profile a 20-byte 0xB1 (its first part
 * when split) must come to count as measured in this session when no live frame
 * came between them (#501).
 *
 * A CS10G woken by the person stepping on sends no live frame on the link: in
 * five such sessions (two logs) its 0xB1 came 12.3 to 14.3 s after the
 * acceptance, about the length of its BIA, and every one of them was a weigh-in
 * of that session. A result the scale had before the acceptance would come
 * sooner, as the 19-byte answer does at 0.9 s, but no log has shown one on this
 * dialect, so 8 s is a margin chosen below the shortest of those sessions, not
 * a measured bound: a replay that came later would pass.
 */
export const EXT20_RESULT_MIN_MS = 8_000;

/**
 * How long the link is held after the 19-byte dialect's stable weight for its
 * 0x16 (#331, D037).
 *
 * The one sample has 0x16 13.96 s after the stable frame; 20 s leaves about
 * 6 s. Ending the session on the stable weight instead cuts the link in the
 * middle of the BIA while the person is still standing on the scale, and a
 * proxy watcher can then reconnect to the still-advertising scale and send
 * START into the running measurement. The adapter reports the composition as
 * pending until 0x16, so a slower BIA gets the HOLD_EXTENSION_* steps on top,
 * and a weigh-in that never sends 0x16 (in socks, say) resolves weight-only
 * after at most 40 s.
 */
export const NINETEEN_BYTE_RESULT_HOLD_MS = 20_000;

/**
 * How long an 18-byte live weigh-in that comes before the scale's answer to
 * our 0x22 is held for that answer, with `ble.qn_user_key` (#463, D065).
 *
 * The 0x22 goes out when the scale accepts the profile, as the vendor's
 * published SDK sends it, but in two logs the first live frame after the
 * acceptance was already the final one, 49 ms later, and the answer takes
 * longer: the same unit answered our 0x22 in 0.30 to 0.35 s (13 times), the
 * vendor app's in 0.39 s, and ours in 0.99 and 1.18 s while weighing. The 12
 * answers we could see in full each came as a 0x23, 0x24 and 0x25 within
 * 0.35 s. Three seconds is two and a half times the slowest and leaves room
 * for a proxy round trip. Once the answer has begun, a batch with records
 * still to come extends it by the HOLD_EXTENSION_* steps
 * (isCompositionPending), so the weigh-in waits at most 23 s.
 */
export const STORED_ANSWER_HOLD_MS = 3_000;
