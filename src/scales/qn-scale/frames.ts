/**
 * Pure frame builders and decoders for the QN family.
 *
 * Every one of these is byte-pinned by tests against a real capture, so they
 * are the safest thing in the adapter to change and the most dangerous thing to
 * "consolidate". See the note on buildA2Frame in particular.
 */

import type { Gender } from '../../interfaces/scale-adapter.js';
import {
  EXTENDED_RESULT_RECORD_LEN,
  JOINED_BMR_TOLERANCE_BASE_KCAL,
  JOINED_BMR_TOLERANCE_PER_KG_KCAL,
  RESULT_ACK_MEASURED,
  RESULT_ACK_OPCODE,
  RESULT_OPCODE_B1,
  USER_DELETE_SUBCOMMAND,
  VENDOR_APP_USER_KEY,
  VISIT_ALGORITHM,
  VISIT_ATHLETE_STEP,
} from './constants.js';

/**
 * Build the extended-dialect measurement trigger for a weight anchor in kg,
 * for user slot `slot` (see buildA2Frame).
 *
 * Clamped to the u16 the field can hold, so a nonsense config value degrades to
 * a wrong anchor rather than a malformed frame.
 */
export function buildMeasurementTrigger(weightKg: number, slot = 1): number[] {
  return buildA2Frame(Math.round(weightKg * 100), slot);
}

/**
 * Build an A2 frame around a raw u16 payload, `a2 06 <slot> <raw u16 BE>`.
 *
 * Separate from `buildMeasurementTrigger` because the live acknowledgement
 * echoes the scale's OWN raw weight bytes back verbatim, which is independent
 * of `weightScaleFactor`; only the pre-stream anchor has to convert from kg.
 *
 * [2] is the user slot whose identify weight the frame sets, per the vendor's
 * published SDK; the Arboleaf CS10G app sends `a2 06 02 ..` for the user it
 * registered in slot 2 (#501). Slot 1 is the frame every earlier capture shows.
 */
// DO NOT merge this with buildOpenScaleA2. That frame is `a2 06 01 32 <age>`,
// the identical shape, and buildA2Frame((0x32 << 8) | age) would emit the same
// bytes for every age the clamp accepts. They are deliberately different frames
// whose payloads the scale reads differently, and the comment on
// TRIGGER_WEIGHT_FALLBACK_KG in constants.ts says why.
export function buildA2Frame(raw: number, slot = 1): number[] {
  const v = Math.min(0xffff, Math.max(0, Math.round(raw)));
  return withChecksum([0xa2, 0x06, slot & 0xff, (v >> 8) & 0xff, v & 0xff]);
}

/** openScale's ready-time A2, `a2 06 01 32 <age>`: see buildA2Frame for why it stays apart. */
export function buildOpenScaleA2(age: number): number[] {
  return withChecksum([0xa2, 0x06, 0x01, 0x32, Math.min(0xff, Math.max(1, age))]);
}

/** The A00D user-delete frame for the slots `mask` selects (USER_DELETE_SUBCOMMAND, #461). */
export function buildUserDelete(mask: number): number[] {
  return withChecksum([0xa0, 0x0d, USER_DELETE_SUBCOMMAND, mask, 0, 0, 0, 0, 0, 0, 0, 0]);
}

/**
 * The 0x22 start measurement / stored-data query with the session's protocol
 * type, `22 06 <protocol type> <mask u16 BE> <cs>`. Per the vendor's published
 * SDK the mask selects the users whose stored weigh-ins the scale hands over,
 * `1 | (1 << slot)`: `00 03` for slot 1, the frame of every earlier capture,
 * and `00 05` for slot 2, as the Arboleaf CS10G app sends it (#501).
 */
export function buildStoredDataQuery(protocolType: number, slot = 1): number[] {
  const mask = (1 | (1 << slot)) & 0xffff;
  return withChecksum([0x22, 0x06, protocolType, (mask >> 8) & 0xff, mask & 0xff]);
}

/**
 * The end-of-measurement frame for a complete 19-byte result
 * (`ble.qn_result_ack`, #331), built as the vendor's published SDK builds it:
 * `1f 05 <protocol type> 10 <sum>`, with the protocol type every other frame
 * of the session carries.
 */
export function buildResultAck(protocolType: number): number[] {
  return withChecksum([RESULT_ACK_OPCODE, 0x05, protocolType & 0xff, RESULT_ACK_MEASURED]);
}

/**
 * The extra byte the vendor app's 0x20 time sync carries and ours does not.
 *
 * From the Arboleaf CS10E HCI capture in #331, next to the reporter's own log
 * of this app in the same session:
 *
 *   vendor app       20 09 ff f3 b3 22 32 08 2a     9 bytes
 *   ble-scale-sync   20 08 ff a1 aa 22 32 c6        8 bytes
 *
 * Both close under the family's sum-of-preceding-bytes checksum (0x2a and 0xc6),
 * `[1]` is the total frame length in both, and `[3..6]` little-endian is seconds
 * since 2000-01-01 in both, 2386 s apart on the capture day. So the timestamp
 * field, its position and the checksum rule are identical and the entire
 * difference is this one byte before the checksum.
 *
 * Per the vendor's published SDK it is the phone's UTC offset in 15-minute
 * units, with bit 7 set west of UTC, including daylight saving: 0x08 is UTC+2,
 * and all three captures were taken in CEST. The adapter sends the host's own
 * offset there (`timeZoneByte`); this captured value is only the default that
 * keeps the frame tests byte for byte. `ble.qn_time_sync_long` stays off by
 * default: every QN scale in the registry reads today on the 8-byte form.
 *
 * The app's 0x13 config frame is likewise one byte longer than ours. That one
 * lives in `buildConfig` below, behind its own switch for the same reason: two
 * frames moving at once makes a reporter's result unreadable.
 */
const TIME_SYNC_TRAILER = 0x08;

/**
 * The 9-byte 0x20's time-zone byte for a UTC offset in minutes (east
 * positive): whole 15-minute units, bit 7 for a western offset, as the vendor's
 * published SDK computes it. UTC+2 -> 0x08, UTC+1 -> 0x04, UTC-5 -> 0x94.
 */
export function timeZoneByte(offsetMinutes: number): number {
  if (!Number.isFinite(offsetMinutes)) return 0;
  const units = Math.min(0x7f, Math.trunc(Math.abs(offsetMinutes) / 15));
  return offsetMinutes < 0 && units > 0 ? units | 0x80 : units;
}

/**
 * 0x13 config frame trailer, the two bytes the vendor app has where this app
 * has one.
 *
 * Two independent captures of the 10-byte form, against our 9-byte one:
 *
 *   app (#235 GE CS 10 G)   13 0a ff 01 10 00 00 02 00 2f
 *   hedoric capture (#235)  13 0a ff 01 10 00 00 00 fa 27
 *   ble-scale-sync          13 09 ff 01 10 00 00 00    2c
 *
 * All three close under the family's sum-of-preceding-bytes checksum (0x2f,
 * 0x27, 0x2c), which is what makes the transcription trustworthy rather than a
 * miscount. `[1]` is the total frame length in all three, and bytes `[0..6]`
 * are identical, so the entire difference is the pair at `[7..8]`.
 *
 * WHAT THOSE TWO BYTES MEAN IS NOT DECODED, and the captures disagree on their
 * value (`02 00` vs `00 fa`), which rules out a constant. The app's own pair is
 * replayed here because it is the only one paired with a session that went on
 * to stream weight. Opt-in and off by default for the same reason as
 * `qn_a4_prelude`: every QN scale in the registry reads today on the 9-byte
 * form, and a wrong value here fails silently.
 */
const CONFIG_TRAILER = [0x02, 0x00] as const;

/** The single byte at `[7]` the 9-byte form has where the 10-byte form has two. */
const CONFIG_TAIL_SHORT = [0x00] as const;

/**
 * Build the 0x13 config frame.
 *
 * `unitFlag` is 0x01 kg / 0x02 lb per openScale's QNHandler, and 0x08 stone as
 * implemented in the reverse-engineered ESF-24 driver (etekcity_esf551_ble).
 * openScale sends 0x02 for stone too, but on a QN-S500 set to kg by hand, 0x08
 * switched the display to st/lb (#429), so the scale honours it as stone.
 * Honouring the display unit is what keeps a read from flipping the scale's
 * display (#269).
 *
 * Exported so a test can pin both forms against the captured frames byte for
 * byte, the way `buildTimeSync` is.
 */
export function buildConfig(protocolType: number, unitFlag: number, long = false): number[] {
  return withChecksum([
    0x13,
    long ? 0x0a : 0x09,
    protocolType,
    unitFlag,
    0x10,
    0x00,
    0x00,
    ...(long ? CONFIG_TRAILER : CONFIG_TAIL_SHORT),
  ]);
}

/**
 * Build the 0x20 time-sync frame.
 *
 * Exported so a test can pin it against the captured frame byte for byte
 * without having to control the handshake's wall clock.
 */
export function buildTimeSync(
  protocolType: number,
  seconds: number,
  long = false,
  tzByte = TIME_SYNC_TRAILER,
): number[] {
  const s = seconds >>> 0;
  const body = [
    0x20,
    long ? 0x09 : 0x08,
    protocolType,
    s & 0xff,
    (s >> 8) & 0xff,
    (s >> 16) & 0xff,
    (s >>> 24) & 0xff,
  ];
  if (long) body.push(tzByte & 0xff);
  return withChecksum(body);
}

/** `body` with the family's trailing checksum appended: its sum, mod 256. */
export function withChecksum(body: number[]): number[] {
  return [...body, body.reduce((a, b) => a + b, 0) & 0xff];
}

/**
 * The family's trailing checksum: the sum of every byte but the last, mod 256.
 * Pure helper; the captured 0xB4/0xB1 frames and the 19-byte dialect's
 * weigh-in frames all close under it.
 */
export function hasValidSumChecksum(data: Buffer | readonly number[]): boolean {
  if (data.length < 2) return false;
  let sum = 0;
  for (let i = 0; i < data.length - 1; i++) sum = (sum + data[i]) & 0xff;
  return sum === data[data.length - 1];
}

/** One 0x23 stored record, as decodeStoredRecord reads it. */
export interface StoredRecord {
  /** kg */
  weight: number;
  /** Scale-epoch seconds (2000-01-01) the record was written at. */
  recordSeconds: number;
  /** Raw resistance at 50 kHz, as the frame carries it. */
  r50: number;
  /** Raw resistance at 500 kHz, as the frame carries it. */
  r500: number;
}

/**
 * Decode a 0x23 stored record in the layout of the long-frame scales (#461):
 *
 *   [3]       record count, [4] record index, [5] user slot (0xf0 = none)
 *   [6..9]    time written, LE u32, seconds since 2000-01-01
 *   [10..11]  weight, BE u16, /100 kg
 *   [12..13]  R50, BE u16
 *   [14..15]  R500, BE u16
 *   [16..17]  the scale's own body fat x0.1, [18] heart rate when the frame
 *             is longer than 19 bytes (not read)
 *
 * The Physiq (VA category 129) follows a record with 0x24 and 0x25, the rest of
 * the scale's composition for it (#463); those are not read either.
 *
 * This is the layout the vendor's published Android SDK (qnsdkX 2.37.2) reads
 * for these scales, and three real records agree: #213 (504/502), #75
 * (507/505) and #461 (4303/4301). openScale reads both resistances
 * little-endian one byte later, which lands on the right R50 only because
 * R50 and R500 share their high byte; its R500 is the low byte of R500 and a
 * zero (246, 249 and 205 on those records). Classic scales lay the record
 * out one byte earlier (time [5..8], weight [9..10]: the vendor's published
 * SDK and #283) and are not read at all (D068). Null below 16 bytes.
 */
export function decodeStoredRecord(data: Buffer): StoredRecord | null {
  if (data.length < 16) return null;
  return {
    weight: data.readUInt16BE(10) / 100,
    recordSeconds: data.readUInt32LE(6),
    r50: data.readUInt16BE(12),
    r500: data.readUInt16BE(14),
  };
}

/**
 * The 8-electrode result of one 19-byte weigh-in, as decodeEightResult reads it
 * (layout at EIGHT_CHANNEL_ORDER in constants.ts).
 */
export interface EightResult {
  /** The scale's user slot the weigh-in was taken for. */
  slot: number;
  /** kg */
  weight: number;
  /** Ten channels as measured, ohm, in EIGHT_CHANNEL_ORDER. */
  original: number[];
  /** The same ten channels as the scale corrected them, ohm. */
  adjusted: number[];
  /** The scale's own body fat, %. */
  fatPercent: number;
  /** Heart rate, on a scale that measures one; 0 otherwise. */
  heartRate: number;
}

/** The scale's own results from a 0x15/0x16 pair (or 0x24/0x25 for a stored record). */
export interface VaComposition {
  bmi: number;
  /** % */
  water: number;
  /** x0.1 of the transmitted value: % of body weight when the scale reports percentages. */
  muscle: number;
  visceral: number;
  /** Years; exported as the metabolic age with the scale's own composition (D078). */
  bodyAge: number;
  /** kcal; exported as the BMR with the scale's own composition (D078). */
  bmr: number;
  /** % */
  protein: number;
  heartIndex: number;
  /** x0.1 of the transmitted value: % of body weight when the scale reports percentages. */
  bone: number;
  /** % */
  lbm: number;
  /** % */
  subcutaneousFat: number;
  /** % */
  skeletalMuscle: number;
  score: number;
  bodyShape: number;
}

/** One 8-electrode stored record (0x23 x3, 0x24, 0x25), as decodeEightStoredRecord reads it. */
export interface EightStoredRecord {
  /** The scale's user slot; STORED_UNASSIGNED_SLOT when it attributed the record to nobody. */
  slot: number;
  /** Records in this batch, and this record's number in it. */
  count: number;
  index: number;
  /** Scale-epoch seconds (2000-01-01 UTC) the weigh-in was taken at. */
  recordSeconds: number;
  /** kg */
  weight: number;
  original: number[];
  adjusted: number[];
  fatPercent: number;
  heartRate: number;
  composition: VaComposition;
}

/** One 8-electrode channel: u16 big-endian, unscrambled first when flagged, in 0.1 ohm. */
function eightChannel(frame: Buffer, at: number, scrambled: boolean): number {
  const raw = frame.readUInt16BE(at);
  return (scrambled ? decryptQnResistance(raw) : raw) / 10;
}

/** A frame of `len` bytes that starts with `opcode` and closes under the sum checksum. */
function isFrame(frame: Buffer, opcode: number, len: number): boolean {
  return frame.length === len && frame[0] === opcode && hasValidSumChecksum(frame);
}

/**
 * The three-part 8-electrode result block of the 19-byte dialect (#331); see
 * EIGHT_CHANNEL_ORDER in constants.ts for the layout. Null unless all three are
 * well-formed 20-byte 0x10 frames with the part bytes 0x31, 0x32 and 0x33.
 *
 * Only the channels are scrambled on a scale whose advertisement says so; the
 * body fat and heart rate are read as sent, as the vendor's published SDK does.
 */
export function decodeEightResult(
  p1: Buffer,
  p2: Buffer,
  p3: Buffer,
  scrambled: boolean,
): EightResult | null {
  const parts = [p1, p2, p3];
  if (!parts.every((p, i) => isFrame(p, 0x10, 20) && p[1] === 0x14 && p[4] === 0x31 + i)) {
    return null;
  }
  const ch = (frame: Buffer, at: number): number => eightChannel(frame, at, scrambled);
  return {
    slot: p1[2],
    weight: p1.readUInt16BE(5) / 100,
    original: [
      ...[7, 9, 11, 13, 15, 17].map((at) => ch(p1, at)),
      ...[2, 5, 7, 9].map((at) => ch(p2, at)),
    ],
    adjusted: [
      ...[11, 13, 15, 17].map((at) => ch(p2, at)),
      ...[2, 5, 7, 9, 11, 13].map((at) => ch(p3, at)),
    ],
    fatPercent: p3.readUInt16BE(15) / 10,
    heartRate: p3[17],
  };
}

/** The shared payload of 0x15/0x24 (`c`) and 0x16/0x25 (`d`), from [3]. */
function readVaComposition(c: Buffer, d: Buffer): VaComposition {
  return {
    bmi: c.readUInt16BE(3) / 10,
    water: c.readUInt16BE(5) / 10,
    muscle: c.readUInt16BE(7) / 10,
    visceral: c[9],
    bodyAge: c[10],
    bmr: c.readUInt16BE(11),
    protein: c.readUInt16BE(13) / 10,
    heartIndex: d[3] / 10,
    bone: d.readUInt16BE(4) / 10,
    lbm: d.readUInt16BE(6) / 10,
    subcutaneousFat: d.readUInt16BE(8) / 10,
    skeletalMuscle: d.readUInt16BE(10) / 10,
    score: d.readUInt16BE(12) / 10,
    bodyShape: d[14],
  };
}

/**
 * The scale's own results that close a 19-byte weigh-in: 0x15 and 0x16, 16
 * bytes each (#331, layout at RESULT16_FRAME_LEN in constants.ts). Null
 * unless both are well formed.
 */
export function decodeVaComposition(c15: Buffer, d16: Buffer): VaComposition | null {
  if (!isFrame(c15, 0x15, 16) || c15[1] !== 0x10) return null;
  if (!isFrame(d16, 0x16, 16) || d16[1] !== 0x10) return null;
  return readVaComposition(c15, d16);
}

/**
 * One 8-electrode stored record: three 20-byte 0x23 parts, a 19-byte 0x24 and
 * a 0x25 of at least 16 bytes, in that order (#331, layout at
 * STORED_OPCODE_COMPOSITION in constants.ts). Null unless every frame is well formed,
 * the parts are 0x31, 0x32 and 0x33 and all three carry the same record number.
 */
export function decodeEightStoredRecord(
  s1: Buffer,
  s2: Buffer,
  s3: Buffer,
  s24: Buffer,
  s25: Buffer,
  scrambled: boolean,
): EightStoredRecord | null {
  const parts = [s1, s2, s3];
  if (!parts.every((p, i) => isFrame(p, 0x23, 20) && p[4] === 0x31 + i && p[3] === s1[3])) {
    return null;
  }
  if (!isFrame(s24, 0x24, 19)) return null;
  if (s25.length < 16 || s25[0] !== 0x25 || !hasValidSumChecksum(s25)) return null;
  const ch = (frame: Buffer, at: number): number => eightChannel(frame, at, scrambled);
  return {
    slot: s1[1],
    count: s1[2],
    index: s1[3],
    recordSeconds: s1.readUInt32LE(5),
    weight: s1.readUInt16BE(9) / 100,
    original: [
      ...[11, 13, 15, 17].map((at) => ch(s1, at)),
      ...[1, 5, 7, 9, 11, 13].map((at) => ch(s2, at)),
    ],
    adjusted: [
      ...[15, 17].map((at) => ch(s2, at)),
      ...[1, 5, 7, 9, 11, 13, 15, 17].map((at) => ch(s3, at)),
    ],
    fatPercent: s24.readUInt16BE(15) / 10,
    heartRate: s24[17],
    composition: readVaComposition(s24, s25),
  };
}

/** One extended-dialect 0xB1 result in one part, as decodeExtendedResult reads it. */
export interface ExtendedResult {
  /** Slot, weight, the ten channels measured and corrected, body fat and heart rate. */
  result: EightResult;
  /** The scale's own results, in the 19-byte dialect's shape. */
  composition: VaComposition;
  /** [50], the handle or hall byte; not read further. */
  handle: number;
  /** [115..116] /100, read as this weigh-in's BMI at 0.01 (hypothesis). */
  bmiFine: number;
  /** [117], the type of BIA measurement; not read further. */
  biaType: number;
}

/** LE u16 at `at`, divided by 10. */
const tenthLE = (frame: Buffer, at: number): number => frame.readUInt16LE(at) / 10;

/**
 * The extended dialect's 0xB1 result when it comes in one part (#331): 119
 * bytes, `b1 77 01 01 ..`, [1] its length, [2] one part, [3] the first. The
 * layout is the one the vendor's published SDK reads from the record it puts
 * together from the parts ([4 .. len-2] of each, so one part's frame offset is
 * the payload offset + 4); every value is a LE u16 unless noted:
 *
 *   [4]       user slot (u8)          [5..6]    weight /100 kg
 *   [7..26]   the ten channels as measured, /10 ohm, EIGHT_CHANNEL_ORDER
 *   [27..46]  the same ten as the scale corrected them
 *   [47..48]  body fat /10 %          [49] heart rate (u8), [50] handle (u8)
 *   [51..52]  BMI /10                 [53..54] water /10 %
 *   [55..56]  muscle /10              [57] visceral fat (u8), [58] body age (u8)
 *   [59..60]  BMR kcal                [61..62] protein /10 %
 *   [63]      heart index /10 (u8)    [64..65] bone /10
 *   [66..67]  lean body mass /10 %    [68..69] subcutaneous fat /10 %
 *   [70..71]  skeletal muscle /10 %   [72..73] score /10, [74] body shape (u8)
 *   [75..114] filter states, not read [115..116] BMI /100 (hypothesis)
 *   [117]     BIA measurement type    [118] sum checksum
 *
 * Muscle and bone are % of the body weight when the ready frame says so, as
 * on the 19-byte dialect. The SDK reads the channels as sent, without the
 * unscrambling of SCRAMBLE_FLAG_BIT. Null for anything else, a frame of
 * several parts included: joinExtendedResultParts puts those together first.
 */
export function decodeExtendedResult(frame: Buffer): ExtendedResult | null {
  if (frame.length !== 119 || frame[0] !== RESULT_OPCODE_B1 || frame[1] !== frame.length) {
    return null;
  }
  if (frame[2] !== 0x01 || frame[3] !== 0x01 || !hasValidSumChecksum(frame)) return null;
  const channels = (from: number): number[] =>
    Array.from({ length: 10 }, (_, i) => tenthLE(frame, from + 2 * i));
  return {
    result: {
      slot: frame[4],
      weight: frame.readUInt16LE(5) / 100,
      original: channels(7),
      adjusted: channels(27),
      fatPercent: tenthLE(frame, 47),
      heartRate: frame[49],
    },
    composition: {
      bmi: tenthLE(frame, 51),
      water: tenthLE(frame, 53),
      muscle: tenthLE(frame, 55),
      visceral: frame[57],
      bodyAge: frame[58],
      bmr: frame.readUInt16LE(59),
      protein: tenthLE(frame, 61),
      heartIndex: frame[63] / 10,
      bone: tenthLE(frame, 64),
      lbm: tenthLE(frame, 66),
      subcutaneousFat: tenthLE(frame, 68),
      skeletalMuscle: tenthLE(frame, 70),
      score: tenthLE(frame, 72),
      bodyShape: frame[74],
    },
    handle: frame[50],
    bmiFine: frame.readUInt16LE(115) / 100,
    biaType: frame[117],
  };
}

/**
 * Put the parts of a split extended-dialect 0xB1 back into the one-part frame
 * decodeExtendedResult reads (#501, D103). Each part is `b1 <len> <count>
 * <index> <payload> <cs>` with its own length at [1], the same part count at
 * [2], its index 1..count at [3] in order and the sum checksum; the payloads
 * ([4 .. len-2]) add up to EXTENDED_RESULT_RECORD_LEN bytes, which the vendor's
 * SDK reads as the record. The frame is rebuilt as `b1 77 01 01 <record> <cs>`,
 * the one the same scale sends to its vendor app (#331, #501); its checksum
 * is new and proves nothing, the per-part checks are the integrity.
 *
 * Null for anything else, never a throw: the caller sits in parseNotification.
 */
export function joinExtendedResultParts(parts: readonly Buffer[]): Buffer | null {
  if (parts.length === 0) return null;
  const count = parts[0].length > 2 ? parts[0][2] : 0;
  if (count !== parts.length) return null;
  const record: number[] = [];
  for (const [i, part] of parts.entries()) {
    if (part.length < 6 || part[0] !== RESULT_OPCODE_B1 || part[1] !== part.length) return null;
    if (part[2] !== count || part[3] !== i + 1 || !hasValidSumChecksum(part)) return null;
    for (let at = 4; at < part.length - 1; at++) record.push(part[at]);
    if (record.length > EXTENDED_RESULT_RECORD_LEN) return null;
  }
  if (record.length !== EXTENDED_RESULT_RECORD_LEN) return null;
  return Buffer.from(
    withChecksum([RESULT_OPCODE_B1, EXTENDED_RESULT_RECORD_LEN + 5, 0x01, 0x01, ...record]),
  );
}

/**
 * Relations the scale's own results satisfy in the extended 0xB1 looked at
 * (hypothesis): the checks that tell a record put together from the parts of
 * one weigh-in from a mix of two. All differences, 0 when it holds. They go to
 * the log; only the BMR relation also gates a joined record, in ext20.ts
 * pinJoinedRecord (joinedBmrToleranceKcal, #501).
 */
export interface ExtendedResultChecks {
  /** lean body mass % + body fat %, 100 when it holds. */
  leanPlusFat: number;
  /** muscle % - (lean body mass % - bone %), 0 when it holds. */
  muscleVsLeanLessBone: number;
  /** BMI (/10) - bmiFine (/100). */
  bmiVsBmiFine: number;
  /**
   * BMR - (370 + 21.6 x lean kg), the Katch-McArdle formula, with the lean kg
   * from the scale's own body fat (weight x (100 - fat %) / 100), not from the
   * lbm field: the scale rounds lbm and fat to 0.1 % each, and its BMR follows
   * the body fat (#501).
   */
  bmrVsKatchMcArdle: number;
  /** The height in cm bmiFine and the weight imply; null without a BMI. */
  impliedHeightCm: number | null;
}

const to2 = (v: number): number => Math.round(v * 100) / 100;

export function extendedResultChecks(decoded: ExtendedResult): ExtendedResultChecks {
  const { result, composition } = decoded;
  const leanKg = (result.weight * (100 - result.fatPercent)) / 100;
  return {
    leanPlusFat: to2(composition.lbm + result.fatPercent),
    muscleVsLeanLessBone: to2(composition.muscle - (composition.lbm - composition.bone)),
    bmiVsBmiFine: to2(composition.bmi - decoded.bmiFine),
    bmrVsKatchMcArdle: to2(composition.bmr - (370 + 21.6 * leanKg)),
    impliedHeightCm:
      decoded.bmiFine > 0 && result.weight > 0
        ? to2(Math.sqrt(result.weight / decoded.bmiFine) * 100)
        : null,
  };
}

/**
 * How far the BMR of a joined record may be from Katch-McArdle on its own lean
 * mass (ExtendedResultChecks.bmrVsKatchMcArdle, lean mass from the scale's own
 * body fat) and still count as one weigh-in: a base plus an allowance per kg,
 * because the rounding of the inputs grows with the weight
 * (JOINED_BMR_TOLERANCE_BASE_KCAL).
 */
export function joinedBmrToleranceKcal(weightKg: number): number {
  return JOINED_BMR_TOLERANCE_BASE_KCAL + JOINED_BMR_TOLERANCE_PER_KG_KCAL * weightKg;
}

/** Exchange bits `i` and `j` of a byte. */
function swapBits(b: number, i: number, j: number): number {
  return ((b >> i) & 1) === ((b >> j) & 1) ? b : b ^ ((1 << i) | (1 << j));
}

/** One byte of a scrambled resistance: bits 3 and 5, then 0 and 4, exchanged. */
function unscrambleByte(b: number): number {
  return swapBits(swapBits(b & 0xff, 3, 5), 0, 4);
}

/**
 * Unscramble a u16 resistance from a scale whose advertisement flags its
 * resistance as scrambled (see SCRAMBLE_FLAG_BIT in constants.ts, #461). Each
 * byte is unscrambled on its own, so this is the same as unscrambling the two
 * frame bytes and reading them big-endian. Its own inverse.
 *
 *   0x10cf (4303) -> 0x01f6 (502)
 */
export function decryptQnResistance(raw: number): number {
  return (unscrambleByte(raw >> 8) << 8) | unscrambleByte(raw);
}

/** Age openScale's constant A00D #2 profile frame carries. */
export const OPENSCALE_PROFILE_AGE = 33;
/** Height in mm openScale's constant A00D #2 profile frame carries. */
export const OPENSCALE_PROFILE_HEIGHT_MM = 1720;

/** What the profile frame carries besides age, height and sex (#463). */
export interface UserProfileFrameOptions {
  /** User slot at [3]; 1 when unset (#501). */
  slot?: number;
  /** User key at [4..5]; VENDOR_APP_USER_KEY (1000) when unset. */
  key?: number;
  /** Add VISIT_ATHLETE_STEP to the algorithm byte at [10]. */
  athlete?: boolean;
  /**
   * The algorithm byte at [10] as given (`ble.qn_algorithm`, #331), in place
   * of VISIT_ALGORITHM and the athlete step.
   */
  algorithm?: number;
}

/**
 * Build the A00D #2 user profile frame ("visit") from an age, a height in cm
 * and a sex. The height goes out in whole centimetres, as millimetres (cm x
 * 10), as the vendor app sends it (#501, D119), so a profile with a
 * fraction of a centimetre does not reach the scale as a height the app never
 * sends.
 *
 *   a0 0d 02 <slot> <key u16 BE> <sex> <age> <height mm, u16 BE> <algorithm> 02 <cs>
 *
 * Two vendor-app captures send this shape with the app user's configured age
 * at [7] and height in millimetres at [8..9], from different apps and scales:
 *
 *   GE app (20-byte scale)       a0 0d 02 01 03 e8 00 1a 07 8a 04 02 4c
 *   Arboleaf app (19-byte scale) a0 0d 02 01 03 e8 00 33 07 1c 04 02 f7
 *
 * Both app users are men, and [6] is `00` in both. Per the vendor's published
 * SDK, [6] is the sex (0 male, 1 female), [3] the user slot, [4..5] the user
 * key the app registered that slot with (see VENDOR_APP_USER_KEY), [10] the
 * body-fat algorithm (see VISIT_ALGORITHM) and [11] a regional grade, sent as
 * captured. Before #331 [6] was always `00`, so the scale stored and computed
 * every woman's profile as a man's. openScale sends the same shape with
 * constants (key 8, age 33, 1720 mm), and the one captured 19-byte scale
 * answers that with `a1 06 02 01 00` where the app gets `a1 06 02 01 01`
 * (#331). Without options this builds the frame both captures show.
 */
export function buildUserProfileFrame(
  age: number,
  heightCm: number,
  gender: Gender = 'male',
  opts: UserProfileFrameOptions = {},
): number[] {
  const key = opts.key ?? VENDOR_APP_USER_KEY;
  const algorithm =
    opts.algorithm ?? (opts.athlete ? VISIT_ALGORITHM + VISIT_ATHLETE_STEP : VISIT_ALGORITHM);
  const a = Number.isFinite(age)
    ? Math.min(0xff, Math.max(1, Math.round(age)))
    : OPENSCALE_PROFILE_AGE;
  const mm = Number.isFinite(heightCm)
    ? Math.min(0xffff, Math.max(0, Math.round(heightCm) * 10))
    : OPENSCALE_PROFILE_HEIGHT_MM;
  const cmd = [
    0xa0,
    0x0d,
    0x02,
    (opts.slot ?? 1) & 0xff,
    (key >> 8) & 0xff,
    key & 0xff,
    gender === 'female' ? 0x01 : 0x00,
    a,
    (mm >> 8) & 0xff,
    mm & 0xff,
    algorithm & 0xff,
    0x02,
  ];
  return [...cmd, cmd.reduce((s, b) => s + b, 0) & 0xff];
}
