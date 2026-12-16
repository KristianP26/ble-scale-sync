import { describe, it, expect, vi } from 'vitest';
import { jieliAuthResponseFrame } from '../../src/scales/qn-scale/jieli-auth.js';
import { QnScaleAdapter } from '../../src/scales/qn-scale/index.js';
import {
  buildA2Frame,
  buildConfig,
  buildMeasurementTrigger,
  buildStoredDataQuery,
  buildTimeSync,
  buildUserProfileFrame,
  decodeExtendedResult,
  decodeStoredRecord,
  decryptQnResistance,
  extendedResultChecks,
  hasValidSumChecksum,
  joinExtendedResultParts,
  joinedBmrToleranceKcal,
  timeZoneByte,
} from '../../src/scales/qn-scale/frames.js';
import { qnAdvertTraits } from '../../src/scales/qn-scale/matching.js';
import { ext20 } from '../../src/scales/qn-scale/dialects/ext20.js';
import { katchRounding, splitB1 } from '../fixtures/qn/frames.js';
import { INFO_530, session as session530 } from '../fixtures/qn/cs10k-530.js';
import { FAKE_ADDRESS, freshAdapter, replaySession } from '../helpers/replay/session.js';
import type { Trace } from '../helpers/replay/trace.js';
import { evaluateAdvertisement } from '../../src/ble/advertisement.js';
import { ADVERT_501 } from '../fixtures/qn/cs10g-501.js';
import { ADVERT_569, MSD_569 } from '../helpers/renpho-a-r003.js';
import { session as session569 } from '../fixtures/qn/elis-569.js';
import { session as session569v145 } from '../fixtures/qn/elis-569-v145.js';
import { session as noInfoSession } from '../fixtures/qn/no-info.js';
import { session as graceSession } from '../fixtures/qn/es26m-213-grace.js';
import {
  COHERENT_501,
  BURSTS_501,
  BURSTS_1201_501,
  FIRST_PARTS_501,
  LIVE_FINAL_1115_501,
  LIVE_FINAL_1201_501,
  LIVE_FINAL_501,
  MIXED_501,
  PAIRS_501,
  VISIT_ACK_501,
} from '../fixtures/qn/cs10g-501-parts.js';
import { classifyInfoFrame, infoDynamicPackage } from '../../src/scales/qn-scale/dialect.js';
import {
  EXTENDED_RESULT_PARTS_HOLD_MS,
  NINETEEN_BYTE_RESULT_HOLD_MS,
  SCALE_EPOCH_OFFSET,
} from '../../src/scales/qn-scale/constants.js';
import { bleLog } from '../../src/ble/types.js';
import { uuid16 } from '../../src/scales/body-comp-helpers.js';
import type { ScaleCompositionPin } from '../../src/scales/qn-scale/own-composition.js';
import type {
  AdapterRuntimeConfig,
  BleDeviceInfo,
  ConnectionContext,
  ScaleReading,
  UserProfile,
} from '../../src/interfaces/scale-adapter.js';
import {
  mockPeripheral,
  defaultProfile,
  assertPayloadRanges,
} from '../helpers/scale-test-utils.js';

function makeAdapter() {
  return new QnScaleAdapter();
}

/**
 * #461, the Physiq's 18-byte 0x12 (es26m), byte for byte from the reporter's
 * public DEBUG log, as are READY_461 and CONFIG_REQ_461 (2026-10-11 session).
 *
 * In every #461 and #463 frame of this file the MAC the Physiq echoes (0x12
 * [3..8], advertisement [5..10]) is the fake 02:00:00:00:00:01, bytes
 * `01 00 00 00 00 02`, and the 0x12 sum is recomputed; "byte for byte" below
 * means apart from that.
 */
const INFO_461 = Buffer.from([
  0x12, 0x12, 0xff, 0x01, 0x00, 0x00, 0x00, 0x00, 0x02, 0x13, 0x07, 0x16, 0x00, 0x00, 0x05, 0x9f,
  0x32, 0x2c,
]);
const READY_461 = Buffer.from([0x14, 0x0b, 0xff, 0x01, 0x00, 0x01, 0x09, 0x03, 0x00, 0x00, 0x2c]);
const CONFIG_REQ_461 = Buffer.from([0x21, 0x05, 0xff, 0x01, 0x26]);

/**
 * #530, the Arboleaf CS10K's 20-byte 0x12 from the reporter's DEBUG log, bytes
 * as sent apart from the MAC (`01 00 00 00 00 02`, the sum recomputed). [18] is
 * 0x0b, so the dynamic-package bit is clear. The session behind it is replayed
 * in 'Arboleaf CS10K session, captured (#530)' below; the tests that run the
 * 19-byte Arboleaf's frames (#331) behind this frame are derived, because they
 * need edge cases and CS10K-vs-CS10E pairs the capture does not hold.
 */
const INFO_CS10K = INFO_530;

/** #283, a classic scale's 17-byte 0x12, from its public log. */
const INFO_283 = Buffer.from([
  0x12, 0x11, 0xff, 0xd3, 0x60, 0x18, 0x00, 0x01, 0xfb, 0x0a, 0x03, 0x19, 0x00, 0x04, 0x05, 0x07,
  0x9f,
]);
/**
 * #283's stable live 0x10 (61.70 kg / 502 Ohm), and the ready and
 * config-request frames of the same session, from that public log.
 */
const LIVE_283 = Buffer.from([0x10, 0x0b, 0xff, 0x18, 0x1a, 0x01, 0x01, 0xf6, 0x01, 0xf7, 0x3c]);
const READY_283 = Buffer.from([0x14, 0x0b, 0xff, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x1f]);
const CONFIG_REQ_283 = Buffer.from([0x21, 0x04, 0xff, 0x01, 0x25]);

/** #461, the Physiq's stored record: 71.65 kg at 2026-10-10T09:23:19Z, no user. */
const RECORD_461 = Buffer.from([
  0x23, 0x14, 0xff, 0x01, 0x01, 0xf0, 0x87, 0xc0, 0x5c, 0x32, 0x1b, 0xfd, 0x10, 0xcf, 0x10, 0xcd,
  0x00, 0x00, 0x00, 0xd1,
]);

/*
 * #463, the Physiq on 2026-10-20: public DEBUG logs posted 18:09Z (the 17:58
 * session) and 19:53Z (the 19:39 session), image dev @ b958c53, byte for byte.
 * Except FINAL_1020: the scale's body fat at [11..12] is zeroed and [14]
 * recomputed, as for the other #463 frames in this file; nothing reads them.
 * Both stored records are kept for no user (slot 0xf0) with no body fat of
 * their own. The 17:58 session had the unit's advertisement (the bytes of
 * ADVERT_1019); the 19:39 session had none.
 */
/** The 0x12 of both sessions, 18-byte es26m, [13] 04. */
const INFO_1020 = Buffer.from([
  0x12, 0x12, 0xff, 0x01, 0x00, 0x00, 0x00, 0x00, 0x02, 0x13, 0x07, 0x16, 0x00, 0x04, 0x05, 0x9f,
  0x32, 0x30,
]);
/** 71.10 kg at 2026-10-20T17:58:08Z, no user, R50 4329 / R500 4303 (17:58:12.951). */
const RECORD_1758 = Buffer.from([
  0x23, 0x14, 0xff, 0x01, 0x01, 0xf0, 0x30, 0x68, 0x6a, 0x32, 0x1b, 0xc6, 0x10, 0xe9, 0x10, 0xcf,
  0x00, 0x00, 0x00, 0x15,
]);
/** 72.60 kg at 2026-10-20T19:28:16Z, no user, R50 4303 / R500 4301 (19:39:52.648). */
const RECORD_1928 = Buffer.from([
  0x23, 0x14, 0xff, 0x01, 0x01, 0xf0, 0x50, 0x7d, 0x6a, 0x32, 0x1c, 0x5c, 0x10, 0xcf, 0x10, 0xcd,
  0x00, 0x00, 0x00, 0xc5,
]);
/** Measuring (state 01), 72.55 kg, no resistance (19:39:52.257 and 53.185). */
const MEASURING_1020 = Buffer.from([
  0x10, 0x0f, 0xff, 0x01, 0x01, 0x1c, 0x57, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x93,
]);
/** Final of 19:39, 72.55 kg, R50 4317 / R500 4315; [11..12] zeroed (log: 00 77, [14] e3). */
const FINAL_1020 = Buffer.from([
  0x10, 0x0f, 0xff, 0x01, 0x02, 0x1c, 0x57, 0x10, 0xdd, 0x10, 0xdb, 0x00, 0x00, 0x00, 0x6c,
]);
/**
 * #463, the Physiq on 2026-10-19 16:38, byte for byte from that public DEBUG
 * log: its 0x12 and its final live frame, 71.15 kg, R50 4315 / R500 4313, no
 * body fat in it.
 */
const INFO_1019 = Buffer.from([
  0x12, 0x12, 0xff, 0x01, 0x00, 0x00, 0x00, 0x00, 0x02, 0x13, 0x07, 0x16, 0x00, 0x03, 0x05, 0x9f,
  0x32, 0x2f,
]);
const FINAL_1019 = Buffer.from([
  0x10, 0x0f, 0xff, 0x01, 0x02, 0x1b, 0xcb, 0x10, 0xdb, 0x10, 0xd9, 0x00, 0x00, 0x00, 0xdb,
]);
/**
 * The Physiq's advertisement of 2026-10-19 16:38 (#463), byte for byte the
 * same at 2026-10-20 17:57:58.247: model 129, impedance scrambled.
 */
const ADVERT_1019 = {
  id: 0xffff,
  data: Buffer.from([
    0x08, 0x14, 0x01, 0x00, 0x03, 0x01, 0x00, 0x00, 0x00, 0x00, 0x02, 0x61, 0x08, 0x02, 0x00, 0x15,
  ]),
};

/**
 * #283, the 0x23 its classic scale answered with, in the classic layout the
 * live weight of that session (61.70 kg).
 */
const RECORD_283 = Buffer.from([
  0x23, 0x13, 0xff, 0x04, 0x01, 0x09, 0x11, 0xef, 0x31, 0x18, 0x1a, 0x01, 0xfc, 0x01, 0xf8, 0x00,
  0x00, 0x00, 0x9c,
]);

/**
 * #253, a Renpho's 18-byte 0x12 ([10] 0x17) and a stable 14-byte live 0x10 in
 * the ES-30M layout (84.80 kg, R 501), from that public log.
 */
const INFO_253 = Buffer.from([
  0x12, 0x12, 0xff, 0xcb, 0x89, 0x04, 0x00, 0x04, 0xff, 0x01, 0x17, 0x09, 0x00, 0x00, 0x05, 0x9f,
  0x30, 0x73,
]);
const LIVE_253 = Buffer.from([
  0x10, 0x0e, 0xff, 0x01, 0x02, 0x21, 0x20, 0x01, 0xf5, 0x01, 0xf3, 0x00, 0xf1, 0x3c,
]);

/**
 * The maintainer's classic unit: its 17-byte 0x12 and the stable 11-byte 0x10
 * of one weigh-in, byte for byte from its DEBUG log of 2026-10-19, in which
 * ble-scale-sync read that weigh-in as 84.15 kg / 510 Ohm.
 */
const INFO_CLASSIC = Buffer.from([
  0x12, 0x11, 0xff, 0x04, 0xa1, 0x13, 0x00, 0x03, 0xff, 0x02, 0x03, 0x05, 0x00, 0x00, 0x05, 0x07,
  0xf2,
]);
const STABLE_CLASSIC = Buffer.from([
  0x10, 0x0b, 0xff, 0x20, 0xdf, 0x01, 0x01, 0xfe, 0x01, 0xfc, 0x16,
]);

/**
 * A real frame with the bytes at the given indices changed and its sum
 * checksum (the last byte) recomputed. Every derived frame is listed in
 * DERIVED, whose guard test checks both.
 */
function derive(source: Buffer, changes: Record<number, number>): Buffer {
  const frame = Buffer.from(source);
  for (const [index, value] of Object.entries(changes)) frame[Number(index)] = value;
  frame[frame.length - 1] = [...frame.subarray(0, -1)].reduce((a, b) => a + b, 0) & 0xff;
  return frame;
}

/** STABLE_CLASSIC at another weight: [3..4] set, [10] recomputed (D068). */
const classicAt = (raw: number): Buffer => derive(STABLE_CLASSIC, { 3: raw >> 8, 4: raw & 0xff });
const CLASSIC_8450 = classicAt(0x2102);
const CLASSIC_8448 = classicAt(0x2100);
const CLASSIC_8449 = classicAt(0x2101);
const CLASSIC_2000 = classicAt(0x07d0);
const CLASSIC_2499 = classicAt(0x09c3);
/** LIVE_283 with [4] 1a -> 00 (61.44 kg), [10] recomputed. */
const LIVE_283_6144 = derive(LIVE_283, { 4: 0x00 });
/** INFO_CLASSIC with bit 0 of [10] cleared (03 -> 02), [16] recomputed: /10. */
const INFO_CLASSIC_DIV10 = derive(INFO_CLASSIC, { 10: 0x02 });
/**
 * INFO_461 with bit 0 of [10] cleared (07 -> 06), [17] recomputed: a long 0x12
 * naming /10, which no long unit has sent.
 */
const INFO_461_DIV10 = derive(INFO_461, { 10: 0x06 });
/**
 * RECORD_283 at 131.00 kg in the classic layout: [9..10] 18 1a -> 33 2c, [18]
 * recomputed. Through the long layout its time lands in 2027.
 */
const RECORD_283_131 = derive(RECORD_283, { 9: 0x33, 10: 0x2c });
/** LIVE_253 at 20.00 kg: [5..6] 21 20 -> 07 d0, [13] recomputed. */
const LIVE_253_2000 = derive(LIVE_253, { 5: 0x07, 6: 0xd0 });
/** LIVE_253 with [1] 0e -> 0b, so [1] no longer gives its length; [13] recomputed. */
const LIVE_253_NOT_ITS_LENGTH = derive(LIVE_253, { 1: 0x0b });
/** openScale #1239, an ES-CS20M's 15-byte classic 0x12 ([10] 0x01). */
const INFO_1239 = Buffer.from([
  0x12, 0x0f, 0x15, 0x79, 0x58, 0xcc, 0x38, 0xc1, 0xa4, 0x38, 0x01, 0x38, 0x00, 0x04, 0xe5,
]);

/** INFO_1239 with the protocol byte [2] 0x15 -> 0x30, checksum recomputed (#501). */
const INFO_1239_PROTO_30 = derive(INFO_1239, { 2: 0x30 });

/** #331, an Arboleaf's 19-byte 0x12 ([10] 0x0f), from the reporter's log. */
const INFO_ARBOLEAF_331 = Buffer.from([
  0x12, 0x13, 0xff, 0x54, 0x0b, 0x04, 0x00, 0x07, 0xff, 0x15, 0x0f, 0x27, 0x00, 0x00, 0x05, 0x03,
  0xe0, 0x6f, 0x2f,
]);
/** #235, a GE CS 10 G's 20-byte 0x12 ([10] 0x0f), from the reporter's capture. */
const INFO_GE_235 = Buffer.from([
  0x12, 0x14, 0xff, 0x4e, 0xc7, 0x0e, 0x00, 0x07, 0xff, 0x14, 0x0f, 0x42, 0x00, 0x08, 0x05, 0x03,
  0xe0, 0x6f, 0x2b, 0x3d,
]);

/** #235, a live 0x10 from the GE CS 10 G vendor-app capture: 78.70 kg, user slot 1. */
const LIVE_GE_235 = Buffer.from([
  0x10, 0x14, 0x01, 0x00, 0x11, 0x1e, 0xbe, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x12,
]);
/** LIVE_GE_235 for user slot 2, as the #501 CS10G streams it: [2] 01 -> 02, [19] recomputed. */
const LIVE_GE_SLOT2 = derive(LIVE_GE_235, { 2: 0x02 });

/**
 * #501, an Arboleaf CS10G on the 20-byte extended dialect, byte for byte from
 * the public DEBUG log of its 23:33 session apart from the MAC (as for #461
 * above): its 0x12, ready frame, config request and the refusal of openScale's
 * profile frame for user slot 1.
 */
const INFO_501 = Buffer.from([
  0x12, 0x14, 0xff, 0x01, 0x00, 0x00, 0x00, 0x00, 0x02, 0x0e, 0x0f, 0x4a, 0x00, 0x04, 0x05, 0x03,
  0xe2, 0x6f, 0x3b, 0x27,
]);
const READY_501 = Buffer.from([
  0x14, 0x0c, 0xff, 0x01, 0x00, 0x01, 0x0a, 0x02, 0x0d, 0x00, 0xfd, 0x37,
]);
const CONFIG_REQ_501 = Buffer.from([0x21, 0x07, 0xff, 0x01, 0x64, 0x2d, 0xb9]);
const REFUSED_501 = Buffer.from([0xa1, 0x06, 0x02, 0x01, 0x00, 0xaa]);
/** The CS10G's "no stored weigh-ins" of its 23:22 session, from the same log. */
const NO_STORED_501 = Buffer.from([0x23, ...new Array<number>(18).fill(0), 0x23]);

/**
 * #501, an Arboleaf CS10G on the 20-byte extended dialect: the 0xB4 and the
 * 0xB1 of its 23:38 session, byte for byte from the public DEBUG log. The 0xB4
 * has [2] 03, which this dialect does not read, and no user ([4] f0); the
 * 0xB1 is the result of user slot 2, 77.95 kg.
 */
const B4_501 = Buffer.from(
  'b42d0301f00401544e7132501e000000000000000000000000000000000000000000000000000000000000008d',
  'hex',
);
const B1_501 = Buffer.from(
  'b12d030102731e9d0a7209af0a7e09bf09d20870098608aa0061005d0a3309730a4909510a2709240af308d485',
  'hex',
);

/**
 * #501, parts 2 and 3 of a CS10G 0xB1 (45 and 39 bytes), byte for byte from
 * the 23:22 session of the same public log; that session's first part never
 * reached the host. Read from [5] as a first part is, part 3 gives 6.99 kg,
 * inside the weight range, so it is the frame that guards the part index.
 */
const B1_501_PART2 = Buffer.from(
  'b12d030200b60000000001000000000000000000000000000000000000000000000000c8674f01a0684f0150c1',
  'hex',
);
const B1_501_PART3 = Buffer.from(
  'b127030308bb027d674f01c4654f011e5c4f01fe5c4f011c077103c75b4f01c7594f01940901db',
  'hex',
);

/**
 * Derived from B1_501: the weight at [5..6] set to 0, so the first part is
 * read but reads no weight (out of range) and no reading is emitted.
 */
const B1_501_NO_WEIGHT = derive(B1_501, { 5: 0x00, 6: 0x00 });

/**
 * #331, a 20-byte Arboleaf CS10E over an ESPHome proxy (v1.39.0): its live
 * 0x10 and its 0xB1, byte for byte from the reporter's public comment, both
 * checksums valid. The 0xB1 comes in one part of 119 bytes ([2] 01, [3] 01):
 * user slot 1, 93.15 kg, the weight the live frame streams.
 */
const LIVE_CS10E_331 = Buffer.from('10140100112463000000000000000000000000bd', 'hex');
const B1_CS10E_331 = Buffer.from(
  'b17701010163247b0d0c0c110db20b3f0a0f09140ae3080901e800290dc50b2b0dd30b410a250910' +
    '0aef080301e100ee00000019012602d4020a296e07ae00002600fa02d000ec01c602079c839301b3' +
    '8393011e0a7c018c669301a3649301ad75930140769301c7087b01755b930154599301fc0a0158',
  'hex',
);

/**
 * #331, the same CS10E's 0xB1 of 2026-11-04, byte for byte from the public
 * DEBUG log of that day (the `QN RAW (119B)` line): one part, user slot 1.
 */
const B1_CS10E_1104 = Buffer.from(
  'b1770101014a24220db70b270dc70baa0a8009390a19091001ea002e0dc90b300dd70b480a2c0915' +
    '0af4080401e100ed00000018012602d4020a296c07ad00002600fb02cf00ec01c80207cf838e01e2' +
    '838e01260a7701d3668e01d4648e01da758e0169768e01cd087701b55b8e0184598e01f50a019a',
  'hex',
);
/**
 * Derived from B1_CS10E_331: [2] 02, a record in two parts, and [1] 76, so
 * [1] no longer gives the length.
 */
const B1_CS10E_TWO_PARTS = derive(B1_CS10E_331, { 2: 0x02 });
const B1_CS10E_NOT_ITS_LENGTH = derive(B1_CS10E_331, { 1: 0x76 });
/**
 * Derived from B1_CS10E_331: [4] 02, the weigh-in on user slot 2; and the
 * lean mass at [66..67] raised by 0.3 %, so lean mass and body fat no longer
 * add up to 100 %.
 */
const B1_CS10E_SLOT2 = derive(B1_CS10E_331, { 4: 0x02 });
const B1_CS10E_LEAN_OFF = derive(B1_CS10E_331, { 66: B1_CS10E_331[66] + 3 });
/**
 * Derived from B1_CS10E_331: the skeletal muscle at [70..71] set to 0, and to
 * the 0xffff sentinel; both outside its band.
 */
const B1_CS10E_SKELETAL_0 = derive(B1_CS10E_331, { 70: 0x00, 71: 0x00 });
const B1_CS10E_SKELETAL_FFFF = derive(B1_CS10E_331, { 70: 0xff, 71: 0xff });
/** The CS10E weigh-ins of 2026-11-03 and 2026-11-04, split like the CS10G's 0xB1. */
const SPLIT_CS10E = splitB1(B1_CS10E_331, [40, 40, 34]);
const SPLIT_CS10E_1104 = splitB1(B1_CS10E_1104, [40, 40, 34]);

/**
 * Derived from LIVE_CS10E_331: another weight at [5..6] (24 00, [6] changed), status 02 at
 * [3], and user slot 2 at [2].
 */
const LIVE_CS10E_OTHER_WEIGHT = derive(LIVE_CS10E_331, { 6: 0x00 });
const LIVE_CS10E_STATUS2 = derive(LIVE_CS10E_331, { 3: 0x02 });
const LIVE_CS10E_SLOT2 = derive(LIVE_CS10E_331, { 2: 0x02 });
/** LIVE_CS10E_331 at 1.00 kg ([5..6] 00 64), below the weight range. */
const LIVE_CS10E_LIGHT = derive(LIVE_CS10E_331, { 5: 0x00, 6: 0x64 });

/**
 * #331, the same CS10E on 2026-11-04 (v1.39.1, ESPHome proxy), byte for byte
 * from the reporter's public DEBUG log apart from the MAC (as for #461 above):
 * its 0x12, ready frame, config request and its seven-byte acceptance of the
 * profile frame for user slot 1, the first two sessions of that log alike.
 */
const INFO_CS10E_1104 = Buffer.from('1214ff010000000002220f5100080503e06febf4', 'hex');
const READY_CS10E_1104 = Buffer.from('140fff01000100006401fd08010190', 'hex');
const CONFIG_REQ_CS10E_1104 = Buffer.from('2107ff01612cb5', 'hex');
const VISIT_OK_CS10E_1104 = Buffer.from('a10702010107b3', 'hex');
/**
 * Derived from VISIT_OK_CS10E_1104: a seven-byte refusal ([4] 00), and the
 * acceptance with [1] 06, so [1] no longer gives its length.
 */
const VISIT_REFUSED_CS10E = derive(VISIT_OK_CS10E_1104, { 4: 0x00 });
const VISIT_OK_CS10E_NOT_ITS_LENGTH = derive(VISIT_OK_CS10E_1104, { 1: 0x06 });

/**
 * #463, the Physiq's acceptance of the profile frame for user slot 1 and its
 * stored record of 2026-10-13: 71.55 kg at 17:59:38Z, slot 1; the record's
 * [16..17] zeroed, [19] recomputed.
 */
const VISIT_OK_463 = Buffer.from([0xa1, 0x06, 0x02, 0x01, 0x01, 0xab]);
const RECORD_463 = Buffer.from([
  0x23, 0x14, 0xff, 0x01, 0x01, 0x01, 0x0a, 0x2e, 0x61, 0x32, 0x1b, 0xf3, 0x10, 0xd9, 0x10, 0xfe,
  0x00, 0x00, 0x00, 0x09,
]);
/**
 * Answers and a record for user slot 2 (#501), derived: no 18-byte scale in
 * the logs has a user in slot 2. ACCEPTED_SLOT2 is VISIT_OK_463 with [3] 02,
 * byte for byte the CS10G's acceptance in the reporter's capture;
 * REFUSED_SLOT2 is REFUSED_501 with [3] 02; RECORD_463_SLOT2 is RECORD_463
 * with [5] 02.
 */
const ACCEPTED_SLOT2 = derive(VISIT_OK_463, { 3: 0x02 });
/** VISIT_OK_463 with [3] 08, the last slot. */
const ACCEPTED_SLOT8 = derive(VISIT_OK_463, { 3: 0x08 });
const REFUSED_SLOT2 = derive(REFUSED_501, { 3: 0x02 });
const RECORD_463_SLOT2 = derive(RECORD_463, { 5: 0x02 });

/**
 * LIVE_FINAL_501 at the weight of MIXED_501's first part (the two weights share
 * their high byte, so only [6] changes; big-endian here, little-endian in the
 * 0xB1): the stable live frame such a weigh-in would have had, so the
 * live-weight check does not tell the mix apart.
 */
const LIVE_MIXED_501 = derive(LIVE_FINAL_501.frame, { 6: MIXED_501.p1[5] });

/** Every derived frame: [name, frame, source, the indices changed on purpose]. */
const DERIVED: [string, Buffer, Buffer, number[]][] = [
  ['INFO_1239_PROTO_30', INFO_1239_PROTO_30, INFO_1239, [2]],
  ['CLASSIC_8450', CLASSIC_8450, STABLE_CLASSIC, [3, 4]],
  ['CLASSIC_8448', CLASSIC_8448, STABLE_CLASSIC, [3, 4]],
  ['CLASSIC_8449', CLASSIC_8449, STABLE_CLASSIC, [3, 4]],
  ['CLASSIC_2000', CLASSIC_2000, STABLE_CLASSIC, [3, 4]],
  ['CLASSIC_2499', CLASSIC_2499, STABLE_CLASSIC, [3, 4]],
  ['LIVE_283_6144', LIVE_283_6144, LIVE_283, [4]],
  ['INFO_CLASSIC_DIV10', INFO_CLASSIC_DIV10, INFO_CLASSIC, [10]],
  ['INFO_461_DIV10', INFO_461_DIV10, INFO_461, [10]],
  ['RECORD_283_131', RECORD_283_131, RECORD_283, [9, 10]],
  ['LIVE_253_2000', LIVE_253_2000, LIVE_253, [5, 6]],
  ['LIVE_253_NOT_ITS_LENGTH', LIVE_253_NOT_ITS_LENGTH, LIVE_253, [1]],
  ['LIVE_GE_SLOT2', LIVE_GE_SLOT2, LIVE_GE_235, [2]],
  ['ACCEPTED_SLOT2', ACCEPTED_SLOT2, VISIT_OK_463, [3]],
  ['ACCEPTED_SLOT8', ACCEPTED_SLOT8, VISIT_OK_463, [3]],
  ['REFUSED_SLOT2', REFUSED_SLOT2, REFUSED_501, [3]],
  ['RECORD_463_SLOT2', RECORD_463_SLOT2, RECORD_463, [5]],
  ['VISIT_REFUSED_CS10E', VISIT_REFUSED_CS10E, VISIT_OK_CS10E_1104, [4]],
  ['VISIT_OK_CS10E_NOT_ITS_LENGTH', VISIT_OK_CS10E_NOT_ITS_LENGTH, VISIT_OK_CS10E_1104, [1]],
  ['B1_501_NO_WEIGHT', B1_501_NO_WEIGHT, B1_501, [5, 6]],
  ['B1_CS10E_TWO_PARTS', B1_CS10E_TWO_PARTS, B1_CS10E_331, [2]],
  ['B1_CS10E_NOT_ITS_LENGTH', B1_CS10E_NOT_ITS_LENGTH, B1_CS10E_331, [1]],
  ['B1_CS10E_SLOT2', B1_CS10E_SLOT2, B1_CS10E_331, [4]],
  ['B1_CS10E_LEAN_OFF', B1_CS10E_LEAN_OFF, B1_CS10E_331, [66]],
  ['B1_CS10E_SKELETAL_0', B1_CS10E_SKELETAL_0, B1_CS10E_331, [70, 71]],
  ['B1_CS10E_SKELETAL_FFFF', B1_CS10E_SKELETAL_FFFF, B1_CS10E_331, [70, 71]],
  ['LIVE_CS10E_OTHER_WEIGHT', LIVE_CS10E_OTHER_WEIGHT, LIVE_CS10E_331, [6]],
  ['LIVE_CS10E_STATUS2', LIVE_CS10E_STATUS2, LIVE_CS10E_331, [3]],
  ['LIVE_CS10E_SLOT2', LIVE_CS10E_SLOT2, LIVE_CS10E_331, [2]],
  ['LIVE_CS10E_LIGHT', LIVE_CS10E_LIGHT, LIVE_CS10E_331, [5, 6]],
  ['LIVE_MIXED_501', LIVE_MIXED_501, LIVE_FINAL_501.frame, [6]],
];

/** Build a fake AABB broadcast buffer with the given weight and stability. */
function makeBroadcast(weightKg: number, stable: boolean): Buffer {
  const buf = Buffer.alloc(23);
  buf[0] = 0xaa;
  buf[1] = 0xbb;
  buf[15] = stable ? 0x23 : 0x04;
  buf.writeUInt16LE(Math.round(weightKg * 100), 17);
  return buf;
}

function mockBroadcastDevice(data: Buffer): BleDeviceInfo {
  return {
    localName: 'QN-Scale',
    serviceUuids: [],
    manufacturerData: { id: 0xffff, data },
  };
}

describe('QnScaleAdapter', () => {
  describe('matches()', () => {
    it('matches "QN-Scale" with FFF0 service UUID', () => {
      const adapter = makeAdapter();
      const p = mockPeripheral('QN-Scale', ['fff0']);
      expect(adapter.matches(p)).toBe(true);
    });

    it('matches "Renpho" with FFE0 service UUID', () => {
      const adapter = makeAdapter();
      const p = mockPeripheral('Renpho', ['ffe0']);
      expect(adapter.matches(p)).toBe(true);
    });

    // #191: a 'renpho' device advertising SIG WSS/BCS but no QN vendor service
    // is a Renpho ES-WBE28 — QN must defer to RenphoScaleAdapter.
    it('does not match "renpho" with SIG WSS 0x181D and no QN vendor service', () => {
      const adapter = makeAdapter();
      expect(adapter.matches(mockPeripheral('Renpho Body Scale', ['181d']))).toBe(false);
    });

    it('does not match "renpho" with SIG BCS 0x181B and no QN vendor service', () => {
      const adapter = makeAdapter();
      expect(adapter.matches(mockPeripheral('renpho-scale', ['181b']))).toBe(false);
    });

    it('still matches "renpho" with SIG service AND a QN vendor service (QN-protocol)', () => {
      const adapter = makeAdapter();
      expect(adapter.matches(mockPeripheral('Renpho', ['181b', 'ffe0']))).toBe(true);
    });

    it('still matches "renpho" with empty UUIDs (Linux QN scan, not ES-WBE28)', () => {
      const adapter = makeAdapter();
      expect(adapter.matches(mockPeripheral('Renpho Scale', []))).toBe(true);
    });

    it('matches "SENSSUN" with full 128-bit FFF0 UUID', () => {
      const adapter = makeAdapter();
      const p = mockPeripheral('SENSSUN', ['0000fff000001000800000805f9b34fb']);
      expect(adapter.matches(p)).toBe(true);
    });

    it('matches "sencor" with FFE0', () => {
      const adapter = makeAdapter();
      const p = mockPeripheral('Sencor Scale', ['ffe0']);
      expect(adapter.matches(p)).toBe(true);
    });

    it('matches name with unrelated service UUIDs', () => {
      const adapter = makeAdapter();
      const p = mockPeripheral('QN-Scale', ['1234']);
      expect(adapter.matches(p)).toBe(true);
    });

    it('matches name with empty service UUIDs (Linux scan)', () => {
      const adapter = makeAdapter();
      const p = mockPeripheral('QN-Scale', []);
      expect(adapter.matches(p)).toBe(true);
    });

    it('matches by UUID alone for unnamed device', () => {
      const adapter = makeAdapter();
      const p = mockPeripheral('', ['fff0']);
      expect(adapter.matches(p)).toBe(true);
    });

    it('does not match unknown name without QN UUID', () => {
      const adapter = makeAdapter();
      const p = mockPeripheral('Random Scale', ['1234']);
      expect(adapter.matches(p)).toBe(false);
    });

    it('does not match named device by UUID alone (prevents false positives)', () => {
      const adapter = makeAdapter();
      const p = mockPeripheral('eufy T9149', ['fff0']);
      expect(adapter.matches(p)).toBe(false);
    });

    it('UUID fallback only applies to unnamed devices', () => {
      const adapter = makeAdapter();
      expect(adapter.matches(mockPeripheral('', ['fff0']))).toBe(true);
      expect(adapter.matches(mockPeripheral('Random Scale', ['fff0']))).toBe(false);
    });

    it('name matching is case-insensitive', () => {
      const adapter = makeAdapter();
      const p = mockPeripheral('qn-scale', ['fff0']);
      expect(adapter.matches(p)).toBe(true);
    });

    // #272: the ESP32 autonomous-connect path resolves from characteristics
    // alone (no name, no service UUIDs). A Type-1 QN exposes notify 0xFFE1 +
    // write 0xFFE3; without a structural match it is mis-picked as Yunmai on the
    // shared 0xFFE4 char and hangs. The FFE1+FFE3 pair is QN-unique.
    it('matches unnamed device by Type-1 char pair FFE1+FFE3 (ESP32 autonomous)', () => {
      const adapter = makeAdapter();
      const p = mockPeripheral('', [], undefined, ['ffe1', 'ffe2', 'ffe3', 'ffe4', 'ffe5']);
      expect(adapter.matches(p)).toBe(true);
    });

    it('matches unnamed device by Type-1 char pair in 128-bit form', () => {
      const adapter = makeAdapter();
      const p = mockPeripheral('', [], undefined, [
        '0000ffe100001000800000805f9b34fb',
        '0000ffe300001000800000805f9b34fb',
      ]);
      expect(adapter.matches(p)).toBe(true);
    });

    it('does not match unnamed device with FFE1 notify char but no FFE3 write', () => {
      const adapter = makeAdapter();
      const p = mockPeripheral('', [], undefined, ['ffe1', 'ffe2']);
      expect(adapter.matches(p)).toBe(false);
    });

    it('does not match unnamed device with only the Yunmai notify char FFE4', () => {
      const adapter = makeAdapter();
      const p = mockPeripheral('', [], undefined, ['ffe4', 'ffe5']);
      expect(adapter.matches(p)).toBe(false);
    });

    it('does not claim a named non-QN device that happens to expose FFE1+FFE3', () => {
      const adapter = makeAdapter();
      const p = mockPeripheral('yunmai', [], undefined, ['ffe1', 'ffe3', 'ffe4']);
      expect(adapter.matches(p)).toBe(false);
    });

    it('matches AABB broadcast header with company ID 0xFFFF', () => {
      const adapter = makeAdapter();
      expect(adapter.matches(mockBroadcastDevice(makeBroadcast(70, true)))).toBe(true);
    });

    it('rejects broadcast without manufacturer data', () => {
      const adapter = makeAdapter();
      expect(adapter.matches({ localName: 'Unknown', serviceUuids: [] })).toBe(false);
    });

    it('rejects broadcast with wrong company ID', () => {
      const adapter = makeAdapter();
      const dev: BleDeviceInfo = {
        localName: 'Unknown',
        serviceUuids: [],
        manufacturerData: { id: 0x0001, data: makeBroadcast(70, true) },
      };
      expect(adapter.matches(dev)).toBe(false);
    });

    it('rejects broadcast buffer without AABB magic', () => {
      const adapter = makeAdapter();
      const buf = Buffer.alloc(23);
      const dev: BleDeviceInfo = {
        localName: 'Unknown',
        serviceUuids: [],
        manufacturerData: { id: 0xffff, data: buf },
      };
      expect(adapter.matches(dev)).toBe(false);
    });

    it('rejects broadcast with too-short buffer', () => {
      const adapter = makeAdapter();
      const buf = Buffer.alloc(10);
      buf[0] = 0xaa;
      buf[1] = 0xbb;
      const dev: BleDeviceInfo = {
        localName: 'Unknown',
        serviceUuids: [],
        manufacturerData: { id: 0xffff, data: buf },
      };
      expect(adapter.matches(dev)).toBe(false);
    });
  });

  describe('parseNotification()', () => {
    it('parses valid 0x10 stable frame', () => {
      const adapter = makeAdapter();
      // opcode=0x10, len/flags=0x0A, protocol=0x01, weight BE=7D00 (32000/100=320→ heuristic: /10=3200→ still bad, /100=320→ still bad)
      // Let's use weight=8000 (80.00 kg with /100)
      const buf = Buffer.alloc(10);
      buf[0] = 0x10; // opcode
      buf[1] = 0x0a; // length
      buf[2] = 0x01; // protocol
      buf.writeUInt16BE(8000, 3); // weight raw = 8000 / 100 = 80.00 kg
      buf[5] = 1; // stable
      buf.writeUInt16BE(550, 6); // R1 impedance
      buf.writeUInt16BE(530, 8); // R2 impedance

      const reading = adapter.parseNotification(buf);
      expect(reading).not.toBeNull();
      expect(reading!.weight).toBe(80);
      expect(reading!.impedance).toBe(550); // R1 preferred
    });

    it('uses R2 when R1 is zero', () => {
      const adapter = makeAdapter();
      const buf = Buffer.alloc(10);
      buf[0] = 0x10;
      buf[1] = 0x0a;
      buf[2] = 0x01;
      buf.writeUInt16BE(7500, 3); // 75.00 kg
      buf[5] = 1; // stable
      buf.writeUInt16BE(0, 6); // R1 = 0
      buf.writeUInt16BE(480, 8); // R2 = 480

      const reading = adapter.parseNotification(buf);
      expect(reading).not.toBeNull();
      expect(reading!.impedance).toBe(480);
    });

    it('returns null for non-stable reading', () => {
      const adapter = makeAdapter();
      const buf = Buffer.alloc(10);
      buf[0] = 0x10;
      buf[1] = 0x0a;
      buf[2] = 0x01;
      buf.writeUInt16BE(8000, 3);
      buf[5] = 0; // not stable
      buf.writeUInt16BE(500, 6);
      buf.writeUInt16BE(500, 8);

      expect(adapter.parseNotification(buf)).toBeNull();
    });

    it('returns null for invalid opcode', () => {
      const adapter = makeAdapter();
      const buf = Buffer.alloc(10);
      buf[0] = 0x15; // unknown opcode

      expect(adapter.parseNotification(buf)).toBeNull();
    });

    it('returns null for too-short buffer', () => {
      const adapter = makeAdapter();
      expect(adapter.parseNotification(Buffer.alloc(2))).toBeNull();
    });

    it('logs the discarded frame so an AE00 challenge is visible in a debug log (#75)', () => {
      const adapter = makeAdapter();
      const debugSpy = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
      // A real 17-byte AE02 challenge from the Arboleaf capture in #75. It has
      // no 0x10 opcode, so it is discarded, but it must not vanish silently.
      const buf = Buffer.from('00664d6b485e50d84a9eb9405f9ef787f3', 'hex');

      expect(adapter.parseNotification(buf)).toBeNull();

      const logged = debugSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('opcode=0x00');
      expect(logged).toContain('len=17');
      expect(logged).toContain('664d6b485e50d84a9eb9405f9ef787f3');
      debugSpy.mockRestore();
    });

    it('returns null for 0x10 frame shorter than 10 bytes', () => {
      const adapter = makeAdapter();
      const buf = Buffer.alloc(5);
      buf[0] = 0x10;
      expect(adapter.parseNotification(buf)).toBeNull();
    });

    it('0x12 frame updates weightScaleFactor', () => {
      const adapter = makeAdapter();
      // 0x12 frame with data[10] = 0 → weightScaleFactor = 10
      const infoBuf = Buffer.alloc(11);
      infoBuf[0] = 0x12;
      infoBuf[10] = 0; // NOT 1 → scale factor becomes 10

      const infoResult = adapter.parseNotification(infoBuf);
      expect(infoResult).toBeNull(); // info frames return null

      // Now parse a 0x10 frame — weight should be divided by 10 instead of 100
      const dataBuf = Buffer.alloc(10);
      dataBuf[0] = 0x10;
      dataBuf[1] = 0x0a;
      dataBuf[2] = 0x01;
      dataBuf.writeUInt16BE(800, 3); // 800 / 10 = 80.00 kg
      dataBuf[5] = 1;
      dataBuf.writeUInt16BE(500, 6);
      dataBuf.writeUInt16BE(500, 8);

      const reading = adapter.parseNotification(dataBuf);
      expect(reading).not.toBeNull();
      expect(reading!.weight).toBe(80);
    });

    // Review C-06, owner decision 2026-10-04: when the divisor is in doubt, pick
    // the reading that fits a configured user, otherwise drop the frame. The
    // frame is the classic 10-byte stable 0x10 shape every test in this block
    // uses (openScale layout; no classic capture exists): the tests pin the
    // divisor choice over its raw weight, not the layout.
    describe('weight divisor in doubt (C-06)', () => {
      function classicStable(raw: number): Buffer {
        const buf = Buffer.alloc(10);
        buf[0] = 0x10;
        buf[1] = 0x0a;
        buf[2] = 0x01;
        buf.writeUInt16BE(raw, 3);
        buf[5] = 1;
        buf.writeUInt16BE(500, 6);
        buf.writeUInt16BE(500, 8);
        return buf;
      }
      const user = (min: number, max: number, last: number | null = null) => ({
        weight_range: { min, max },
        last_known_weight: last,
      });

      it('reads a lost-0x12 weight with the divisor that fits the user (83.2, not 8.32 kg)', () => {
        const adapter = makeAdapter();
        adapter.configure({ userWeights: [user(70, 90)] });
        expect(adapter.parseNotification(classicStable(832))?.weight).toBeCloseTo(83.2);
      });

      it('lets last_known_weight decide when no weight_range fits', () => {
        const adapter = makeAdapter();
        adapter.configure({ userWeights: [user(50, 60, 84)] });
        expect(adapter.parseNotification(classicStable(832))?.weight).toBeCloseTo(83.2);
      });

      it('drops 3.00 kg / 30.0 kg when it fits no user, instead of exporting 30 kg', () => {
        const adapter = makeAdapter();
        adapter.configure({ userWeights: [user(60, 90)] });
        expect(adapter.parseNotification(classicStable(300))).toBeNull();
      });

      it('reads 3.00 kg for a user whose range is that light', () => {
        const adapter = makeAdapter();
        adapter.configure({ userWeights: [user(2, 10)] });
        expect(adapter.parseNotification(classicStable(300))?.weight).toBe(3);
      });

      it('drops a weight both readings of which fit a user', () => {
        const adapter = makeAdapter();
        adapter.configure({ userWeights: [user(2, 10), user(20, 40)] });
        const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
        try {
          expect(adapter.parseNotification(classicStable(300))).toBeNull();
          expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('both fit');
        } finally {
          warn.mockRestore();
        }
      });

      it('drops it with no user configured at all', () => {
        expect(makeAdapter().parseNotification(classicStable(832))).toBeNull();
      });
    });

    it('applies weight heuristic when factor=10 gives >= 250 (tries /100)', () => {
      const adapter = makeAdapter();
      // 0x12 frame sets weightScaleFactor = 10
      const infoBuf = Buffer.alloc(11);
      infoBuf[0] = 0x12;
      infoBuf[10] = 0; // NOT 1 → scale factor becomes 10

      adapter.parseNotification(infoBuf);

      // rawWeight=8320, 8320/10=832 → >=250, try /100 → 83.20 kg (user's exact scenario)
      const buf = Buffer.alloc(10);
      buf[0] = 0x10;
      buf[1] = 0x0a;
      buf[2] = 0x01;
      buf.writeUInt16BE(8320, 3);
      buf[5] = 1;
      buf.writeUInt16BE(500, 6);
      buf.writeUInt16BE(500, 8);

      const reading = adapter.parseNotification(buf);
      expect(reading).not.toBeNull();
      expect(reading!.weight).toBeCloseTo(83.2);
    });

    it('returns null for 0x14 ready frame', () => {
      const adapter = makeAdapter();
      const buf = Buffer.from([0x14, 0x0b, 0xff, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x1f]);
      expect(adapter.parseNotification(buf)).toBeNull();
    });

    it('returns null for 0x21 config request frame', () => {
      const adapter = makeAdapter();
      const buf = Buffer.from([0x21, 0x05, 0xff, 0x01, 0x26]);
      expect(adapter.parseNotification(buf)).toBeNull();
    });

    it('returns null for 0xA1 acknowledgment frame', () => {
      const adapter = makeAdapter();
      const buf = Buffer.from([0xa1, 0x06, 0x04, 0xfe, 0x01, 0xaa]);
      expect(adapter.parseNotification(buf)).toBeNull();
    });

    it('returns null for 0xA3 acknowledgment frame', () => {
      const adapter = makeAdapter();
      const buf = Buffer.from([0xa3, 0x04, 0x01, 0xa8]);
      expect(adapter.parseNotification(buf)).toBeNull();
    });

    it('returns null for a too-short 0x23 frame (under 17 bytes)', () => {
      const adapter = makeAdapter();
      const buf = Buffer.from([0x23, 0x13, 0xff, 0x01, 0x01, 0xf0, 0x06, 0x4f, 0x43, 0x31]);
      expect(adapter.parseNotification(buf)).toBeNull();
    });

    // #213 / #75: V10 Renpho / ES-CS20M firmware delivers the weigh-in via the
    // stored-data query path (0x22 -> 0x23), not reliably via live 0x10 frames.
    // Layout: time u32le[6..9] (2000-epoch seconds), weight u16be[10..11]/100,
    // R50 u16be[12..13], R500 u16be[14..15] (#461, see decodeStoredRecord).
    it('parses a fresh 0x23 stored measurement as a reading', () => {
      vi.useFakeTimers();
      try {
        // The real record from #213, at the time it was logged.
        vi.setSystemTime(new Date('2026-06-05T09:17:26.294Z'));
        const adapter = makeAdapter();
        const buf = Buffer.from([
          0x23, 0x13, 0xff, 0x01, 0x01, 0xf0, 0xa1, 0x50, 0xb5, 0x31, 0x21, 0x2f, 0x01, 0xf8, 0x01,
          0xf6, 0x00, 0x00, 0x3e,
        ]);
        const reading = adapter.parseNotification(buf);
        expect(reading).not.toBeNull();
        expect(reading!.weight).toBeCloseTo(84.95);
        expect(reading!.impedance).toBe(504);
      } finally {
        vi.useRealTimers();
      }
    });

    it('rejects a stale 0x23 stored record (older than 90s before now)', () => {
      const adapter = makeAdapter();
      const staleScaleSeconds = Math.floor(Date.now() / 1000) - 946684800 - 200;
      const buf = Buffer.alloc(19);
      buf[0] = 0x23;
      buf[1] = 0x13;
      buf[2] = 0xff;
      buf.writeUInt32LE(staleScaleSeconds >>> 0, 6);
      buf.writeUInt16BE(8495, 10);
      buf.writeUInt16LE(504, 13);
      buf.writeUInt16LE(246, 15);
      expect(adapter.parseNotification(buf)).toBeNull();
    });

    it('rejects an empty 0x23 stored record (weight 0)', () => {
      const adapter = makeAdapter();
      const nowScaleSeconds = Math.floor(Date.now() / 1000) - 946684800;
      const buf = Buffer.alloc(19);
      buf[0] = 0x23;
      buf[1] = 0x13;
      buf[2] = 0xff;
      buf.writeUInt32LE(nowScaleSeconds >>> 0, 6);
      buf.writeUInt16BE(0, 10); // 0 kg empty slot
      expect(adapter.parseNotification(buf)).toBeNull();
    });

    it('re-queries 0x22 after a stale 0x23, bounded by the attempt limit', async () => {
      vi.useFakeTimers();
      try {
        const adapter = makeAdapter();
        const writes: number[][] = [];
        const ctx = {
          write: async (_uuid: string, data: Buffer | number[]) => {
            writes.push([...data]);
          },
          read: async () => Buffer.alloc(0),
          subscribe: async () => {},
          profile: defaultProfile,
          deviceAddress: '',
          availableChars: new Set<string>(),
        } as unknown as ConnectionContext;

        await adapter.onConnected(ctx);
        // Feed a 0x12 scale-info frame so handleScaleInfo cancels the fallback
        // timer (which would otherwise send its own 0x22). Then flush its writes
        // so we only count retry-driven queries. A long one: a classic session
        // reads no 0x23 at all, so it would never reach the stale check (D068).
        adapter.parseNotification(INFO_461);
        await vi.advanceTimersByTimeAsync(1000);
        writes.length = 0;

        const staleScaleSeconds = Math.floor(Date.now() / 1000) - 946684800 - 200;
        const stale = Buffer.alloc(19);
        stale[0] = 0x23;
        stale[1] = 0x13;
        stale[2] = 0xff;
        stale.writeUInt32LE(staleScaleSeconds >>> 0, 6);
        stale.writeUInt16BE(8495, 10);
        stale.writeUInt16LE(504, 13);

        for (let i = 0; i < 12; i++) {
          adapter.parseNotification(stale);
          await vi.advanceTimersByTimeAsync(3000);
        }

        const queries = writes.filter((w) => w[0] === 0x22);
        expect(queries.length).toBeGreaterThan(0);
        expect(queries.length).toBeLessThanOrEqual(6);
      } finally {
        vi.useRealTimers();
      }
    });

    // #269: the 0x13 config command tells the scale which unit to display.
    // Hardcoding kg flipped a user's lbs scale on every read. byte[3] is the unit
    // bit (0x01 kg, 0x02 lb, 0x08 stone) follows the configured display_unit.
    async function captureConfigWrite(adapter: QnScaleAdapter): Promise<number[][]> {
      vi.useFakeTimers();
      try {
        const writes: number[][] = [];
        const ctx = {
          write: async (_uuid: string, data: Buffer | number[]) => {
            writes.push([...data]);
          },
          read: async () => Buffer.alloc(0),
          subscribe: async () => {},
          profile: defaultProfile,
          deviceAddress: '',
          availableChars: new Set<string>(),
        } as unknown as ConnectionContext;
        await adapter.onConnected(ctx);
        const info = Buffer.alloc(11);
        info[0] = 0x12;
        info[2] = 0xff;
        info[10] = 0;
        adapter.parseNotification(info);
        await vi.advanceTimersByTimeAsync(1000);
        return writes;
      } finally {
        vi.useRealTimers();
      }
    }

    it('sends the kg unit flag (0x01) in the 0x13 config by default', async () => {
      const adapter = makeAdapter();
      const writes = await captureConfigWrite(adapter);
      const config = writes.find((w) => w[0] === 0x13 && w[4] === 0x10);
      expect(config).toBeDefined();
      expect(config![3]).toBe(0x01);
      // Checksum is the low byte of the sum of the preceding bytes.
      expect(config![8]).toBe(config!.slice(0, 8).reduce((a, b) => a + b, 0) & 0xff);
    });

    it('sends the lb unit flag (0x02) when display_unit is lbs (#269)', async () => {
      const adapter = makeAdapter();
      adapter.configure({ displayUnit: 'lbs' });
      const writes = await captureConfigWrite(adapter);
      const config = writes.find((w) => w[0] === 0x13 && w[4] === 0x10);
      expect(config).toBeDefined();
      expect(config![3]).toBe(0x02);
      expect(config![8]).toBe(config!.slice(0, 8).reduce((a, b) => a + b, 0) & 0xff);
    });

    it('sends the stone unit flag (0x08) while retaining the required 0x13 command', async () => {
      const adapter = makeAdapter();
      adapter.configure({ displayUnit: 'st' });
      const writes = await captureConfigWrite(adapter);
      const config = writes.find((w) => w[0] === 0x13 && w[4] === 0x10);
      expect(config).toBeDefined();
      expect(config![3]).toBe(0x08);
      expect(config![8]).toBe(config!.slice(0, 8).reduce((a, b) => a + b, 0) & 0xff);
    });

    it('honours the unit flag on the older-firmware unlock path too (#269)', async () => {
      // No AE00 (subscribe rejects) so onConnected sends the legacy unlocks.
      const adapter = makeAdapter();
      adapter.configure({ displayUnit: 'lbs' });
      const writes: number[][] = [];
      const ctx = {
        write: async (_uuid: string, data: Buffer | number[]) => {
          writes.push([...data]);
        },
        read: async () => Buffer.alloc(0),
        subscribe: async () => {
          throw new Error('no AE02');
        },
        profile: defaultProfile,
        deviceAddress: '',
        availableChars: new Set<string>(),
      } as unknown as ConnectionContext;
      await adapter.onConnected(ctx);
      const config = writes.find((w) => w[0] === 0x13 && w[4] === 0x10);
      expect(config).toBeDefined();
      expect(config![3]).toBe(0x02);
      expect(config![8]).toBe(config!.slice(0, 8).reduce((a, b) => a + b, 0) & 0xff);
    });

    it('sends the stone unit flag on the older-firmware unlock path', async () => {
      const adapter = makeAdapter();
      adapter.configure({ displayUnit: 'st' });
      const writes: number[][] = [];
      const ctx = {
        write: async (_uuid: string, data: Buffer | number[]) => {
          writes.push([...data]);
        },
        read: async () => Buffer.alloc(0),
        subscribe: async () => {
          throw new Error('no AE02');
        },
        profile: defaultProfile,
        deviceAddress: '',
        availableChars: new Set<string>(),
      } as unknown as ConnectionContext;
      await adapter.onConnected(ctx);
      const config = writes.find((w) => w[0] === 0x13 && w[4] === 0x10);
      expect(config).toBeDefined();
      expect(config![3]).toBe(0x08);
      expect(config![8]).toBe(config!.slice(0, 8).reduce((a, b) => a + b, 0) & 0xff);
      expect(writes.some((w) => w[0] === 0x13 && w[4] !== 0x10)).toBe(true);
    });

    it('carries the forced protocol byte into the older-firmware unlock config', async () => {
      // Same no-AE00 path, with qn_protocol_byte set. The unlock byte[2] must be
      // the forced value, and it must stay 0x00 when the override is unset.
      const build = async (opts?: { qnProtocolByte: number }): Promise<number[]> => {
        const adapter = makeAdapter();
        if (opts) adapter.configure(opts);
        const writes: number[][] = [];
        const ctx = {
          write: async (_uuid: string, data: Buffer | number[]) => {
            writes.push([...data]);
          },
          read: async () => Buffer.alloc(0),
          subscribe: async () => {
            throw new Error('no AE02');
          },
          profile: defaultProfile,
          deviceAddress: '',
          availableChars: new Set<string>(),
        } as unknown as ConnectionContext;
        await adapter.onConnected(ctx);
        return writes.find((w) => w[0] === 0x13 && w[4] === 0x10)!;
      };
      expect((await build({ qnProtocolByte: 0x15 }))[2]).toBe(0x15);
      expect((await build())[2]).toBe(0x00);
    });

    it('keeps the unlock at 0x00 when a 0x12 arrives during the AE02 subscribe and no override is set', async () => {
      vi.useFakeTimers();
      const adapter = makeAdapter();
      try {
        const writes: number[][] = [];
        let rejectSubscribe!: (e: Error) => void;
        const ctx = {
          write: async (_uuid: string, data: Buffer | number[]) => {
            writes.push([...data]);
          },
          read: async () => Buffer.alloc(0),
          subscribe: () =>
            new Promise<void>((_resolve, reject) => {
              rejectSubscribe = reject;
            }),
          profile: defaultProfile,
          deviceAddress: '',
          availableChars: new Set<string>(),
        } as unknown as ConnectionContext;
        const connected = adapter.onConnected(ctx);
        await vi.advanceTimersByTimeAsync(0);

        // The 0x12 lands while the AE02 subscribe is still in flight (the Linux
        // node-ble ordering) and seeds seenProtocolType with the scale's byte.
        const info = Buffer.alloc(11);
        info[0] = 0x12;
        info[2] = 0xab;
        info[10] = 0;
        adapter.parseNotification(info);

        writes.length = 0;
        rejectSubscribe(new Error('no AE02'));
        await connected;

        // The legacy unlock must not inherit 0xab from that timing.
        const config = writes.find((w) => w[0] === 0x13 && w[4] === 0x10);
        expect(config).toBeDefined();
        expect(config![2]).toBe(0x00);
      } finally {
        adapter.onSessionEnd!();
        vi.useRealTimers();
      }
    });

    it('reads a 14-byte frame in the ES-30M layout after a long 0x12 naming /10', () => {
      const adapter = makeAdapter();
      // Bit 0 of [10] clear: no long unit has sent that, the divisor /10 is the
      // vendor SDK's. The 14-byte shape picks the layout (D068).
      adapter.parseNotification(INFO_461_DIV10);

      const dataBuf = Buffer.alloc(14);
      dataBuf[0] = 0x10;
      dataBuf[1] = 0x0e;
      dataBuf[2] = 0xff;
      dataBuf[3] = 0x01;
      dataBuf[4] = 0x02; // stable (ES-30M)
      dataBuf.writeUInt16BE(750, 5); // 75.0 kg
      dataBuf.writeUInt16BE(500, 7); // R1
      dataBuf.writeUInt16BE(490, 9); // R2

      const reading = adapter.parseNotification(dataBuf);
      expect(reading).not.toBeNull();
      expect(reading!.weight).toBe(75);
      expect(reading!.impedance).toBe(500);
    });
  });

  // Each test opens with the synthetic long 0x12 naming /10 (INFO_461_DIV10,
  // bit 0 clear); the 14-byte shape picks the layout (D068).
  describe('ES-30M format parsing', () => {
    it('parses ES-30M stable frame (state=0x02) with impedance', () => {
      const adapter = makeAdapter();
      adapter.parseNotification(INFO_461_DIV10);

      // The #84 Renpho-app capture (Renpho.txt, 21:53:34.343):
      // 10 0E FF 01 02 02 58 01 FD 01 FB 00 33 A7. That unit's own 0x12 has
      // [10] 0x07, which names /100 (6.00 kg); /10 here is the synthetic 0x12's.
      const buf = Buffer.from([
        0x10, 0x0e, 0xff, 0x01, 0x02, 0x02, 0x58, 0x01, 0xfd, 0x01, 0xfb, 0x00, 0x33, 0xa7,
      ]);

      const reading = adapter.parseNotification(buf);
      expect(reading).not.toBeNull();
      expect(reading!.weight).toBe(60); // 0x0258 = 600 / 10
      expect(reading!.impedance).toBe(509); // R1 = 0x01FD
    });

    it('returns null for ES-30M measuring frame (state=0x00)', () => {
      const adapter = makeAdapter();
      adapter.parseNotification(INFO_461_DIV10);

      const buf = Buffer.alloc(14);
      buf[0] = 0x10;
      buf[1] = 0x0e;
      buf[2] = 0xff;
      buf[3] = 0x01;
      buf[4] = 0x00; // measuring
      buf.writeUInt16BE(560, 5);

      expect(adapter.parseNotification(buf)).toBeNull();
    });

    it('returns null for ES-30M stabilizing frame (state=0x01)', () => {
      const adapter = makeAdapter();
      adapter.parseNotification(INFO_461_DIV10);

      const buf = Buffer.alloc(14);
      buf[0] = 0x10;
      buf[1] = 0x0e;
      buf[2] = 0xff;
      buf[3] = 0x01;
      buf[4] = 0x01; // stabilizing (not final)
      buf.writeUInt16BE(580, 5);

      expect(adapter.parseNotification(buf)).toBeNull();
    });

    it('uses R2 when R1 is zero in ES-30M format', () => {
      const adapter = makeAdapter();
      adapter.parseNotification(INFO_461_DIV10);

      const buf = Buffer.alloc(14);
      buf[0] = 0x10;
      buf[1] = 0x0e;
      buf[2] = 0xff;
      buf[3] = 0x01;
      buf[4] = 0x02; // stable
      buf.writeUInt16BE(700, 5); // 70.0 kg
      buf.writeUInt16BE(0, 7); // R1 = 0
      buf.writeUInt16BE(480, 9); // R2 = 480

      const reading = adapter.parseNotification(buf);
      expect(reading).not.toBeNull();
      expect(reading!.weight).toBe(70);
      expect(reading!.impedance).toBe(480);
    });

    it('skips ES-30M stable frame with impedance=0 (waits for impedance)', () => {
      const adapter = makeAdapter();
      adapter.parseNotification(INFO_461_DIV10);

      // Stable frame (state=0x02) but R1=R2=0 (impedance not measured yet)
      const buf = Buffer.alloc(14);
      buf[0] = 0x10;
      buf[1] = 0x0e;
      buf[2] = 0xff;
      buf[3] = 0x01;
      buf[4] = 0x02; // stable
      buf.writeUInt16BE(600, 5); // 60.0 kg
      buf.writeUInt16BE(0, 7); // R1 = 0
      buf.writeUInt16BE(0, 9); // R2 = 0

      // Should return null because impedance isn't ready yet
      expect(adapter.parseNotification(buf)).toBeNull();

      // Next frame with impedance should be accepted
      buf.writeUInt16BE(509, 7); // R1 = 509
      buf.writeUInt16BE(507, 9); // R2 = 507
      const reading = adapter.parseNotification(buf);
      expect(reading).not.toBeNull();
      expect(reading!.weight).toBe(60);
      expect(reading!.impedance).toBe(509);
    });

    it('reads a 14-byte frame in the original layout when [4] is above 0x02', () => {
      const adapter = makeAdapter();
      // No 0x12: the shape alone decides, and [4] is the weight's low byte.
      const buf = Buffer.alloc(14);
      buf[0] = 0x10;
      buf[1] = 0x0e;
      buf[2] = 0x01;
      buf.writeUInt16BE(8000, 3); // old format: weight at [3-4], data[4] = low byte
      buf[5] = 1; // old format: stable
      buf.writeUInt16BE(500, 6); // R1
      buf.writeUInt16BE(490, 8); // R2

      const reading = adapter.parseNotification(buf);
      expect(reading).not.toBeNull();
      expect(reading!.weight).toBe(80); // 8000/100
      expect(reading!.impedance).toBe(500);
    });
  });

  describe('extended-dialect result frames (#235)', () => {
    // Real 20-byte extended scale-info frame from a reporter's GE CS 10 G capture (#235).
    // byte[1] == 0x14 (20) marks the long frame; length 20 sets the extended
    // dialect, which is what gates the 0xB4/0xB1 decode.
    const EXT_INFO = Buffer.from('1214ff4ec70e0007ff140f4200020503e06f2b37', 'hex');

    // Every frame below is real, from the three data-bearing connects in the
    // log attached to #235. The scale's display read 75.20 kg throughout.

    // Connect 1, 17:44:11. The 0xB4 carries 67.10 kg stamped 2026-08-13
    // 06:05:06 with an all-zero impedance body: a six-day-old history record.
    const B4_STALE_6_DAYS = Buffer.from(
      'b42c0401f01001121b1032361a000000000000000000000000000000000000000000000000000000000000a5',
      'hex',
    );
    // ...and the live 0xB1 from that same burst, 75.25 kg.
    const B1_LIVE_7525 = Buffer.from(
      'b12c030101651d030bbb09ac0a4f09790a4f09b3095a081b011601440bea091a0bb509a90a7d09480a090932',
      'hex',
    );
    // Connect 2, 18:03:10. No 0xB4 in this burst at all, only the live 0xB1.
    const B1_LIVE_7520 = Buffer.from(
      'b12c030101601dd20b7c0ab50b560a0c0ad608bd099f0828015a01530bfa092a0bc6099a0a6d093a0afe0890',
      'hex',
    );
    // Connect 3, 18:06:32. The 0xB4 decodes to a plausible 75.20 kg but is
    // stamped 18:03:34, which is connect 2's weigh-in, not this one.
    const B4_PREVIOUS_SESSION = Buffer.from(
      'b42c040101010176ac1832601dd20b7c0ab50b560a0c0ad608bd099f0828015a01530bfa092a0bc6099a0a42',
      'hex',
    );

    /** Scale-epoch (2000) seconds for a wall-clock instant. */
    const scaleSeconds = (iso: string): number =>
      Math.floor(new Date(iso).getTime() / 1000) - 946684800;

    /** Rewrite a 0xB4's timestamp and fix up the trailing sum. */
    function stampB4(frame: Buffer, seconds: number): Buffer {
      const out = Buffer.from(frame);
      out.writeUInt32LE(seconds, 7);
      let sum = 0;
      for (let i = 0; i < out.length - 1; i++) sum = (sum + out[i]) & 0xff;
      out[out.length - 1] = sum;
      return out;
    }

    /**
     * An adapter in the state a real session is in: connected (so the record
     * freshness is judged against this session's start, as in production) and
     * having seen the extended 0x12.
     */
    async function extendedAdapter() {
      const adapter = makeAdapter();
      await adapter.onConnected({
        write: async () => {},
        read: async () => Buffer.alloc(0),
        subscribe: async () => {},
        profile: defaultProfile(),
        deviceAddress: '',
        availableChars: new Set<string>(),
      } as unknown as ConnectionContext);
      expect(adapter.parseNotification(EXT_INFO)).toBeNull(); // sets isExtendedLongFrame
      return adapter;
    }

    /** Freeze the clock at connect 3, so record ages are the real ones. */
    async function atConnect3(fn: () => Promise<void>): Promise<void> {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-08-19T18:06:32.000Z'));
      try {
        await fn();
      } finally {
        vi.useRealTimers();
      }
    }

    it('takes the live weight from 0xB1, not the stale 0xB4 in the same burst', async () => {
      // The whole point: on this connect the 0xB4 says 67.10 kg from six days
      // ago. Publishing it would have written a wrong weight to Garmin.
      await atConnect3(async () => {
        const adapter = await extendedAdapter();
        expect(adapter.parseNotification(B4_STALE_6_DAYS)).toBeNull();
        expect(adapter.parseNotification(B4_STALE_6_DAYS)).toBeNull(); // repeat
        const reading = adapter.parseNotification(B1_LIVE_7525);
        expect(reading).not.toBeNull();
        expect(reading!.weight).toBe(75.25);
        // Impedance intentionally 0: raw sweep channels are not BIA-calibrated.
        expect(reading!.impedance).toBe(0);
      });
    });

    it('decodes the live 0xB1 when the scale sends no 0xB4 at all', async () => {
      await atConnect3(async () => {
        const adapter = await extendedAdapter();
        const reading = adapter.parseNotification(B1_LIVE_7520);
        expect(reading).not.toBeNull();
        expect(reading!.weight).toBe(75.2);
      });
    });

    it("rejects the previous session's 0xB4 even though its weight looks right", async () => {
      // 75.20 kg is the correct number, but the record is 178 seconds older
      // than this session: it describes the previous weigh-in, and accepting it
      // would republish an old measurement whenever the scale is quiet.
      await atConnect3(async () => {
        const adapter = await extendedAdapter();
        expect(adapter.parseNotification(B4_PREVIOUS_SESSION)).toBeNull();
      });
    });

    it('accepts a 0xB4 whose record belongs to this session', async () => {
      await atConnect3(async () => {
        const adapter = await extendedAdapter();
        const fresh = stampB4(B4_PREVIOUS_SESSION, scaleSeconds('2026-08-19T18:06:30.000Z'));
        const reading = adapter.parseNotification(fresh);
        expect(reading).not.toBeNull();
        expect(reading!.weight).toBe(75.2);
      });
    });

    it('emits the result exactly once across the repeated burst', async () => {
      await atConnect3(async () => {
        const adapter = await extendedAdapter();
        expect(adapter.parseNotification(B1_LIVE_7525)).not.toBeNull();
        // The rest of the burst (the 0xB1 03 02/03 records, a repeat 0xB1)
        // describes the same weigh-in and must not produce a second reading.
        expect(adapter.parseNotification(B1_LIVE_7525)).toBeNull();
        expect(adapter.parseNotification(B1_LIVE_7520)).toBeNull();
      });
    });

    it('rejects a result frame with a corrupted checksum', async () => {
      await atConnect3(async () => {
        const adapter = await extendedAdapter();
        const bad = Buffer.from(B1_LIVE_7525);
        bad[bad.length - 1] ^= 0xff; // break the trailing sum checksum
        expect(adapter.parseNotification(bad)).toBeNull();
      });
    });

    it('names the user slot of the result in its debug line (#501)', async () => {
      const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
      try {
        const results = () =>
          debug.mock.calls
            .map((c) => String(c[0]))
            .filter((l) => l.startsWith('QN: extended result'));
        await atConnect3(async () => {
          const adapter = await extendedAdapter();
          // [2] 03 is not a 0xB4 this dialect reads: dropped without a reading.
          expect(adapter.parseNotification(B4_501)).toBeNull();
          expect(adapter.parseNotification(B1_501)).toEqual({ weight: 77.95, impedance: 0 });
          const fresh = stampB4(B4_PREVIOUS_SESSION, scaleSeconds('2026-08-19T18:06:30.000Z'));
          expect((await extendedAdapter()).parseNotification(fresh)?.weight).toBe(75.2);
        });
        expect(results()).toEqual([
          'QN: extended result 0xb1 decoded 77.95kg, user slot 2 (no whole-body impedance, ' +
            'emitting weight-only) #235',
          'QN: extended result 0xb4 decoded 75.2kg, user slot 1 (no whole-body impedance, ' +
            'emitting weight-only) #235',
        ]);
      } finally {
        debug.mockRestore();
      }
    });

    it('reads a 0xB1 the scale sends in one part (#331)', async () => {
      const adapter = await extendedAdapter();
      expect(adapter.parseNotification(LIVE_CS10E_331)).toBeNull();
      expect(adapter.parseNotification(B1_CS10E_331)).toEqual({ weight: 93.15, impedance: 0 });
    });

    it("logs the scale's own results of a one-part 0xB1, and nothing of a split one (#331)", async () => {
      const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
      try {
        const lines = () => debug.mock.calls.map((c) => String(c[0]));
        const one = await extendedAdapter();
        expect(one.parseNotification(B1_CS10E_331)).toEqual({ weight: 93.15, impedance: 0 });
        const own = lines().filter((l) => l.startsWith('QN: extended result'));
        expect(own).toHaveLength(3);
        expect(own[1]).toMatch(
          /^QN: extended result, user slot 1, 93\.15 kg, body fat [\d.]+ %; measured Ohm: LH20 [\d.]+, .*T100 [\d.]+; corrected Ohm: LH20 [\d.]+, .*T100 [\d.]+ \(#331\)$/,
        );
        expect(own[2]).toMatch(
          /^QN: extended result composition: bmi [\d.]+, water .*, bodyShape \d+, heartRate \d+, handle \d+, bmiFine [\d.]+, biaType \d+ \(#331\)$/,
        );
        debug.mockClear();
        const split = await extendedAdapter();
        expect(split.parseNotification(B1_501)).toEqual({ weight: 77.95, impedance: 0 });
        expect(lines()).toContain(
          "QN: 0xb1 is not one 119-byte part ([2] 3, 45 bytes), the scale's own results in it are not read (#331)",
        );
        expect(lines().filter((l) => l.startsWith('QN: extended result,'))).toEqual([]);
        debug.mockClear();
        const wrongLength = await extendedAdapter();
        expect(wrongLength.parseNotification(B1_CS10E_NOT_ITS_LENGTH)).toEqual({
          weight: 93.15,
          impedance: 0,
        });
        expect(lines()).toContain(
          "QN: 119-byte 0xb1 fails its one-part checks ([1] 118, [3] 1, checksum ok), the scale's own results in it are not read (#331)",
        );
      } finally {
        debug.mockRestore();
      }
    });

    it('reads no weight from the 0xB1 parts after the first (#501)', async () => {
      const adapter = await extendedAdapter();
      expect(adapter.parseNotification(B1_501_PART2)).toBeNull();
      expect(adapter.parseNotification(B1_501_PART3)).toBeNull();
    });

    describe('the line for a 0xB1 part that comes without the first (#501)', () => {
      const HINT =
        'QN: 0xb1 part 2 of 3 arrived without part 1, which carries the weight. On an ESP32 ' +
        'proxy that is likely firmware that drops notifications of a burst: flash the current ' +
        'firmware, https://blescalesync.dev/guide/esp32-proxy#flashing-the-firmware (#501)';

      const withInfo = async (run: (lines: string[]) => Promise<void>): Promise<void> => {
        const lines: string[] = [];
        const info = vi.spyOn(bleLog, 'info').mockImplementation((m) => void lines.push(m));
        try {
          await run(lines);
        } finally {
          info.mockRestore();
        }
      };

      it('says so once when parts 2 and 3 arrive without part 1', async () => {
        await withInfo(async (lines) => {
          const adapter = await extendedAdapter();
          expect(adapter.parseNotification(B1_501_PART2)).toBeNull();
          expect(adapter.parseNotification(B1_501_PART3)).toBeNull();
          expect(lines).toEqual([HINT]);
        });
      });

      it('says nothing when part 1 comes first, parts 2 and 3 after it', async () => {
        await withInfo(async (lines) => {
          const adapter = await extendedAdapter();
          expect(adapter.parseNotification(B1_501)).toEqual({ weight: 77.95, impedance: 0 });
          expect(adapter.parseNotification(B1_501_PART2)).toBeNull();
          expect(adapter.parseNotification(B1_501_PART3)).toBeNull();
          expect(lines).toEqual([]);
        });
      });

      it('says nothing for a 0xB1 sent in one part', async () => {
        await withInfo(async (lines) => {
          const adapter = await extendedAdapter();
          expect(adapter.parseNotification(B1_CS10E_331)).toEqual({ weight: 93.15, impedance: 0 });
          expect(lines.filter((l) => l.includes('arrived without part 1'))).toEqual([]);
        });
      });

      it('says nothing for parts after a first part that read no weight', async () => {
        await withInfo(async (lines) => {
          const adapter = await extendedAdapter();
          expect(adapter.parseNotification(B1_501_NO_WEIGHT)).toBeNull();
          expect(adapter.parseNotification(B1_501_PART2)).toBeNull();
          expect(adapter.parseNotification(B1_501_PART3)).toBeNull();
          expect(lines).toEqual([]);
        });
      });

      it('ignores a part with a bad checksum', async () => {
        await withInfo(async (lines) => {
          const adapter = await extendedAdapter();
          const bad = Buffer.from(B1_501_PART2);
          bad[bad.length - 1] ^= 0xff;
          expect(adapter.parseNotification(bad)).toBeNull();
          expect(lines).toEqual([]);
          expect(adapter.parseNotification(B1_501_PART2)).toBeNull();
          expect(lines).toEqual([HINT]);
        });
      });

      it('says nothing for parts that follow a reading taken from another frame', async () => {
        await atConnect3(async () => {
          await withInfo(async (lines) => {
            const adapter = await extendedAdapter();
            const fresh = stampB4(B4_PREVIOUS_SESSION, scaleSeconds('2026-08-19T18:06:30.000Z'));
            expect(adapter.parseNotification(fresh)?.weight).toBe(75.2);
            expect(adapter.parseNotification(B1_501_PART2)).toBeNull();
            expect(adapter.parseNotification(B1_501_PART3)).toBeNull();
            expect(lines).toEqual([]);
          });
        });
      });

      it('says it again in the next session of the same adapter', async () => {
        await withInfo(async (lines) => {
          const adapter = await extendedAdapter();
          expect(adapter.parseNotification(B1_501_PART2)).toBeNull();
          expect(lines).toEqual([HINT]);
          adapter.onSessionStart();
          expect(adapter.parseNotification(EXT_INFO)).toBeNull();
          expect(adapter.parseNotification(B1_501_PART3)).toBeNull();
          expect(lines).toHaveLength(2);
          expect(lines[1]).toContain('part 3 of 3');
        });
      });
    });

    it('does not decode result frames on a non-extended dialect', async () => {
      await atConnect3(async () => {
        const adapter = makeAdapter(); // no extended 0x12 seen -> classic dialect
        // Same bytes, but the gate is closed, so it falls through to the ignore
        // branch and returns null rather than a spurious weight.
        expect(adapter.parseNotification(B1_LIVE_7525)).toBeNull();
      });
    });
  });

  describe('parseBroadcast()', () => {
    it('parses stable reading', () => {
      const adapter = makeAdapter();
      const reading = adapter.parseBroadcast(makeBroadcast(72.5, true));
      expect(reading).not.toBeNull();
      expect(reading!.weight).toBe(72.5);
      expect(reading!.impedance).toBe(0);
    });

    it('returns null for unstable reading', () => {
      const adapter = makeAdapter();
      expect(adapter.parseBroadcast(makeBroadcast(72.5, false))).toBeNull();
    });

    it('returns null for zero weight', () => {
      const adapter = makeAdapter();
      expect(adapter.parseBroadcast(makeBroadcast(0, true))).toBeNull();
    });

    it('returns null for too-short buffer', () => {
      const adapter = makeAdapter();
      expect(adapter.parseBroadcast(Buffer.alloc(10))).toBeNull();
    });

    it('returns null for wrong magic header', () => {
      const adapter = makeAdapter();
      const buf = makeBroadcast(70, true);
      buf[0] = 0x00;
      expect(adapter.parseBroadcast(buf)).toBeNull();
    });
  });

  // The transports ask this to choose between waiting for a broadcast and
  // connecting. Only AABB data is a broadcast; the #569 scale and the Physiq
  // of #463 advertise manufacturer data a QN session never reads a weight from.
  describe('isBroadcastFrame() (#569)', () => {
    const adapter = makeAdapter();

    it.each([
      ['a stable AABB frame', makeBroadcast(72.5, true), true],
      ['an unsettled AABB frame', makeBroadcast(72.5, false), true],
      ['an AABB frame of exactly 19 bytes', makeBroadcast(72.5, true).subarray(0, 19), true],
      ['an AABB frame one byte short', makeBroadcast(72.5, true).subarray(0, 18), false],
      ['the 17 bytes of the #569 scale', MSD_569, false],
      ['the 17 bytes of the CS10G of #501', ADVERT_501.manufacturerData.data, false],
      ['the Physiq advertisement of #463', ADVERT_1019.data, false],
      ['the magic header in the wrong order', Buffer.from('bbaa'.padEnd(46, '0'), 'hex'), false],
    ])('%s', (_label, data, expected) => {
      expect(adapter.isBroadcastFrame(data)).toBe(expected);
    });

    it('lets the named #569 advertisement connect instead of wait', () => {
      const named = { ...ADVERT_569, localName: 'QN-Scale' };
      expect(evaluateAdvertisement(adapter, named)).toEqual({ kind: 'gatt' });
    });

    it('keeps waiting on an unsettled AABB frame and completes a stable one', () => {
      const unsettled = evaluateAdvertisement(
        adapter,
        mockBroadcastDevice(makeBroadcast(72.5, false)),
      );
      expect(unsettled).toEqual({ kind: 'wait' });
      const stable = evaluateAdvertisement(adapter, mockBroadcastDevice(makeBroadcast(72.5, true)));
      expect(stable.kind).toBe('complete');
    });
  });

  describe('isComplete()', () => {
    it('returns true for GATT reading (weight > 10 and impedance > 200)', () => {
      const adapter = makeAdapter();
      expect(adapter.isComplete({ weight: 80, impedance: 500 })).toBe(true);
    });

    it('returns true for broadcast reading (weight > 0 and impedance = 0)', () => {
      const adapter = makeAdapter();
      expect(adapter.isComplete({ weight: 72.5, impedance: 0 })).toBe(true);
    });

    it('returns false for broadcast reading with zero weight', () => {
      const adapter = makeAdapter();
      expect(adapter.isComplete({ weight: 0, impedance: 0 })).toBe(false);
    });

    it('returns false when GATT weight <= 10', () => {
      const adapter = makeAdapter();
      expect(adapter.isComplete({ weight: 5, impedance: 500 })).toBe(false);
    });

    it('returns false when GATT impedance <= 200', () => {
      const adapter = makeAdapter();
      expect(adapter.isComplete({ weight: 80, impedance: 100 })).toBe(false);
    });
  });

  describe('computeMetrics()', () => {
    it('returns all BodyComposition fields (GATT with impedance)', () => {
      const adapter = makeAdapter();
      const profile = defaultProfile();
      const payload = adapter.computeMetrics({ weight: 80, impedance: 500 }, profile);

      expect(payload.weight).toBe(80);
      expect(payload.impedance).toBe(500);
      assertPayloadRanges(payload);
    });

    it('returns BodyComposition for broadcast reading (no impedance)', () => {
      const adapter = makeAdapter();
      const profile = defaultProfile();
      const payload = adapter.computeMetrics({ weight: 75, impedance: 0 }, profile);
      expect(payload.weight).toBe(75);
      expect(payload.impedance).toBe(0);
      assertPayloadRanges(payload);
    });

    it('returns payload even with zero weight (guarded by isComplete in practice)', () => {
      const adapter = makeAdapter();
      const profile = defaultProfile();
      const payload = adapter.computeMetrics({ weight: 0, impedance: 500 }, profile);
      expect(payload.weight).toBe(0);
    });

    it('uses Deurenberg fallback when impedance is 0 (broadcast mode)', () => {
      const adapter = makeAdapter();
      const profile = defaultProfile();
      const payload = adapter.computeMetrics({ weight: 80, impedance: 0 }, profile);

      expect(payload.weight).toBe(80);
      expect(payload.impedance).toBe(0);
      // Deurenberg formula produces a reasonable body fat estimate from BMI
      expect(payload.bodyFatPercent).toBeGreaterThan(5);
      expect(payload.bodyFatPercent).toBeLessThan(40);
      assertPayloadRanges(payload);
    });
  });
  // ── Tests to append inside the describe('QnScaleAdapter', () => { block ──

  describe('ES-26M long-frame variant', () => {
    /** Build an 18-byte 0x12 frame matching the ES-26M format. */
    function makeLongScaleInfo(): Buffer {
      // Real captured frame: 12 12 ff 0f ac 14 00 04 ff 0f 07 0a 00 00 05 9f 30 e9
      return Buffer.from([
        0x12, 0x12, 0xff, 0x0f, 0xac, 0x14, 0x00, 0x04, 0xff, 0x0f, 0x07, 0x0a, 0x00, 0x00, 0x05,
        0x9f, 0x30, 0xe9,
      ]);
    }

    /** Build an ES-30M-format 0x10 weight frame. */
    function makeWeightFrame(weightRaw: number, state: number, r1: number, r2: number): Buffer {
      const buf = Buffer.alloc(14);
      buf[0] = 0x10;
      buf[1] = 0x0e;
      buf[2] = 0xff;
      buf[3] = 0x01;
      buf[4] = state;
      buf.writeUInt16BE(weightRaw, 5);
      buf.writeUInt16BE(r1, 7);
      buf.writeUInt16BE(r2, 9);
      return buf;
    }

    it('18B 0x12 frame sets isLongFrameVariant, proto=0x00, and its own divisor (/100)', () => {
      const adapter = makeAdapter();
      const lines: string[] = [];
      const debug = vi.spyOn(bleLog, 'debug').mockImplementation((m) => void lines.push(m));
      try {
        expect(adapter.parseNotification(makeLongScaleInfo())).toBeNull(); // info frames return null
      } finally {
        debug.mockRestore();
      }
      // [10] 0x07, bit 0 set: /100 (D068).
      expect(lines).toContain('QN: scale info (18B, dialect=es26m), factor=100, proto=0x00');

      // rawWeight=9790 at /100 = 97.90 kg, in the band as it stands
      const weightBuf = makeWeightFrame(9790, 0x02, 501, 499);
      const reading = adapter.parseNotification(weightBuf);
      expect(reading).not.toBeNull();
      expect(reading!.weight).toBeCloseTo(97.9);
      expect(reading!.impedance).toBe(501);
    });

    it('classic 11B 0x12 frame still reads proto from data[2]', () => {
      const adapter = makeAdapter();
      const infoBuf = Buffer.alloc(11);
      infoBuf[0] = 0x12;
      infoBuf[2] = 0xab; // protocol type
      infoBuf[10] = 1; // weightScaleFactor = 100

      adapter.parseNotification(infoBuf);

      // Verify classic behavior: factor=100, weight at [3-4]
      const dataBuf = Buffer.alloc(10);
      dataBuf[0] = 0x10;
      dataBuf.writeUInt16BE(7500, 3); // 75.00 kg
      dataBuf[5] = 1; // stable
      dataBuf.writeUInt16BE(500, 6);
      dataBuf.writeUInt16BE(490, 8);

      const reading = adapter.parseNotification(dataBuf);
      expect(reading).not.toBeNull();
      expect(reading!.weight).toBe(75);
    });

    it('long-frame: barefoot reading with R1>0 returns impedance', () => {
      const adapter = makeAdapter();
      adapter.parseNotification(makeLongScaleInfo());

      // Actual captured ES-26M barefoot frame:
      // 10 0e ff 01 02 26 39 01 f5 01 f3 01 34 9e
      const buf = Buffer.from([
        0x10, 0x0e, 0xff, 0x01, 0x02, 0x26, 0x39, 0x01, 0xf5, 0x01, 0xf3, 0x01, 0x34, 0x9e,
      ]);

      const reading = adapter.parseNotification(buf);
      expect(reading).not.toBeNull();
      // 0x2639 = 9785 at the /100 bit 0 of its 0x12 [10] (0x07) names = 97.85
      expect(reading!.weight).toBeCloseTo(97.85);
      expect(reading!.impedance).toBe(501); // R1 = 0x01F5
    });

    it('long-frame: first stable R1=R2=0 is skipped (grace period)', () => {
      const adapter = makeAdapter();
      adapter.parseNotification(makeLongScaleInfo());

      // First stable frame with no impedance: should be skipped
      const buf = makeWeightFrame(9790, 0x02, 0, 0);
      expect(adapter.parseNotification(buf)).toBeNull();
    });

    it('long-frame: R1=R2=0 accepted after grace period (socks path)', () => {
      const adapter = makeAdapter();
      adapter.parseNotification(makeLongScaleInfo());

      const buf = makeWeightFrame(9790, 0x02, 0, 0);

      // First stable R1=R2=0, skipped, starts grace timer
      expect(adapter.parseNotification(buf)).toBeNull();

      // Simulate grace period elapsed by manipulating internal state.
      // Access private field for testing. The grace period is 1500ms.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (adapter as any).s.firstStableNoImpedanceAt = Date.now() - 2000;

      // Now it should be accepted
      const reading = adapter.parseNotification(buf);
      expect(reading).not.toBeNull();
      expect(reading!.weight).toBeCloseTo(97.9);
      expect(reading!.impedance).toBe(0);
    });

    it('long-frame: impedance frame within grace period supersedes', () => {
      const adapter = makeAdapter();
      adapter.parseNotification(makeLongScaleInfo());

      // First stable R1=R2=0, skipped
      const noImpBuf = makeWeightFrame(9790, 0x02, 0, 0);
      expect(adapter.parseNotification(noImpBuf)).toBeNull();

      // Impedance frame arrives within grace period: accepted immediately
      const impBuf = makeWeightFrame(9790, 0x02, 501, 499);
      const reading = adapter.parseNotification(impBuf);
      expect(reading).not.toBeNull();
      expect(reading!.weight).toBeCloseTo(97.9);
      expect(reading!.impedance).toBe(501);
    });

    it('without a 0x12: stable R1=R2=0 is always skipped, no grace period', () => {
      const adapter = makeAdapter();
      // No 0x12, so not the long-frame variant; a classic 0x12 would not read
      // this layout at all (D068). Raw 6000: 60.00 kg, 600 kg ruled out.
      const buf = makeWeightFrame(6000, 0x02, 0, 0);
      expect(adapter.parseNotification(buf)).toBeNull();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (adapter as any).s.firstStableNoImpedanceAt = Date.now() - 2000;
      expect(adapter.parseNotification(buf)).toBeNull();

      // Next frame with impedance should be accepted
      const impBuf = makeWeightFrame(6000, 0x02, 509, 507);
      const reading = adapter.parseNotification(impBuf);
      expect(reading).not.toBeNull();
      expect(reading!.weight).toBe(60);
      expect(reading!.impedance).toBe(509);
    });
  });
});

// D068: the divisor is bit 0 of the 0x12 flags byte [10], as the vendor's
// published SDK reads it. The frames are real (the maintainer's classic unit,
// #283, openScale #1239) or derived from them (DERIVED, guarded below).
describe('QN divisor, live layout and classic 0x23 (D068)', () => {
  /** A frame to feed, or a number of milliseconds to let pass. */
  type Step = Buffer | number;

  /**
   * One session in transport order, frames 100 ms apart unless a number says
   * otherwise. Collects every reading, every write and every debug line.
   */
  async function run(steps: Step[], now = '2026-10-19T10:00:00Z', adapter = makeAdapter()) {
    const readings: ScaleReading[] = [];
    const writes: number[][] = [];
    const lines: string[] = [];
    const debug = vi.spyOn(bleLog, 'debug').mockImplementation((m) => void lines.push(m));
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(now));
      const ctx = {
        write: async (_uuid: string, data: Buffer | number[]) => {
          writes.push([...data]);
        },
        read: async () => Buffer.alloc(0),
        subscribe: async () => {},
        profile: defaultProfile(),
        deviceAddress: '',
        availableChars: new Set<string>(),
      } as unknown as ConnectionContext;
      adapter.onSessionStart?.();
      await adapter.onConnected(ctx);
      for (const step of steps) {
        if (typeof step === 'number') {
          await vi.advanceTimersByTimeAsync(step);
          continue;
        }
        const reading = adapter.parseNotification(step);
        if (reading) readings.push(reading);
        await vi.advanceTimersByTimeAsync(100);
      }
      adapter.onSessionEnd?.();
      return { readings, writes, lines };
    } finally {
      vi.useRealTimers();
      debug.mockRestore();
    }
  }

  it.each(DERIVED)(
    'derives %s from a real frame, changing only the named bytes and the checksum',
    (_name, frame, source, changed) => {
      expect(frame).toHaveLength(source.length);
      expect(hasValidSumChecksum(source)).toBe(true);
      expect(hasValidSumChecksum(frame)).toBe(true);
      const differs = [...frame.keys()].filter((i) => frame[i] !== source[i]);
      const allowed = [...changed, frame.length - 1];
      expect(differs.every((i) => allowed.includes(i))).toBe(true);
      expect(changed.every((i) => differs.includes(i))).toBe(true);
    },
  );

  it("reads the maintainer's weigh-in at the /100 its 0x12 names", async () => {
    const { readings, lines } = await run([
      INFO_CLASSIC,
      READY_283,
      CONFIG_REQ_283,
      1000,
      STABLE_CLASSIC,
    ]);
    expect(lines).toContain('QN: scale info (17B, dialect=classic), factor=100, proto=0xff');
    expect(readings).toEqual([{ weight: 84.15, impedance: 510 }]);
  });

  // At the old /10 these left the band (84.50 read as 25.7 kg through the
  // ES-30M layout, which [4] 0x02 picked), were dropped as measuring frames
  // ([4] 0x00 or 0x01), or were exported ten times too heavy (20.00 -> 200 kg).
  it.each([
    ['84.50 kg ([4] 0x02)', INFO_CLASSIC, CLASSIC_8450, { weight: 84.5, impedance: 510 }],
    ['84.48 kg ([4] 0x00)', INFO_CLASSIC, CLASSIC_8448, { weight: 84.48, impedance: 510 }],
    ['84.49 kg ([4] 0x01)', INFO_CLASSIC, CLASSIC_8449, { weight: 84.49, impedance: 510 }],
    ['20.00 kg', INFO_CLASSIC, CLASSIC_2000, { weight: 20, impedance: 510 }],
    ['24.99 kg', INFO_CLASSIC, CLASSIC_2499, { weight: 24.99, impedance: 510 }],
    ['#283 at 61.44 kg ([4] 0x00)', INFO_283, LIVE_283_6144, { weight: 61.44, impedance: 502 }],
  ])('reads a classic weigh-in of %s at /100', async (_label, info, frame, want) => {
    const { readings } = await run([info, frame]);
    expect(readings).toEqual([want]);
  });

  // The live layout follows the frame's shape, not the divisor. A classic
  // 0x12 naming /10 used to send a frame with [4] 0x02 down the ES-30M
  // layout (25.7 kg); it reads 845.0 kg at /10, out of band, so /100 decides.
  it('reads a classic frame in the original layout after a 0x12 naming /10', async () => {
    const { readings } = await run([INFO_CLASSIC_DIV10, CLASSIC_8450]);
    expect(readings).toEqual([{ weight: 84.5, impedance: 510 }]);
  });

  it('never reads the ES-30M layout after a classic 0x12, a 14-byte frame included', async () => {
    // Synthetic: no capture has a 14-byte classic 0x10. The vendor's published
    // SDK reads one on classic scales in the original layout (a second weight
    // at [11..12]); [4] 0x02 is 84.50 kg's low byte here, not a state.
    const frame14 = Buffer.from([
      0x10, 0x0e, 0xff, 0x21, 0x02, 0x01, 0x01, 0xfe, 0x01, 0xfc, 0x00, 0x00, 0x00, 0x00,
    ]);
    const { readings } = await run([INFO_CLASSIC, frame14]);
    expect(readings).toEqual([{ weight: 84.5, impedance: 510 }]);
  });

  it('reads a VA frame in the ES-30M layout in a session without a 0x12 (#253)', async () => {
    const { readings } = await run([LIVE_253], '2026-07-10T13:28:40Z');
    expect(readings).toEqual([{ weight: 84.8, impedance: 501 }]);
  });

  // Classic scales do lose their 0x12 (#283's cold connection, #336); the
  // 11-byte frame keeps the original layout without it.
  it('reads a classic frame in the original layout in a session without a 0x12', async () => {
    const { readings } = await run([CLASSIC_8450]);
    expect(readings).toEqual([{ weight: 84.5, impedance: 510 }]);
  });

  // At the /10 the long 0x12 used to imply, 20.00 kg read as a certain 200 kg.
  it('reads a long-dialect weigh-in under 25 kg at the /100 its 0x12 names (#253)', async () => {
    const { readings } = await run([INFO_253, LIVE_253_2000], '2026-07-10T13:28:40Z');
    expect(readings).toEqual([{ weight: 20, impedance: 501 }]);
  });

  it('does not take a frame whose [1] is not its length for the ES-30M layout', async () => {
    const { readings } = await run([LIVE_253_NOT_ITS_LENGTH], '2026-07-10T13:28:40Z');
    expect(readings).toEqual([]);
  });

  // Through the long layout this record reads 112.65 kg stamped in 2027, so
  // no freshness check caught it and it went out as the session's weigh-in.
  it('does not read a classic 0x23 through the long layout, and says so (#283)', async () => {
    const { readings, lines } = await run([INFO_283, RECORD_283_131], '2026-07-19T04:37:40Z');
    expect(readings).toEqual([]);
    expect(lines).toContain(
      `QN: 0x23 on the classic dialect is not decoded (#461 S3), not read: [${[...RECORD_283_131]
        .map((b) => b.toString(16).padStart(2, '0'))
        .join(' ')}] (#463)`,
    );
  });

  // A session without a 0x12 used to take such a record as its weigh-in: the
  // stamp bound covered the long dialects only.
  it.each([
    [
      '#283 at 131.00 kg (derived)',
      RECORD_283_131,
      '2026-07-19T04:37:40Z',
      '112.65 kg at 2027-03-21T02:14:41.000Z, 21159421 s ahead',
    ],
    [
      '#461',
      RECORD_461,
      '2026-10-10T04:00:00Z',
      '71.65 kg at 2026-10-10T09:23:19.000Z, 19399 s ahead',
    ],
  ])(
    'does not read a record stamped ahead in a session without a 0x12: %s',
    async (_label, record, now, needle) => {
      const { readings, lines } = await run([record], now);
      expect(readings).toEqual([]);
      const line = lines.find((l) => l.startsWith('QN: 0x23 in a session without a scale-info'));
      expect(line ?? '(no line)').toContain(needle);
    },
  );

  it('keeps the re-query after a record stamped ahead in a session without a 0x12', async () => {
    const { writes } = await run([RECORD_461, 3000], '2026-10-10T04:00:00Z');
    expect(writes.filter((w) => w[0] === 0x22)).toHaveLength(1);
  });

  it('keeps the re-query after a classic 0x23 (#283)', async () => {
    const { writes } = await run([INFO_283, RECORD_283, 3000], '2026-07-19T04:37:40Z');
    expect(writes.filter((w) => w[0] === 0x22)).toHaveLength(1);
  });

  it.each([
    ["the maintainer's unit, [10] 0x03", INFO_CLASSIC, 100],
    ['#283, [10] 0x03', INFO_283, 100],
    ['openScale #1239, [10] 0x01', INFO_1239, 100],
    ['bit 0 clear, [10] 0x02 (derived)', INFO_CLASSIC_DIV10, 10],
    ['#461, 18 bytes, [10] 0x07', INFO_461, 100],
    ['an Arboleaf (#331), 19 bytes, [10] 0x0f', INFO_ARBOLEAF_331, 100],
    ['a GE CS 10 G (#235), 20 bytes, [10] 0x0f', INFO_GE_235, 100],
    ['a long 0x12 with bit 0 clear, [10] 0x06 (derived)', INFO_461_DIV10, 10],
  ])('logs the divisor of %s', (_label, info, factor) => {
    const lines: string[] = [];
    const debug = vi.spyOn(bleLog, 'debug').mockImplementation((m) => void lines.push(m));
    try {
      makeAdapter().parseNotification(info);
    } finally {
      debug.mockRestore();
    }
    const line = lines.find((l) => l.startsWith('QN: scale info'));
    expect(line ?? '(no line)').toContain(`factor=${factor},`);
  });
});

describe('AE02 dispatch (#75, #235)', () => {
  const AE02 = '0000ae0200001000800000805f9b34fb';
  const AE01 = '0000ae0100001000800000805f9b34fb';
  // Real AE00 challenge from the Arboleaf capture in #75.
  const challenge = Buffer.from('00664d6b485e50d84a9eb9405f9ef787f3', 'hex');

  /** Connect an adapter and capture every AE01 write. */
  async function connectCapturingAe01(
    adapter: QnScaleAdapter,
  ): Promise<{ writes: Buffer[]; flush: () => Promise<void> }> {
    const writes: Buffer[] = [];
    const ctx = {
      write: async (uuid: string, data: Buffer | number[]) => {
        if (uuid === AE01) writes.push(Buffer.from(data as number[]));
      },
      read: async () => Buffer.alloc(0),
      subscribe: async () => {},
      profile: defaultProfile,
      deviceAddress: '',
      availableChars: new Set<string>([AE01, AE02]),
    } as unknown as ConnectionContext;
    await adapter.onConnected(ctx);
    writes.length = 0; // drop the handshake init frame; only challenge traffic matters here
    return {
      writes,
      flush: async () => {
        await Promise.resolve();
        await Promise.resolve();
      },
    };
  }

  it('swallows the AE00 challenge instead of parsing it as a vendor frame', () => {
    const adapter = makeAdapter();
    const debugSpy = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});

    expect(adapter.parseCharNotification(AE02, challenge)).toBeNull();

    const logged = debugSpy.mock.calls.map((c) => String(c[0])).join(' | ');
    expect(logged).toContain('QN AE02 (17B)');
    expect(logged).toContain('AE00 challenge received');
    debugSpy.mockRestore();
  });

  it('reports the challenge once per session', () => {
    const adapter = makeAdapter();
    const debugSpy = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});

    adapter.parseCharNotification(AE02, challenge);
    adapter.parseCharNotification(AE02, challenge);

    const hits = debugSpy.mock.calls
      .map((c) => String(c[0]))
      .filter((m) => m.includes('AE00 challenge received'));
    expect(hits).toHaveLength(1);
    debugSpy.mockRestore();
  });

  // The gate itself: without this write the scale never sends a 0x10 frame.
  // The expected bytes are the JieLi RcspAuth response for this exact
  // challenge, computed by src/scales/qn-scale/jieli-auth.ts (verified in #235 against
  // ten captured pairs).
  it('answers the challenge on AE01 with the JieLi response frame', async () => {
    const adapter = makeAdapter();
    vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
    const { writes, flush } = await connectCapturingAe01(adapter);

    adapter.parseCharNotification(AE02, challenge);
    await flush();

    expect(writes).toHaveLength(1);
    const expected = jieliAuthResponseFrame(challenge);
    expect(writes[0].toString('hex')).toBe(expected.toString('hex'));
    expect(writes[0][0]).toBe(0x01);
    expect(writes[0]).toHaveLength(17);
    vi.restoreAllMocks();
  });

  it('stops answering (and warns) when the scale keeps re-challenging', async () => {
    const adapter = makeAdapter();
    vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
    const warnSpy = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
    const { writes, flush } = await connectCapturingAe01(adapter);

    for (let i = 0; i < 6; i++) {
      adapter.parseCharNotification(AE02, challenge);
      await flush();
    }

    expect(writes).toHaveLength(3);
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join(' | ')).toContain('re-issued the AE00');
    vi.restoreAllMocks();
  });

  it('still parses a real weight frame arriving on the notify characteristic', () => {
    const adapter = makeAdapter();
    const buf = Buffer.alloc(10);
    buf[0] = 0x10;
    buf[1] = 0x0a;
    buf[2] = 0x01;
    buf.writeUInt16BE(8000, 3);
    buf[5] = 1; // stable
    buf.writeUInt16BE(500, 6);
    buf.writeUInt16BE(500, 8);

    const reading = adapter.parseCharNotification('0000fff100001000800000805f9b34fb', buf);
    expect(reading?.weight).toBeGreaterThan(0);
  });

  it('does not swallow a non-challenge frame seen on AE02', () => {
    const adapter = makeAdapter();
    vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
    // 17 bytes but not the 0x00 header: must fall through to the normal parser.
    const notChallenge = Buffer.from('10664d6b485e50d84a9eb9405f9ef787f3', 'hex');
    // Falls through and is rejected by the vendor parser, not by the AE02 gate.
    expect(adapter.parseCharNotification(AE02, notChallenge)).toBeNull();
    vi.restoreAllMocks();
  });

  describe('onSessionEnd (#235)', () => {
    it('clears the fallback timer so it cannot fire against a dead session', async () => {
      vi.useFakeTimers();
      try {
        const adapter = makeAdapter();
        const writes: number[][] = [];
        const ctx = {
          write: async (_uuid: string, data: Buffer | number[]) => {
            writes.push([...data]);
          },
          read: async () => Buffer.alloc(0),
          subscribe: async () => {},
          profile: defaultProfile(),
          deviceAddress: '',
          availableChars: new Set<string>(),
        } as unknown as ConnectionContext;
        await adapter.onConnected(ctx);
        writes.length = 0;
        adapter.onSessionEnd!();
        // The 2s fallback handshake must not run after the session ended.
        await vi.advanceTimersByTimeAsync(5000);
        expect(writes).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('still delivers the 0x1F ack on FFE3 when the session ends before the FFF2 fallback runs', async () => {
      const adapter = makeAdapter();
      const writes: Array<{ uuid: string; data: number[] }> = [];
      const ctx = {
        // An FFE3-only scale: the FFF2 attempt rejects, the fallback must land on FFE3.
        write: async (uuid: string, data: Buffer | number[]) => {
          if (uuid === '0000fff200001000800000805f9b34fb') {
            throw new Error(`Characteristic ${uuid} not found`);
          }
          writes.push({ uuid, data: [...data] });
        },
        read: async () => Buffer.alloc(0),
        subscribe: async () => {},
        profile: defaultProfile(),
        deviceAddress: '',
        availableChars: new Set<string>(),
      } as unknown as ConnectionContext;
      await adapter.onConnected(ctx);
      writes.length = 0;

      const stable = Buffer.alloc(10);
      stable[0] = 0x10;
      stable[1] = 0x0a;
      stable[2] = 0x01;
      stable.writeUInt16BE(8000, 3);
      stable[5] = 1;
      stable.writeUInt16BE(550, 6);
      stable.writeUInt16BE(530, 8);

      // waitForReading's finishWith runs cleanup -> onSessionEnd synchronously
      // after parseNotification returns, before the rejected FFF2 write is observed.
      expect(adapter.parseNotification(stable)).not.toBeNull();
      adapter.onSessionEnd!();
      await new Promise<void>((resolve) => setImmediate(resolve));

      const ack = writes.find((w) => w.data[0] === 0x1f);
      expect(ack?.uuid).toBe('0000ffe300001000800000805f9b34fb');
      expect(ack?.data).toEqual([0x1f, 0x05, 0x00, 0x10, 0x34]);
    });
  });

  // ── GE CS 10 G "Fit Plus" extended long frame (#235) ────────────────────────
  describe('GE CS 10 G extended long frame (#235)', () => {
    /** Real 20-byte 0x12 from a GE CS 10 G "Fit Plus" (#235). */
    function makeExtendedScaleInfo(): Buffer {
      return Buffer.from([
        0x12, 0x14, 0xff, 0x4e, 0xc7, 0x0e, 0x00, 0x07, 0xff, 0x14, 0x0f, 0x42, 0x00, 0x08, 0x05,
        0x03, 0xe0, 0x6f, 0x2b, 0x3d,
      ]);
    }

    /** Real 18-byte 0x12 from a Renpho ES-26M (45e4d6e). */
    function makeEs26mScaleInfo(): Buffer {
      return Buffer.from([
        0x12, 0x12, 0xff, 0x0f, 0xac, 0x14, 0x00, 0x04, 0xff, 0x0f, 0x07, 0x0a, 0x00, 0x00, 0x05,
        0x9f, 0x30, 0xe9,
      ]);
    }

    /** A write with the (fake) wall-clock time it was issued at. */
    interface TimedWrite {
      at: number;
      data: number[];
    }

    interface HandshakeOptions {
      /** The 0x14 ready frame to feed. Defaults to the GE CS 10 G one (#235). */
      ready?: Buffer;
      /** The 0x21 config request to feed. Defaults to the GE CS 10 G one. */
      configReq?: Buffer;
      /** Filled with every write and its Date.now(), for timing assertions. */
      timed?: TimedWrite[];
    }

    /**
     * Drive the handshake from a 0x12 scale-info frame all the way to the 0x22
     * START, collecting every write. The 0x14 and 0x21 frames default to the
     * ones the GE CS 10 G actually sends (#235); pass a unit's own frames from
     * its capture through `opts`.
     */
    async function driveHandshake(
      adapter: QnScaleAdapter,
      info: Buffer,
      profile: UserProfile = defaultProfile(),
      opts: HandshakeOptions = {},
    ): Promise<number[][]> {
      vi.useFakeTimers();
      try {
        const writes: number[][] = [];
        const ctx = {
          write: async (_uuid: string, data: Buffer | number[]) => {
            writes.push([...data]);
            opts.timed?.push({ at: Date.now(), data: [...data] });
          },
          read: async () => Buffer.alloc(0),
          subscribe: async () => {},
          profile,
          deviceAddress: '',
          availableChars: new Set<string>(),
        } as unknown as ConnectionContext;
        // The session hook, then the connect hook: that is the order every
        // transport uses, and since #406 the per-session reset lives in the
        // first of the two rather than in onConnected, which runs after the
        // notify bindings are already live.
        adapter.onSessionStart?.();
        await adapter.onConnected(ctx);
        adapter.parseNotification(info);
        adapter.parseNotification(
          opts.ready ??
            Buffer.from([0x14, 0x0c, 0xff, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0xfd, 0x1f]),
        );
        adapter.parseNotification(
          opts.configReq ?? Buffer.from([0x21, 0x07, 0xff, 0x01, 0x61, 0x2c, 0xb5]),
        );
        await vi.advanceTimersByTimeAsync(2000);
        return writes;
      } finally {
        vi.useRealTimers();
      }
    }

    // #331: the Arboleaf vendor app sends two 0xA4 0x0F frames between START and
    // the first live 0x10 frame, and the reporter's HCI capture shows the app
    // going straight into a weight stream after them while this app goes silent.
    describe('0xA4 prelude (ble.qn_a4_prelude, #331)', () => {
      const A4_ONE = [
        0xa4, 0x0f, 0x01, 0x21, 0x0a, 0x48, 0x08, 0xf1, 0x0a, 0x33, 0x08, 0xda, 0x08, 0x80, 0xc7,
      ];
      const A4_TWO = [
        0xa4, 0x0f, 0x01, 0x22, 0x06, 0x78, 0x09, 0xf3, 0x07, 0xdb, 0x01, 0xc1, 0x01, 0xa5, 0x9a,
      ];

      it('sends nothing extra by default, so the rest of the QN family is untouched', async () => {
        const adapter = makeAdapter();
        const writes = await driveHandshake(adapter, makeExtendedScaleInfo());
        expect(writes.some((w) => w[0] === 0xa4)).toBe(false);
      });

      it('sends both frames after START when the flag is on', async () => {
        const adapter = makeAdapter();
        adapter.configure({ qnA4Prelude: true });
        const writes = await driveHandshake(adapter, makeExtendedScaleInfo());
        const startIdx = writes.findIndex((w) => w[0] === 0x22);
        const a4 = writes.filter((w) => w[0] === 0xa4);
        expect(a4).toEqual([A4_ONE, A4_TWO]);
        expect(writes.findIndex((w) => w[0] === 0xa4)).toBeGreaterThan(startIdx);
      });

      // Both Android captures of the Arboleaf app send the A4 frames only after
      // the two anchor A2s (#75, #331), so with both switches on that is the order.
      it('sends the A4 frames after the anchor pair on the 19-byte dialect', async () => {
        const adapter = makeAdapter();
        adapter.configure({ qnWeightAck: true, qnA4Prelude: true });
        const writes = await driveHandshake(
          adapter,
          ARBOLEAF_2A_INFO,
          defaultProfile({ lastKnownWeight: 74.05 }),
          arboleaf2a,
        );
        const startIdx = writes.findIndex((w) => w[0] === 0x22);
        const anchor = [0xa2, 0x06, 0x01, 0x1c, 0xed, 0xb2];
        expect(writes.slice(startIdx + 1)).toEqual([anchor, anchor, A4_ONE, A4_TWO]);
      });

      it('sends the A4 frames straight after START when the anchor is not on', async () => {
        const adapter = makeAdapter();
        adapter.configure({ qnA4Prelude: true });
        const writes = await driveHandshake(
          adapter,
          ARBOLEAF_2A_INFO,
          defaultProfile({ lastKnownWeight: 74.05 }),
          arboleaf2a,
        );
        const startIdx = writes.findIndex((w) => w[0] === 0x22);
        expect(writes.slice(startIdx + 1)).toEqual([A4_ONE, A4_TWO]);
      });

      it('keeps the extended order, A4 frames before the trigger burst', async () => {
        const adapter = makeAdapter();
        adapter.configure({ qnA4Prelude: true });
        const writes = await driveHandshake(adapter, makeExtendedScaleInfo());
        const startIdx = writes.findIndex((w) => w[0] === 0x22);
        // No anchor in the profile: the capture's own 77.15 kg.
        const trigger = [0xa2, 0x06, 0x01, 0x1e, 0x23, 0xea];
        expect(writes.slice(startIdx + 1)).toEqual([A4_ONE, A4_TWO, trigger, trigger]);
      });

      // Both frames are replayed verbatim, so the checksum is the only thing
      // proving they were transcribed correctly from the capture.
      it('carries the checksums from the capture, which are the byte sum', () => {
        for (const frame of [A4_ONE, A4_TWO]) {
          const body = frame.slice(0, -1);
          const sum = body.reduce((a, b) => a + b, 0) & 0xff;
          expect(frame[frame.length - 1]).toBe(sum);
        }
      });
    });

    it('20B 0x12 frame echoes the protocol type into the 0x13 config', async () => {
      const adapter = makeAdapter();
      const writes = await driveHandshake(adapter, makeExtendedScaleInfo());
      const config = writes.find((w) => w[0] === 0x13 && w[4] === 0x10);
      expect(config).toEqual([0x13, 0x09, 0xff, 0x01, 0x10, 0x00, 0x00, 0x00, 0x2c]);
    });

    // `a0 0d 04 <mask> ..`, sent on 0x21 since openScale's port and read as a
    // "history response", is the user-delete command in the vendor's published
    // SDK, and the scales answer it as a successful delete (#461 `a1 06 04 fc 01
    // a8`). No dialect gets it by default any more; the A00D profile frame and
    // START still follow the 0x21.
    describe('A00D user-delete frame (#461)', () => {
      /** Real 0x12 frames from the logs, one per dialect. */
      const DIALECT_INFO: [string, Buffer][] = [
        // #283, classic (17 bytes, `[1]` 0x11)
        [
          'classic',
          Buffer.from([
            0x12, 0x11, 0xff, 0xd3, 0x60, 0x18, 0x00, 0x01, 0xfb, 0x0a, 0x03, 0x19, 0x00, 0x04,
            0x05, 0x07, 0x9f,
          ]),
        ],
        // #461 Physiq, es26m (18 bytes)
        [
          'es26m 18-byte',
          Buffer.from([
            0x12, 0x12, 0xff, 0x01, 0x00, 0x00, 0x00, 0x00, 0x02, 0x13, 0x07, 0x16, 0x00, 0x00,
            0x05, 0x9f, 0x32, 0x2c,
          ]),
        ],
        ['extended 20-byte', makeExtendedScaleInfo()],
      ];

      it.each(DIALECT_INFO)('sends none on the %s dialect by default', async (_name, info) => {
        const adapter = makeAdapter();
        const writes = await driveHandshake(adapter, info);
        expect(writes.some((w) => w[0] === 0xa0 && w[2] === 0x04)).toBe(false);
        // The rest of the 0x21 answer is unchanged.
        expect(writes.some((w) => w[0] === 0xa0 && w[2] === 0x02)).toBe(true);
        expect(writes.some((w) => w[0] === 0x22)).toBe(true);
      });

      it('sends none on the no-0x12 fallback handshake either', async () => {
        vi.useFakeTimers();
        try {
          const adapter = makeAdapter();
          const writes: number[][] = [];
          const ctx = {
            write: async (_uuid: string, data: Buffer | number[]) => {
              writes.push([...data]);
            },
            read: async () => Buffer.alloc(0),
            subscribe: async () => {},
            profile: defaultProfile(),
            deviceAddress: '',
            availableChars: new Set<string>(),
          } as unknown as ConnectionContext;
          adapter.onSessionStart?.();
          await adapter.onConnected(ctx);
          await vi.advanceTimersByTimeAsync(6000);
          expect(writes.some((w) => w[0] === 0x22)).toBe(true);
          expect(writes.some((w) => w[0] === 0xa0 && w[2] === 0x04)).toBe(false);
        } finally {
          vi.useRealTimers();
        }
      });

      it('keeps the profile frame 200 ms after the 0x21, where it was', async () => {
        const adapter = makeAdapter();
        const timed: TimedWrite[] = [];
        await driveHandshake(adapter, makeExtendedScaleInfo(), defaultProfile(), { timed });
        const start = timed[0].at;
        const profile = timed.find((w) => w.data[0] === 0xa0 && w.data[2] === 0x02);
        expect(profile!.at - start).toBe(200);
      });

      it('warns when ble.qn_report_byte opts back in', () => {
        const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
        try {
          makeAdapter().configure({ qnReportByte: 0xfc });
          expect(warn).toHaveBeenCalledWith(expect.stringContaining('deletes the user slots'));
          warn.mockClear();
          makeAdapter().configure({});
          expect(warn).not.toHaveBeenCalled();
        } finally {
          warn.mockRestore();
        }
      });
    });

    it('applies ble.qn_report_byte to the A00D payload byte and recomputes the checksum', async () => {
      // 0xFC is the value both vendor-app captures send in this position.
      const adapter = makeAdapter();
      adapter.configure({ qnReportByte: 0xfc });
      const writes = await driveHandshake(adapter, makeExtendedScaleInfo());
      const msg1 = writes.find((w) => w[0] === 0xa0 && w[2] === 0x04);
      expect(msg1![3]).toBe(0xfc);
      expect(msg1![12]).toBe(msg1!.slice(0, 12).reduce((a, b) => a + b, 0) & 0xff);
    });

    it('leaves the second A00D frame alone when the report byte is overridden', async () => {
      // Only byte[3] of the 0x04 frame is in question. The 0x02 frame is a
      // separate command and must not move with it.
      const adapter = makeAdapter();
      adapter.configure({ qnReportByte: 0xfc });
      const writes = await driveHandshake(adapter, makeExtendedScaleInfo());
      const msg2 = writes.find((w) => w[0] === 0xa0 && w[2] === 0x02);
      expect(msg2).toEqual([
        0xa0, 0x0d, 0x02, 0x01, 0x00, 0x08, 0x00, 0x21, 0x06, 0xb8, 0x04, 0x02, 0x9d,
      ]);
    });

    it('20B 0x12 frame makes the 0x22 START byte identical to the vendor app', async () => {
      const adapter = makeAdapter();
      const writes = await driveHandshake(adapter, makeExtendedScaleInfo());
      const start = writes.find((w) => w[0] === 0x22);
      expect(start).toEqual([0x22, 0x06, 0xff, 0x00, 0x03, 0x2a]);
    });

    it('20B 0x12 frame echoes the protocol type into the 0x20 time sync', async () => {
      const adapter = makeAdapter();
      const writes = await driveHandshake(adapter, makeExtendedScaleInfo());
      const timeSync = writes.find((w) => w[0] === 0x20);
      expect(timeSync).toBeDefined();
      expect(timeSync![2]).toBe(0xff);
      // The four time bytes are wall-clock dependent; the checksum is not.
      expect(timeSync![7]).toBe(timeSync!.slice(0, 7).reduce((a, b) => a + b, 0) & 0xff);
    });

    // Hardware regression guard for 45e4d6e: on the 18-byte ES-26M frame,
    // echoing data[2] made the scale reject every command. It must stay 0x00.
    it('18B 0x12 frame still sends proto 0x00 (ES-26M hardware guard)', async () => {
      const adapter = makeAdapter();
      const writes = await driveHandshake(adapter, makeEs26mScaleInfo());
      const config = writes.find((w) => w[0] === 0x13 && w[4] === 0x10);
      expect(config).toEqual([0x13, 0x09, 0x00, 0x01, 0x10, 0x00, 0x00, 0x00, 0x2d]);
      const start = writes.find((w) => w[0] === 0x22);
      expect(start).toEqual([0x22, 0x06, 0x00, 0x00, 0x03, 0x2b]);
    });

    /** Real 19-byte 0x12 from an Arboleaf, posted in #75 by a reporter. */
    function makeArboleafScaleInfo(): Buffer {
      return Buffer.from([
        0x12, 0x13, 0xff, 0x54, 0x0b, 0x04, 0x00, 0x07, 0xff, 0x15, 0x0f, 0x27, 0x00, 0x02, 0x05,
        0x03, 0xe0, 0x6f, 0x31,
      ]);
    }

    // The same Arboleaf unit, from a reporter's Android btsnoop of a
    // complete vendor-app weigh-in posted in #331 on 2026-09-29. Byte for byte
    // from the capture; [13] changes between sessions of this one unit.
    const ARBOLEAF_2A_INFO = Buffer.from([
      0x12, 0x13, 0xff, 0x54, 0x0b, 0x04, 0x00, 0x07, 0xff, 0x15, 0x0f, 0x27, 0x00, 0x0c, 0x05,
      0x03, 0xe0, 0x6f, 0x3b,
    ]);
    const ARBOLEAF_2A_READY = Buffer.from([
      0x14, 0x0b, 0xff, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x20,
    ]);
    const ARBOLEAF_2A_CONFIG_REQ = Buffer.from([0x21, 0x05, 0xff, 0x01, 0x26]);
    /** First live 0x10 of that capture: 0x1dc4 at [5..6] = 76.20 kg. */
    const ARBOLEAF_2A_LIVE = Buffer.from([
      0x10, 0x14, 0x01, 0x00, 0x11, 0x1d, 0xc4, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x17,
    ]);
    const GE_LIVE = LIVE_GE_235;
    const arboleaf2a: HandshakeOptions = {
      ready: ARBOLEAF_2A_READY,
      configReq: ARBOLEAF_2A_CONFIG_REQ,
    };

    it('19B 0x12 frame echoes the protocol type (Arboleaf, #75/#331)', async () => {
      // Two reporters get the whole handshake acknowledged on 0x00 and then
      // silence, and every captured 0x12 in this family carries 0xff at [2].
      const adapter = makeAdapter();
      const writes = await driveHandshake(adapter, makeArboleafScaleInfo());
      const config = writes.find((w) => w[0] === 0x13 && w[4] === 0x10);
      expect(config![2]).toBe(0xff);
      expect(writes.find((w) => w[0] === 0x22)![2]).toBe(0xff);
    });

    it('leaves the next connection alone when a session produced no weight', async () => {
      // A scale on the wrong protocol byte acknowledges the whole handshake and
      // stays silent, which is exactly what a scale nobody is standing on does.
      // Nothing may be inferred from silence: these scales keep advertising
      // after a weigh-in, so the routine reconnect that follows one is silent
      // too, and reacting to it would break the next real weigh-in (#75).
      const adapter = makeAdapter();
      await driveHandshake(adapter, makeArboleafScaleInfo());
      adapter.onSessionEnd!();
      const second = await driveHandshake(adapter, makeArboleafScaleInfo());
      expect(second.find((w) => w[0] === 0x13 && w[4] === 0x10)![2]).toBe(0xff);
    });

    it('lets ble.qn_protocol_byte override the length-based default', async () => {
      const adapter = makeAdapter();
      adapter.configure({ qnProtocolByte: 0x00 });
      const writes = await driveHandshake(adapter, makeArboleafScaleInfo());
      expect(writes.find((w) => w[0] === 0x13 && w[4] === 0x10)![2]).toBe(0x00);
      expect(writes.find((w) => w[0] === 0x22)![2]).toBe(0x00);
    });

    it('applies the override to the 18-byte dialect too', async () => {
      // The only vendor-app capture of this length drives the scale on 0xff,
      // so an 18-byte owner who gets nothing has somewhere to go.
      const adapter = makeAdapter();
      adapter.configure({ qnProtocolByte: 0xff });
      const writes = await driveHandshake(adapter, makeEs26mScaleInfo());
      expect(writes.find((w) => w[0] === 0x13 && w[4] === 0x10)![2]).toBe(0xff);
    });

    it('returns to the length-based default when the override is removed', async () => {
      const adapter = makeAdapter();
      adapter.configure({ qnProtocolByte: 0x00 });
      adapter.configure({});
      const writes = await driveHandshake(adapter, makeArboleafScaleInfo());
      expect(writes.find((w) => w[0] === 0x13 && w[4] === 0x10)![2]).toBe(0xff);
    });

    it('applies the override to the classic dialect', async () => {
      // A classic-dialect scale whose firmware wants a different byte than its
      // 0x12 reports had no working override before: the classic branch read
      // data[2] unconditionally.
      const adapter = makeAdapter();
      adapter.configure({ qnProtocolByte: 0x15 });
      const info = Buffer.alloc(11);
      info[0] = 0x12;
      info[2] = 0xab;
      info[10] = 1;
      const writes = await driveHandshake(adapter, info);
      expect(writes.find((w) => w[0] === 0x13 && w[4] === 0x10)![2]).toBe(0x15);
      expect(writes.find((w) => w[0] === 0x22)![2]).toBe(0x15);
    });

    it('opens with the override before 0x12 and keeps it through the no-0x12 fallback', async () => {
      // Proxy transports can lose the 0x12 scale-info frame entirely. The
      // session must then still open the unlock config with the forced byte and
      // run the fallback handshake on it, not on the 0x00/0xff guesses.
      const adapter = makeAdapter();
      adapter.configure({ qnProtocolByte: 0x15 });
      vi.useFakeTimers();
      try {
        const writes: number[][] = [];
        const ctx = {
          write: async (_uuid: string, data: Buffer | number[]) => {
            writes.push([...data]);
          },
          read: async () => Buffer.alloc(0),
          subscribe: async () => {},
          profile: defaultProfile(),
          deviceAddress: '',
          availableChars: new Set<string>(),
        } as unknown as ConnectionContext;
        adapter.onSessionStart?.();
        await adapter.onConnected(ctx);

        // A 0x14 ready frame arriving before the 2 s fallback drives handleReady
        // off the onConnected seed, so the 0x20 it emits pins that seed rather
        // than the fallback's own protocol assignment.
        adapter.parseNotification(Buffer.from([0x14, 0x0b, 0x15, 0, 0, 0, 0, 0, 0, 0, 0x34]));
        await vi.advanceTimersByTimeAsync(0);
        expect(writes.find((w) => w[0] === 0x20)![2]).toBe(0x15);

        await vi.advanceTimersByTimeAsync(4000);
        const configs = writes.filter((w) => w[0] === 0x13 && w[4] === 0x10);
        expect(configs.length).toBeGreaterThan(0);
        for (const c of configs) expect(c[2]).toBe(0x15);
        expect(writes.find((w) => w[0] === 0x22)![2]).toBe(0x15);
      } finally {
        vi.useRealTimers();
      }
    });

    it('classic 11B 0x12 frame is unaffected by the extended-dialect rule', async () => {
      const adapter = makeAdapter();
      const info = Buffer.alloc(11);
      info[0] = 0x12;
      info[2] = 0xab;
      info[10] = 1;
      const writes = await driveHandshake(adapter, info);
      const config = writes.find((w) => w[0] === 0x13 && w[4] === 0x10);
      expect(config).toBeDefined();
      expect(config![2]).toBe(0xab);
    });

    // #235: after START the GE CS 10 G stays silent until the vendor app writes
    // this frame twice. hedoric's retest on the proto fix proved every other
    // command already matches the app byte for byte.
    it('sends the measurement trigger twice after START on the extended dialect', async () => {
      const adapter = makeAdapter();
      const writes = await driveHandshake(adapter, makeExtendedScaleInfo());
      const startIndex = writes.findIndex((w) => w[0] === 0x22);
      expect(startIndex).toBeGreaterThanOrEqual(0);
      const after = writes.slice(startIndex + 1);
      const triggers = after.filter((w) => w[0] === 0xa2);
      expect(triggers).toHaveLength(2);
      for (const t of triggers) {
        // No anchor in the profile: the capture's own 77.15 kg is the fallback.
        expect(t).toEqual([0xa2, 0x06, 0x01, 0x1e, 0x23, 0xea]);
        // Self-consistent QN frame: checksum is the low byte of the sum.
        expect(t[5]).toBe(t.slice(0, 5).reduce((a, b) => a + b, 0) & 0xff);
      }
    });

    // #75: payload [3..4] is kg*100 big-endian and the scale gates the weigh-in
    // on it, so a household member who is not near the captured 77.15 kg gets a
    // clean handshake and then silence. The anchor has to come from config.
    it('encodes the profile weight anchor into the measurement trigger', async () => {
      const adapter = makeAdapter();
      const writes = await driveHandshake(
        adapter,
        makeExtendedScaleInfo(),
        defaultProfile({ lastKnownWeight: 65 }),
      );
      const startIndex = writes.findIndex((w) => w[0] === 0x22);
      const triggers = writes.slice(startIndex + 1).filter((w) => w[0] === 0xa2);
      expect(triggers).toHaveLength(2);
      for (const t of triggers) {
        // 6500 = 0x1964
        expect(t).toEqual([0xa2, 0x06, 0x01, 0x19, 0x64, 0x26]);
        expect(t[5]).toBe(t.slice(0, 5).reduce((a, b) => a + b, 0) & 0xff);
      }
    });

    // One reading of the vendor-app capture answers every live 0x10 with that
    // frame's own weight bytes: `11 1e be` -> `a2 06 01 1e be 85`. The frames
    // here are SYNTHETIC 14-byte ones with the weight at [3..4]; the real GE live
    // frame is 20 bytes with the weight at [5..6], is not echoed at all, and is
    // covered by the 20-byte tests below (#331).
    it('echoes each live weight frame back as an A2 on the extended dialect', async () => {
      const adapter = makeAdapter();
      const writes: number[][] = [];
      const ctx = {
        write: async (_uuid: string, data: Buffer | number[]) => {
          writes.push([...data]);
        },
        read: async () => Buffer.alloc(0),
        subscribe: async () => {},
        profile: defaultProfile(),
        deviceAddress: '',
        availableChars: new Set<string>(),
      } as unknown as ConnectionContext;
      await adapter.onConnected(ctx);
      adapter.parseNotification(makeExtendedScaleInfo());
      writes.length = 0;

      // Settling frame, then the same weight settled. Both are acknowledged:
      // the scale streams the unstable ones while it decides whether to finish.
      const frame = (raw: number, stable: boolean): Buffer => {
        const b = Buffer.alloc(14);
        b[0] = 0x10;
        b[1] = 0x0e;
        b[2] = 0xff;
        b.writeUInt16BE(raw, 3);
        b[5] = stable ? 1 : 0;
        return b;
      };
      adapter.parseNotification(frame(0x1ebe, false));
      adapter.parseNotification(frame(0x1ec3, false));
      await Promise.resolve();

      const acks = writes.filter((w) => w[0] === 0xa2);
      expect(acks).toEqual([
        [0xa2, 0x06, 0x01, 0x1e, 0xbe, 0x85],
        [0xa2, 0x06, 0x01, 0x1e, 0xc3, 0x8a],
      ]);
    });

    // #75: an es26m Arboleaf completes the whole handshake and then streams
    // nothing. The echo is the remaining difference from the vendor app, so it
    // gets the same kind of opt-in knob as qn_protocol_byte and qn_report_byte
    // rather than a blind default change on a dialect no capture covers.
    // #331/#75: with the flag off, the ready-time A2 keeps openScale's bytes,
    // which decode as ~128 kg under the weight reading. That is deliberate:
    // every QN scale in the registry reads with them today.
    it('keeps openScale placeholder bytes in the ready-time A2 by default', async () => {
      const adapter = makeAdapter();
      const writes = await driveHandshake(
        adapter,
        makeEs26mScaleInfo(),
        defaultProfile({ lastKnownWeight: 76 }),
      );
      const startIndex = writes.findIndex((w) => w[0] === 0x22);
      const beforeStart = writes.slice(0, startIndex).filter((w) => w[0] === 0xa2);
      expect(beforeStart).toHaveLength(1);
      expect(beforeStart[0][3]).toBe(0x32);
      expect(beforeStart[0][4]).toBe(30); // defaultProfile age
    });

    // The add-on defaults to a 40 to 150 kg range, whose span locates nobody and
    // is rejected as a hint, so a reporter can enable the setting, change
    // nothing else, and silently get the same 77.15 kg that was already
    // failing. That would be a false negative on the experiment (#331).
    it('warns when it falls back to the capture weight instead of a configured one', async () => {
      const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      try {
        const adapter = makeAdapter();
        adapter.configure({ qnWeightAck: true });
        await driveHandshake(adapter, makeEs26mScaleInfo(), defaultProfile());
        const msg = warn.mock.calls.flat().join(' ');
        expect(msg).toContain('no usable weight anchor');
        expect(msg).toContain('weight_range');
      } finally {
        warn.mockRestore();
      }
    });

    it('stays quiet about the anchor when config supplies one', async () => {
      const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      try {
        const adapter = makeAdapter();
        adapter.configure({ qnWeightAck: true });
        await driveHandshake(
          adapter,
          makeEs26mScaleInfo(),
          defaultProfile({ lastKnownWeight: 76 }),
        );
        expect(warn.mock.calls.flat().join(' ')).not.toContain('no usable weight anchor');
      } finally {
        warn.mockRestore();
      }
    });

    // #331, #75: two Android btsnoops of the Arboleaf app completing a weigh-in
    // on one unit, a month apart, both send the anchor twice AFTER START and
    // never before it. The 2026-09-29 one, with its timestamps:
    //
    //   APP    22 06 ff 00 03 2a    START
    //   APP    a2 06 01 1c ed b2    +75.0 ms, 0x1ced = 74.05 kg
    //   SCALE  a3 04 01 a8          +62.2 ms, the ack to that A2
    //   APP    a2 06 01 1c ed b2    +9.0 ms, identical
    //   SCALE  10 14 01 00 11 ...   +22.2 ms, the first live frame
    //
    // The position these tests used to pin, one A2 immediately before START,
    // came from a single iOS transcript without timestamps whose order is in
    // doubt. Replaying it from v1.28.0 never produced a weight on either
    // reporter's unit.
    const ANCHOR_2A = [0xa2, 0x06, 0x01, 0x1c, 0xed, 0xb2];
    const START_FF = [0x22, 0x06, 0xff, 0x00, 0x03, 0x2a];

    it('sends the anchor twice after START on the 19-byte dialect, as the Arboleaf app does', async () => {
      const adapter = makeAdapter();
      adapter.configure({ qnWeightAck: true });
      const timed: TimedWrite[] = [];
      const writes = await driveHandshake(
        adapter,
        ARBOLEAF_2A_INFO,
        defaultProfile({ lastKnownWeight: 74.05 }),
        { ...arboleaf2a, timed },
      );
      const startIndex = writes.findIndex((w) => w[0] === 0x22);
      expect(writes[startIndex]).toEqual(START_FF);
      // Exactly the two captured frames follow START, with nothing between.
      expect(writes.slice(startIndex + 1)).toEqual([ANCHOR_2A, ANCHOR_2A]);
      // The capture's 75 ms before the first copy, and at least the trigger gap
      // between the copies, so the second reaches the scale after its ack.
      expect(timed[startIndex + 1].at - timed[startIndex].at).toBeGreaterThanOrEqual(75);
      expect(timed[startIndex + 2].at - timed[startIndex + 1].at).toBeGreaterThanOrEqual(150);
      // No A2 at all before START, as in the capture (#331, D033).
      const beforeStart = writes.slice(0, startIndex).filter((w) => w[0] === 0xa2);
      expect(beforeStart).toEqual([]);
      const a00d2 = writes.findIndex((w) => w[0] === 0xa0 && w[2] === 0x02);
      expect(a00d2).toBeGreaterThanOrEqual(0);
      expect(writes.slice(a00d2, startIndex).filter((w) => w[0] === 0xa2)).toEqual([]);
      expect(writes[startIndex - 1][0]).not.toBe(0xa2);
    });

    /** openScale's constant A00D #2 (age 33, 1720 mm), which every other path sends. */
    const OPENSCALE_PROFILE = [
      0xa0, 0x0d, 0x02, 0x01, 0x00, 0x08, 0x00, 0x21, 0x06, 0xb8, 0x04, 0x02, 0x9d,
    ];
    /** The profile frame of capture 2a, with the app user's configured age and height. */
    const PROFILE_2A = [
      0xa0, 0x0d, 0x02, 0x01, 0x03, 0xe8, 0x00, 0x33, 0x07, 0x1c, 0x04, 0x02, 0xf7,
    ];

    // #331: with qn_weight_ack on the 19-byte dialect, the A00D, START and A2
    // frames from the first A00D through the second anchor match what the
    // capture shows the app writing, given the same profile and report byte.
    // The harness feeds 0x12, 0x14 and 0x21 back to back, so AE01 and 0x13
    // writes interleave; only the FFF2 frames the capture lists are compared.
    it('sends capture 2a from the first A00D frame on, given the same profile', async () => {
      const adapter = makeAdapter();
      adapter.configure({ qnWeightAck: true, qnReportByte: 0xfe });
      const writes = await driveHandshake(
        adapter,
        ARBOLEAF_2A_INFO,
        defaultProfile({ age: 51, height: 182, lastKnownWeight: 74.05 }),
        arboleaf2a,
      );
      const first = writes.findIndex((w) => w[0] === 0xa0);
      const sequence = writes
        .slice(first)
        .filter((w) => w[0] === 0xa0 || w[0] === 0x22 || w[0] === 0xa2);
      expect(sequence).toEqual([
        [0xa0, 0x0d, 0x04, 0xfe, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xaf],
        PROFILE_2A,
        START_FF,
        ANCHOR_2A,
        ANCHOR_2A,
      ]);
    });

    it("sends the first user's sex in the profile frame (#331)", async () => {
      const adapter = makeAdapter();
      adapter.configure({ qnWeightAck: true, qnReportByte: 0xfe });
      const writes = await driveHandshake(
        adapter,
        ARBOLEAF_2A_INFO,
        defaultProfile({ age: 51, height: 182, gender: 'female', lastKnownWeight: 74.05 }),
        arboleaf2a,
      );
      const female = [...PROFILE_2A];
      female[6] = 0x01;
      female[12] = (female[12] + 1) & 0xff;
      expect(writes.filter((w) => w[0] === 0xa0 && w[2] === 0x02)).toEqual([female]);
    });

    it.each([
      ['18-byte es26m', () => makeEs26mScaleInfo()],
      ['20-byte extended', () => makeExtendedScaleInfo()],
      [
        '11-byte classic',
        () => {
          const info = Buffer.alloc(11);
          info[0] = 0x12;
          info[2] = 0xab;
          info[10] = 1;
          return info;
        },
      ],
    ])('keeps openScale profile frame on the %s dialect with the ack on', async (_name, info) => {
      const adapter = makeAdapter();
      adapter.configure({ qnWeightAck: true });
      const writes = await driveHandshake(adapter, info(), defaultProfile({ lastKnownWeight: 76 }));
      expect(writes.filter((w) => w[0] === 0xa0 && w[2] === 0x02)).toEqual([OPENSCALE_PROFILE]);
    });

    /** Feed frames with time in between; `advance` runs the fake clock after the frame. */
    async function driveSteps(
      adapter: QnScaleAdapter,
      profile: UserProfile,
      steps: Array<{ frame?: Buffer; advance: number }>,
    ): Promise<number[][]> {
      vi.useFakeTimers();
      try {
        const writes: number[][] = [];
        const ctx = {
          write: async (_uuid: string, data: Buffer | number[]) => {
            writes.push([...data]);
          },
          read: async () => Buffer.alloc(0),
          subscribe: async () => {},
          profile,
          deviceAddress: '',
          availableChars: new Set<string>(),
        } as unknown as ConnectionContext;
        adapter.onSessionStart?.();
        await adapter.onConnected(ctx);
        for (const step of steps) {
          if (step.frame) adapter.parseNotification(step.frame);
          await vi.advanceTimersByTimeAsync(step.advance);
        }
        return writes;
      } finally {
        vi.useRealTimers();
      }
    }

    const preStartA2 = (writes: number[][]): number[][] => {
      const startIndex = writes.findIndex((w) => w[0] === 0x22);
      return writes.slice(0, startIndex).filter((w) => w[0] === 0xa2);
    };

    // A session whose 0x12 is lost runs the fallback handshake with openScale's
    // frames. A 19-byte 0x12 that shows up after its ready step must not switch
    // the profile frame alone, or the scale gets half of each sequence.
    it('keeps both openScale frames when the 19-byte 0x12 arrives after a fallback ready', async () => {
      const adapter = makeAdapter();
      adapter.configure({ qnWeightAck: true });
      const writes = await driveSteps(adapter, defaultProfile({ age: 51, height: 182 }), [
        { advance: 2701 },
        { frame: ARBOLEAF_2A_INFO, advance: 3000 },
      ]);
      expect(writes.filter((w) => w[0] === 0xa0 && w[2] === 0x02)).toEqual([OPENSCALE_PROFILE]);
      expect(preStartA2(writes)).toEqual([[0xa2, 0x06, 0x01, 0x32, 0x33, 0x0e]]);
    });

    // Same rule the other way round: a 0x21 ahead of the 0x14 decides first.
    it('takes both frames from one decision when 0x21 comes before 0x14', async () => {
      const adapter = makeAdapter();
      adapter.configure({ qnWeightAck: true });
      const writes = await driveSteps(adapter, defaultProfile({ age: 51, height: 182 }), [
        { frame: ARBOLEAF_2A_INFO, advance: 0 },
        { frame: ARBOLEAF_2A_CONFIG_REQ, advance: 300 },
        { frame: ARBOLEAF_2A_READY, advance: 2000 },
      ]);
      expect(writes.filter((w) => w[0] === 0xa0 && w[2] === 0x02)).toEqual([PROFILE_2A]);
      expect(preStartA2(writes)).toEqual([]);
    });

    // The classic branch accepts any length when [1] is not the frame length,
    // so a 19-byte classic frame must not pass for the Arboleaf dialect.
    // Synthetic, like the other classic frames in this file: no classic
    // capture exists.
    it('keeps openScale frames for a 19-byte classic 0x12', async () => {
      const info = Buffer.alloc(19);
      info[0] = 0x12;
      info[2] = 0xab;
      info[10] = 1;
      const adapter = makeAdapter();
      adapter.configure({ qnWeightAck: true });
      const writes = await driveHandshake(adapter, info, defaultProfile({ age: 51, height: 182 }));
      expect(writes.filter((w) => w[0] === 0xa0 && w[2] === 0x02)).toEqual([OPENSCALE_PROFILE]);
      expect(preStartA2(writes)).toHaveLength(1);
    });

    it('keeps openScale profile frame and ready-time A2 on the 19-byte dialect without the ack', async () => {
      const adapter = makeAdapter();
      const writes = await driveHandshake(
        adapter,
        ARBOLEAF_2A_INFO,
        defaultProfile({ age: 51, height: 182 }),
        arboleaf2a,
      );
      expect(writes.filter((w) => w[0] === 0xa0 && w[2] === 0x02)).toEqual([OPENSCALE_PROFILE]);
      const startIndex = writes.findIndex((w) => w[0] === 0x22);
      expect(writes.slice(0, startIndex).filter((w) => w[0] === 0xa2)).toEqual([
        [0xa2, 0x06, 0x01, 0x32, 0x33, 0x0e],
      ]);
    });

    // #463: the profile frame carries the user key the vendor app registered the
    // slot with. The Physiq refuses openScale's key 8 and accepts the Feelfit
    // app's 1000. Its own 0x12, 0x14 and 0x21 below are from the public #461
    // log; the profile is a neutral one (capture 2a's), so the frame the option
    // sends can be compared with PROFILE_2A.
    describe('ble.qn_user_key (#463)', () => {
      const physiq: HandshakeOptions = { ready: READY_461, configReq: CONFIG_REQ_461 };
      const profileFrames = (writes: number[][]): number[][] =>
        writes.filter((w) => w[0] === 0xa0 && w[2] === 0x02);
      /** The writes without 0x20, whose timestamp follows the wall clock. */
      const timeless = (writes: number[][]): number[][] => writes.filter((w) => w[0] !== 0x20);
      /** Accepted, `a1 06 02 01 01 ab`, from the #213 and #253 logs. */
      const ACCEPTED = Buffer.from([0xa1, 0x06, 0x02, 0x01, 0x01, 0xab]);
      /** Refused, `a1 06 02 01 00 aa`, from the #461 log. */
      const REFUSED = Buffer.from([0xa1, 0x06, 0x02, 0x01, 0x00, 0xaa]);

      it('sends the vendor profile frame on the 18-byte dialect, without the ready-time A2', async () => {
        const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
        try {
          const adapter = makeAdapter();
          adapter.configure({ qnUserKey: 1000 });
          const writes = await driveHandshake(
            adapter,
            INFO_461,
            defaultProfile({ age: 51, height: 182 }),
            physiq,
          );
          expect(profileFrames(writes)).toEqual([PROFILE_2A]);
          // No A2 anywhere: none before START, and no anchor after it without
          // qn_weight_ack.
          expect(writes.filter((w) => w[0] === 0xa2)).toEqual([]);
          // The ES-26M hardware guard still holds: proto 0x00 on 0x13 and 0x22.
          expect(writes.find((w) => w[0] === 0x13 && w[4] === 0x10)![2]).toBe(0x00);
          expect(writes.find((w) => w[0] === 0x22)).toEqual([0x22, 0x06, 0x00, 0x00, 0x03, 0x2b]);
          const lines = debug.mock.calls.map((c) => String(c[0]));
          expect(lines).toContain(
            'QN: no A2 before START on the 18-byte dialect, as the vendor app (ble.qn_user_key, #463)',
          );
          expect(lines).toContain(
            'QN: A00D profile frame with key 1000, age 51, height 1820 mm, sex male, athlete no ' +
              '(ble.qn_user_key, 18-byte dialect, #463)',
          );
        } finally {
          debug.mockRestore();
        }
      });

      it('sends the athlete algorithm on the 18-byte dialect for an adult athlete only', async () => {
        const adult = makeAdapter();
        adult.configure({ qnUserKey: 1000 });
        const adultWrites = await driveHandshake(
          adult,
          INFO_461,
          defaultProfile({ age: 51, height: 182, isAthlete: true }),
          physiq,
        );
        const athlete = [...PROFILE_2A];
        athlete[10] = 0x0e;
        athlete[12] = (athlete[12] + 10) & 0xff;
        expect(profileFrames(adultWrites)).toEqual([athlete]);

        // The vendor's published SDK sets the athlete step only above 17 years.
        const young = makeAdapter();
        young.configure({ qnUserKey: 1000 });
        const youngWrites = await driveHandshake(
          young,
          INFO_461,
          defaultProfile({ age: 17, height: 182, isAthlete: true }),
          physiq,
        );
        expect(profileFrames(youngWrites)[0][10]).toBe(0x04);
      });

      it('takes the key from the option on the 19-byte dialect and keeps 04 for an athlete', async () => {
        const adapter = makeAdapter();
        adapter.configure({ qnWeightAck: true, qnUserKey: 1234 });
        const writes = await driveHandshake(
          adapter,
          ARBOLEAF_2A_INFO,
          defaultProfile({ age: 51, height: 182, isAthlete: true, lastKnownWeight: 74.05 }),
          arboleaf2a,
        );
        const expected = [...PROFILE_2A];
        expected[4] = 0x04;
        expected[5] = 0xd2;
        expected[12] = expected.slice(0, 12).reduce((a, b) => a + b, 0) & 0xff;
        expect(profileFrames(writes)).toEqual([expected]);
        // The rest of the qn_weight_ack sequence is unchanged.
        const startIndex = writes.findIndex((w) => w[0] === 0x22);
        expect(preStartA2(writes)).toEqual([]);
        expect(writes.slice(startIndex + 1)).toEqual([ANCHOR_2A, ANCHOR_2A]);
      });

      it('sends the vendor profile frame on the 19-byte dialect without qn_weight_ack', async () => {
        const adapter = makeAdapter();
        adapter.configure({ qnUserKey: 1000 });
        const writes = await driveHandshake(
          adapter,
          ARBOLEAF_2A_INFO,
          defaultProfile({ age: 51, height: 182, lastKnownWeight: 74.05 }),
          arboleaf2a,
        );
        expect(profileFrames(writes)).toEqual([PROFILE_2A]);
        // Neither the ready-time A2 nor the anchor pair after START.
        expect(writes.filter((w) => w[0] === 0xa2)).toEqual([]);
      });

      // #501, D119: a configured height with a fraction goes out in whole
      // centimetres on every path that sends the vendor profile frame, as the
      // vendor apps do. 182.4 cm is the 182 cm of PROFILE_2A.
      it.each([
        ['18-byte, ble.qn_user_key', INFO_461, physiq, { qnUserKey: 1000 }],
        ['19-byte, ble.qn_user_key', ARBOLEAF_2A_INFO, arboleaf2a, { qnUserKey: 1000 }],
        ['19-byte, ble.qn_weight_ack', ARBOLEAF_2A_INFO, arboleaf2a, { qnWeightAck: true }],
      ] as const)(
        'sends a height with a fraction in whole centimetres on the %s path',
        async (_name, info, opts, config) => {
          const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
          try {
            const adapter = makeAdapter();
            adapter.configure(config);
            const writes = await driveHandshake(
              adapter,
              info,
              defaultProfile({ age: 51, height: 182.4, lastKnownWeight: 74.05 }),
              opts,
            );
            expect(profileFrames(writes)).toEqual([PROFILE_2A]);
            const lines = debug.mock.calls.map((c) => String(c[0]));
            expect(
              lines.filter(
                (l) => l.startsWith('QN: A00D profile frame') && /height 1820 mm,/.test(l),
              ),
            ).toHaveLength(1);
          } finally {
            debug.mockRestore();
          }
        },
      );

      it.each([
        ['18-byte #461', INFO_461],
        ['18-byte ES-26M', makeEs26mScaleInfo()],
      ])("keeps openScale's frames on the %s dialect without the option", async (_name, info) => {
        for (const qnWeightAck of [undefined, true]) {
          const adapter = makeAdapter();
          adapter.configure({ qnWeightAck });
          const writes = await driveHandshake(
            adapter,
            info,
            defaultProfile({ age: 51, height: 182, lastKnownWeight: 76 }),
            physiq,
          );
          expect(profileFrames(writes)).toEqual([OPENSCALE_PROFILE]);
          expect(preStartA2(writes)).toEqual([[0xa2, 0x06, 0x01, 0x32, 0x33, 0x0e]]);
        }
      });

      it('changes nothing on the 17-byte classic dialect (#283)', async () => {
        const info = INFO_283;
        const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
        try {
          const profile = defaultProfile({ age: 51, height: 182, lastKnownWeight: 76 });
          const plain = await driveHandshake(makeAdapter(), info, profile);
          const keyed = makeAdapter();
          keyed.configure({ qnUserKey: 1000 });
          const writes = await driveHandshake(keyed, info, profile);
          expect(timeless(writes)).toEqual(timeless(plain));
          expect(profileFrames(writes)).toEqual([OPENSCALE_PROFILE]);
          const notUsed = debug.mock.calls.filter((c) =>
            String(c[0]).includes('ble.qn_user_key is not used on this dialect'),
          );
          expect(notUsed).toHaveLength(1);
        } finally {
          debug.mockRestore();
        }
      });

      describe('ble.qn_algorithm (#331)', () => {
        // A made-up profile, so the lines below name nobody's.
        const p170 = (extra: Partial<UserProfile> = {}): UserProfile =>
          defaultProfile({ age: 30, height: 170, lastKnownWeight: 74.05, ...extra });

        it('sends it on the 19-byte dialect with qn_weight_ack alone', async () => {
          const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
          try {
            const adapter = makeAdapter();
            adapter.configure({ qnWeightAck: true, qnAlgorithm: 7 });
            const writes = await driveHandshake(adapter, ARBOLEAF_2A_INFO, p170(), arboleaf2a);
            expect(profileFrames(writes)).toEqual([
              buildUserProfileFrame(30, 170, 'male', { algorithm: 7 }),
            ]);
            expect(debug.mock.calls.map((c) => String(c[0]))).toContain(
              'QN: A00D profile frame with age 30, height 1700 mm, sex male, algorithm 7 ' +
                '(ble.qn_weight_ack, 19-byte dialect, #331)',
            );
          } finally {
            debug.mockRestore();
          }
        });

        it('replaces the athlete step on the 18-byte dialect', async () => {
          const adapter = makeAdapter();
          adapter.configure({ qnUserKey: 1000, qnAlgorithm: 4 });
          const writes = await driveHandshake(adapter, INFO_461, p170({ isAthlete: true }), physiq);
          // 04, not the athlete's 0e.
          expect(profileFrames(writes)).toEqual([buildUserProfileFrame(30, 170, 'male')]);
        });

        it("is not sent with openScale's profile frame, and the log says so", async () => {
          const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
          try {
            const adapter = makeAdapter();
            adapter.configure({ qnAlgorithm: 7 });
            const writes = await driveHandshake(adapter, INFO_461, p170(), physiq);
            expect(profileFrames(writes)).toEqual([OPENSCALE_PROFILE]);
            const lines = debug.mock.calls.map((c) => String(c[0]));
            expect(lines).toContain(
              "QN: ble.qn_algorithm 7 is not sent: this session sends openScale's profile " +
                'frame, which keeps its own algorithm byte (#331)',
            );
          } finally {
            debug.mockRestore();
          }
        });

        it.each([
          [{ qnAlgorithm: 7 }, 1],
          [{ qnAlgorithm: 7, qnUserKey: 1000 }, 0],
          [{ qnAlgorithm: 7, qnWeightAck: true }, 0],
          [{ qnAlgorithm: 7, qnWeightAck: false }, 1],
          [{ qnUserKey: 1000 }, 0],
        ])('warns at configure() when it can never be sent: %o', (opts, count) => {
          const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
          try {
            makeAdapter().configure(opts);
            const lines = warn.mock.calls
              .map((c) => String(c[0]))
              .filter((l) => l.startsWith('QN: ble.qn_algorithm is set'));
            expect(lines).toHaveLength(count);
            if (count) {
              expect(lines[0]).toBe(
                'QN: ble.qn_algorithm is set (7) but never sent: only the vendor-app profile ' +
                  'frame carries it, which needs ble.qn_user_key (on the 19-byte dialect ' +
                  'ble.qn_weight_ack: true also sends it) (#331).',
              );
            }
          } finally {
            warn.mockRestore();
          }
        });
      });

      // #501: the CS10G app sends the profile frame with key 1000 on this
      // dialect, no A2 at ready time, and its 0x22 and A2 only after the
      // scale's answer to the profile frame.
      describe('on the 20-byte extended dialect (#501)', () => {
        const P180 = defaultProfile({ age: 40, height: 180, lastKnownWeight: 78 });
        // 7800 = 0x1e78.
        const ANCHOR_78 = [0xa2, 0x06, 0x01, 0x1e, 0x78, 0x3f];
        const START = [0x22, 0x06, 0xff, 0x00, 0x03, 0x2a];

        /** Every write with its time in ms from the connect, after each step's frame and advance. */
        async function driveTimed(
          adapter: QnScaleAdapter,
          steps: Array<{ frame?: Buffer; advance: number }>,
          profile: UserProfile = P180,
        ): Promise<{ at: number; data: number[] }[]> {
          vi.useFakeTimers();
          try {
            const t0 = Date.now();
            const writes: { at: number; data: number[] }[] = [];
            const ctx = {
              write: async (_uuid: string, data: Buffer | number[]) => {
                writes.push({ at: Date.now() - t0, data: [...data] });
              },
              read: async () => Buffer.alloc(0),
              subscribe: async () => {},
              profile,
              deviceAddress: '',
              availableChars: new Set<string>(),
            } as unknown as ConnectionContext;
            adapter.onSessionStart?.();
            await adapter.onConnected(ctx);
            for (const step of steps) {
              if (step.frame) adapter.parseNotification(step.frame);
              await vi.advanceTimersByTimeAsync(step.advance);
            }
            return writes;
          } finally {
            vi.useRealTimers();
          }
        }

        const HANDSHAKE_501 = [
          { frame: INFO_501, advance: 300 },
          { frame: READY_501, advance: 300 },
          { frame: CONFIG_REQ_501, advance: 500 },
        ];
        const fff2 = (w: { data: number[] }[]) =>
          w.map((x) => x.data).filter((d) => d[0] !== 0x20 && d[0] !== 0xfe && d[0] !== 0x02);

        it('sends the vendor profile frame without the ready-time A2', async () => {
          const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
          try {
            const adapter = makeAdapter();
            adapter.configure({ qnUserKey: 1000 });
            const writes = await driveTimed(adapter, [
              ...HANDSHAKE_501,
              { frame: REFUSED_501, advance: 500 },
            ]);
            const visit = buildUserProfileFrame(40, 180, 'male', { key: 1000 });
            expect(profileFrames(writes.map((w) => w.data))).toEqual([visit]);
            expect(fff2(writes).filter((d) => d[0] !== 0x01)).toEqual([
              [0x13, 0x09, 0xff, 0x01, 0x10, 0x00, 0x00, 0x00, 0x2c],
              visit,
              START,
              ANCHOR_78,
              ANCHOR_78,
            ]);
            const lines = debug.mock.calls.map((c) => String(c[0]));
            expect(lines).toContain(
              'QN: no A2 before START on the 20-byte dialect, as the vendor app ' +
                '(ble.qn_user_key, #463)',
            );
            expect(lines).toContain(
              'QN: A00D profile frame with key 1000, age 40, height 1800 mm, sex male, athlete ' +
                'no (ble.qn_user_key, 20-byte dialect, #463)',
            );
            expect(lines.filter((l) => l.includes('is not used on this dialect'))).toEqual([]);
          } finally {
            debug.mockRestore();
          }
        });

        // #501, D119: 180.4 cm goes out as 1800 mm, the whole-cm height the app sends.
        it('sends a height with a fraction in whole centimetres', async () => {
          const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
          try {
            const adapter = makeAdapter();
            adapter.configure({ qnUserKey: 1000 });
            const writes = await driveTimed(
              adapter,
              [...HANDSHAKE_501, { frame: REFUSED_501, advance: 500 }],
              defaultProfile({ age: 40, height: 180.4, lastKnownWeight: 78 }),
            );
            const [visit] = profileFrames(writes.map((w) => w.data));
            expect([visit[8], visit[9]]).toEqual([0x07, 0x08]);
            expect(visit).toEqual(buildUserProfileFrame(40, 180, 'male', { key: 1000 }));
            expect(
              debug.mock.calls
                .map((c) => String(c[0]))
                .filter(
                  (l) => l.startsWith('QN: A00D profile frame') && l.includes('height 1800 mm,'),
                ),
            ).toHaveLength(1);
          } finally {
            debug.mockRestore();
          }
        });

        it("sends START and the anchor pair on the scale's answer, not before", async () => {
          const adapter = makeAdapter();
          adapter.configure({ qnUserKey: 1000 });
          const writes = await driveTimed(adapter, [
            ...HANDSHAKE_501,
            { frame: REFUSED_501, advance: 500 },
          ]);
          const visitAt = writes.find((w) => w.data[0] === 0xa0)!.at;
          const answerAt = 1100;
          // Nothing between the profile frame and the answer, 800 ms later.
          expect(writes.filter((w) => w.at > visitAt && w.at < answerAt)).toEqual([]);
          const after = writes.filter((w) => w.at >= answerAt);
          expect(after).toEqual([
            { at: answerAt, data: START },
            { at: answerAt, data: ANCHOR_78 },
            { at: answerAt + 150, data: ANCHOR_78 },
          ]);
        });

        it('sends them VISIT_ANSWER_TIMEOUT_MS after the profile frame without an answer', async () => {
          const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
          try {
            const adapter = makeAdapter();
            adapter.configure({ qnUserKey: 1000 });
            const writes = await driveTimed(adapter, [...HANDSHAKE_501, { advance: 1500 }]);
            const visitAt = writes.find((w) => w.data[0] === 0xa0)!.at;
            expect(writes.filter((w) => w.at > visitAt)).toEqual([
              { at: visitAt + 1000, data: START },
              { at: visitAt + 1000, data: ANCHOR_78 },
              { at: visitAt + 1150, data: ANCHOR_78 },
            ]);
            expect(debug.mock.calls.map((c) => String(c[0]))).toContain(
              'QN: no answer to the profile frame within 1000 ms, sending START and the weight ' +
                'anchor anyway (ble.qn_user_key, #501)',
            );
          } finally {
            debug.mockRestore();
          }
        });

        it('drops the ready-time anchor of qn_weight_ack and keeps the pair after START', async () => {
          const adapter = makeAdapter();
          adapter.configure({ qnUserKey: 1000, qnWeightAck: true });
          const writes = (
            await driveTimed(adapter, [...HANDSHAKE_501, { frame: REFUSED_501, advance: 500 }])
          ).map((w) => w.data);
          expect(preStartA2(writes)).toEqual([]);
          const startIndex = writes.findIndex((w) => w[0] === 0x22);
          expect(writes.slice(startIndex + 1)).toEqual([ANCHOR_78, ANCHOR_78]);
        });

        // The wait for the answer spans a whole second, so a session that ends
        // and reconnects inside it must not get this one's START or anchor.
        it('does not hand a reconnected session the START held for the answer', async () => {
          const adapter = makeAdapter();
          adapter.configure({ qnUserKey: 1000 });
          const makeCtx = (sink: number[][]): ConnectionContext =>
            ({
              write: async (_uuid: string, data: Buffer | number[]) => {
                sink.push([...data]);
              },
              read: async () => Buffer.alloc(0),
              subscribe: async () => {},
              profile: P180,
              deviceAddress: '',
              availableChars: new Set<string>(),
            }) as unknown as ConnectionContext;
          vi.useFakeTimers();
          try {
            const first: number[][] = [];
            const second: number[][] = [];
            adapter.onSessionStart?.();
            await adapter.onConnected(makeCtx(first));
            for (const step of HANDSHAKE_501) {
              adapter.parseNotification(step.frame);
              await vi.advanceTimersByTimeAsync(step.advance);
            }
            // The profile frame is out, START waits for the answer.
            expect(first.some((w) => w[0] === 0xa0)).toBe(true);
            expect(first.some((w) => w[0] === 0x22)).toBe(false);
            adapter.onSessionEnd!();
            adapter.onSessionStart?.();
            await adapter.onConnected(makeCtx(second));
            // Past the 1 s wait, short of the new session's 2 s fallback.
            await vi.advanceTimersByTimeAsync(1000);
            expect(second.filter((w) => w[0] === 0x22 || w[0] === 0xa2)).toEqual([]);
            expect(first.filter((w) => w[0] === 0x22 || w[0] === 0xa2)).toEqual([]);
          } finally {
            vi.useRealTimers();
          }
        });

        // ble.qn_algorithm (#331): [10] of the profile frame, snapshot in
        // visitSent for the scale's own composition.
        it('sends ble.qn_algorithm at [10] of the profile frame', async () => {
          const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
          try {
            const adapter = makeAdapter();
            adapter.configure({ qnUserKey: 1000, qnAlgorithm: 7 });
            // A made-up profile, so the line below names nobody's.
            const p170 = defaultProfile({ age: 30, height: 170, gender: 'female' });
            const writes = await driveTimed(
              adapter,
              [...HANDSHAKE_501, { frame: REFUSED_501, advance: 500 }],
              p170,
            );
            const visit = buildUserProfileFrame(30, 170, 'female', { key: 1000, algorithm: 7 });
            expect(visit[10]).toBe(0x07);
            expect(profileFrames(writes.map((w) => w.data))).toEqual([visit]);
            expect(adapter.s.visitSent).toEqual({
              slot: 1,
              frame: visit,
              algorithmFromOption: true,
            });
            expect(debug.mock.calls.map((c) => String(c[0]))).toContain(
              'QN: A00D profile frame with key 1000, age 30, height 1700 mm, sex female, ' +
                'athlete no, algorithm 7 (ble.qn_user_key, 20-byte dialect, #463)',
            );
          } finally {
            debug.mockRestore();
          }
        });

        it('keeps visitSent without the algorithm flag when the option is unset', async () => {
          const adapter = makeAdapter();
          adapter.configure({ qnUserKey: 1000 });
          await driveTimed(adapter, [...HANDSHAKE_501, { frame: REFUSED_501, advance: 500 }]);
          expect(adapter.s.visitSent).not.toBeNull();
          expect(Object.keys(adapter.s.visitSent!)).toEqual(['slot', 'frame']);
          expect(adapter.s.visitSent!.frame[10]).toBe(0x04);
        });

        // The frame is built when it is sent, so an option set after that
        // changes nothing in it.
        it('reads ble.qn_algorithm when the profile frame goes out', async () => {
          const adapter = makeAdapter();
          adapter.configure({ qnUserKey: 1000 });
          await driveTimed(adapter, [
            ...HANDSHAKE_501.slice(0, 2),
            { frame: CONFIG_REQ_501, advance: 250 },
            { frame: REFUSED_501, advance: 0 },
          ]);
          adapter.configure({ qnUserKey: 1000, qnAlgorithm: 7 });
          expect(adapter.s.visitSent!.frame[10]).toBe(0x04);
          expect(adapter.s.visitSent!.algorithmFromOption).toBeUndefined();
        });

        // #331: the CS10E answers the profile frame with seven bytes, its own
        // length at [1]. Read as the six-byte form only, the answer was lost
        // and START waited the whole VISIT_ANSWER_TIMEOUT_MS.
        describe("the CS10E's seven-byte answer (#331)", () => {
          const HANDSHAKE_CS10E = [
            { frame: INFO_CS10E_1104, advance: 300 },
            { frame: READY_CS10E_1104, advance: 300 },
            { frame: CONFIG_REQ_CS10E_1104, advance: 500 },
          ];
          const answerAt = 1100;
          const keyed = (): QnScaleAdapter => {
            const adapter = makeAdapter();
            adapter.configure({ qnUserKey: 1000 });
            return adapter;
          };

          it("sends START and the anchor pair on the scale's answer", async () => {
            const adapter = keyed();
            const writes = await driveTimed(adapter, [
              ...HANDSHAKE_CS10E,
              { frame: VISIT_OK_CS10E_1104, advance: 1500 },
            ]);
            const visitAt = writes.find((w) => w.data[0] === 0xa0)!.at;
            expect(answerAt - visitAt).toBeLessThan(1000);
            expect(writes.filter((w) => w.at > visitAt)).toEqual([
              { at: answerAt, data: START },
              { at: answerAt, data: ANCHOR_78 },
              { at: answerAt + 150, data: ANCHOR_78 },
            ]);
            expect(adapter.s.visitAccepted).toBe(true);
          });

          it('logs the acceptance and the bytes it does not read', async () => {
            const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
            try {
              await driveTimed(keyed(), [
                ...HANDSHAKE_CS10E,
                { frame: VISIT_OK_CS10E_1104, advance: 1500 },
              ]);
              const lines = debug.mock.calls.map((c) => String(c[0]));
              expect(lines).toContain('QN: the scale accepted the profile for user slot 1 (#331)');
              expect(lines).toContain(
                'QN: the answer to the profile frame has 1 more byte(s), 07, not decoded (#331)',
              );
              expect(lines.filter((l) => l.includes('no answer to the profile frame'))).toEqual([]);
            } finally {
              debug.mockRestore();
            }
          });

          // Guard, not a regression test: these were never answers, and the
          // longer form must not make them one.
          it.each([
            ['a bad checksum', Buffer.from([...VISIT_OK_CS10E_1104.subarray(0, -1), 0xb4])],
            ['[1] that is not its length', VISIT_OK_CS10E_NOT_ITS_LENGTH],
          ])('does not read a seven-byte frame with %s as the answer', async (_what, frame) => {
            const adapter = keyed();
            const writes = await driveTimed(adapter, [
              ...HANDSHAKE_CS10E,
              { frame, advance: 1500 },
            ]);
            const visitAt = writes.find((w) => w.data[0] === 0xa0)!.at;
            expect(writes.find((w) => w.data[0] === 0x22)!.at).toBe(visitAt + 1000);
            expect(adapter.s.visitReply).toBeNull();
          });

          it('says a seven-byte refusal is a refusal', async () => {
            const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
            try {
              const adapter = keyed();
              const writes = await driveTimed(adapter, [
                ...HANDSHAKE_CS10E,
                { frame: VISIT_REFUSED_CS10E, advance: 1500 },
              ]);
              expect(writes.find((w) => w.data[0] === 0x22)!.at).toBe(answerAt);
              expect(adapter.s.visitAccepted).toBe(false);
              const lines = info.mock.calls.map((c) => String(c[0]));
              expect(
                lines.filter((l) =>
                  l.startsWith(
                    'QN: the scale refused the profile frame sent with ble.qn_user_key 1000 ' +
                      'for user slot 1.',
                  ),
                ),
              ).toHaveLength(1);
            } finally {
              info.mockRestore();
            }
          });
        });

        it("keeps openScale's frames and their timing without the key", async () => {
          const writes = await driveTimed(makeAdapter(), [
            ...HANDSHAKE_501,
            { frame: REFUSED_501, advance: 500 },
          ]);
          expect(profileFrames(writes.map((w) => w.data))).toEqual([OPENSCALE_PROFILE]);
          expect(preStartA2(writes.map((w) => w.data))).toEqual([
            [0xa2, 0x06, 0x01, 0x32, 0x28, 0x03],
          ]);
          const visitAt = writes.find((w) => w.data[0] === 0xa0)!.at;
          expect(writes.find((w) => w.data[0] === 0x22)!.at).toBe(visitAt + 200);
        });
      });

      // #501: the slot of the profile frame, and of every A2 and 0x22 of the
      // session, on the 18-, 19- and 20-byte dialects with the key. Each call
      // site that sends an A2 or a 0x22 has its own test.
      describe('ble.qn_user_slot (#501)', () => {
        const P180 = defaultProfile({ age: 40, height: 180, lastKnownWeight: 78 });
        const VISIT_SLOT2 = buildUserProfileFrame(40, 180, 'male', { slot: 2, key: 1000 });
        // 7800 = 0x1e78.
        const TRIGGER_SLOT2 = [0xa2, 0x06, 0x02, 0x1e, 0x78, 0x40];
        const START_SLOT2 = [0x22, 0x06, 0xff, 0x00, 0x05, 0x2c];
        const HANDSHAKE_501 = [
          { frame: INFO_501, advance: 300 },
          { frame: READY_501, advance: 300 },
          { frame: CONFIG_REQ_501, advance: 500 },
        ];
        const slotted = (o: AdapterRuntimeConfig = {}): QnScaleAdapter => {
          const adapter = makeAdapter();
          adapter.configure({ qnUserKey: 1000, qnUserSlot: 2, ...o });
          return adapter;
        };
        /** A2 and 0x22 frames for slot 1: `a2 06 01 ..` and the mask `00 03`. */
        const slotOne = (writes: number[][]): number[][] =>
          writes.filter(
            (w) => (w[0] === 0xa2 && w[2] === 0x01) || (w[0] === 0x22 && w[4] === 0x03),
          );

        it('sends the profile frame, START and the anchor pair for slot 2 on the 20-byte dialect', async () => {
          const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
          try {
            const writes = await driveSteps(slotted(), P180, [
              ...HANDSHAKE_501,
              { frame: ACCEPTED_SLOT2, advance: 500 },
            ]);
            expect(profileFrames(writes)).toEqual([VISIT_SLOT2]);
            const startIndex = writes.findIndex((w) => w[0] === 0x22);
            expect(writes.slice(startIndex)).toEqual([START_SLOT2, TRIGGER_SLOT2, TRIGGER_SLOT2]);
            expect(slotOne(writes)).toEqual([]);
            const lines = debug.mock.calls.map((c) => String(c[0]));
            expect(lines).toContain(
              'QN: A00D profile frame with key 1000, user slot 2, age 40, height 1800 mm, sex ' +
                'male, athlete no (ble.qn_user_key, 20-byte dialect, #463)',
            );
            expect(lines).toContain('QN: the scale accepted the profile for user slot 2 (#331)');
            expect(lines).toContain(
              'QN: extended-dialect measurement trigger sent, weight anchor 78.00 kg for user ' +
                'slot 2 (#235, #75)',
            );
          } finally {
            debug.mockRestore();
          }
        });

        it('sets the mask bit of slot 8 in the high byte of the 0x22', async () => {
          const writes = await driveSteps(slotted({ qnUserSlot: 8 }), P180, [
            ...HANDSHAKE_501,
            { frame: ACCEPTED_SLOT8, advance: 500 },
          ]);
          expect(profileFrames(writes).map((w) => w[3])).toEqual([0x08]);
          expect(writes.filter((w) => w[0] === 0x22)).toEqual([
            [0x22, 0x06, 0xff, 0x01, 0x01, 0x29],
          ]);
          expect(writes.filter((w) => w[0] === 0xa2).map((w) => w[2])).toEqual([0x08, 0x08]);
        });

        it('asks for slot 2 again in the re-query after an empty 0x23', async () => {
          const writes = await driveSteps(slotted(), P180, [
            ...HANDSHAKE_501,
            { frame: ACCEPTED_SLOT2, advance: 500 },
            { frame: NO_STORED_501, advance: 3500 },
          ]);
          expect(writes.filter((w) => w[0] === 0x22)).toEqual([START_SLOT2, START_SLOT2]);
        });

        it('sends the 0x22 on the acceptance for slot 2 on the 18-byte dialect', async () => {
          const writes = await driveSteps(slotted(), P180, [
            { frame: INFO_461, advance: 300 },
            { frame: READY_461, advance: 300 },
            { frame: CONFIG_REQ_461, advance: 210 },
            { frame: ACCEPTED_SLOT2, advance: 1000 },
          ]);
          expect(profileFrames(writes).map((w) => w[3])).toEqual([0x02]);
          // Proto 0x00 on the 18-byte dialect; once, on the acceptance.
          expect(writes.filter((w) => w[0] === 0x22)).toEqual([
            [0x22, 0x06, 0x00, 0x00, 0x05, 0x2d],
          ]);
        });

        it('sends the anchor pair after START and the weight echo for slot 2 on the 18-byte dialect', async () => {
          const writes = await driveSteps(slotted({ qnWeightAck: true }), P180, [
            { frame: INFO_461, advance: 300 },
            { frame: READY_461, advance: 300 },
            { frame: CONFIG_REQ_461, advance: 1000 },
            { frame: LIVE_253, advance: 100 },
          ]);
          const a2 = writes.filter((w) => w[0] === 0xa2);
          // The pair, then the echo of the live frame's own weight (0x2120).
          expect(a2).toEqual([TRIGGER_SLOT2, TRIGGER_SLOT2, [0xa2, 0x06, 0x02, 0x21, 0x20, 0xeb]]);
          expect(slotOne(writes)).toEqual([]);
        });

        it('sends the profile frame, START and the anchor pair for slot 2 on the 19-byte dialect', async () => {
          const writes = await driveSteps(
            slotted({ qnWeightAck: true }),
            defaultProfile({ age: 51, height: 182, lastKnownWeight: 74.05 }),
            [
              { frame: ARBOLEAF_2A_INFO, advance: 300 },
              { frame: ARBOLEAF_2A_READY, advance: 300 },
              { frame: ARBOLEAF_2A_CONFIG_REQ, advance: 1000 },
            ],
          );
          expect(profileFrames(writes)).toEqual([
            buildUserProfileFrame(51, 182, 'male', { slot: 2, key: 1000 }),
          ]);
          const startIndex = writes.findIndex((w) => w[0] === 0x22);
          // ANCHOR_2A for slot 2.
          const anchor = [0xa2, 0x06, 0x02, 0x1c, 0xed, 0xb3];
          expect(writes.slice(startIndex)).toEqual([START_SLOT2, anchor, anchor]);
          expect(slotOne(writes)).toEqual([]);
        });

        // The fallback's ready step sent nothing for a slot and left the
        // sequence undecided, so a 0x12 before its config request gets the
        // vendor sequence for slot 2, not openScale's frame for slot 1.
        it('sends the profile frame for slot 2 when the 0x12 comes after a fallback ready', async () => {
          const writes = await driveSteps(slotted(), P180, [
            { advance: 2701 },
            { frame: INFO_501, advance: 3000 },
          ]);
          expect(profileFrames(writes)).toEqual([VISIT_SLOT2]);
          const startIndex = writes.findIndex((w) => w[0] === 0x22);
          expect(writes.slice(startIndex)).toEqual([START_SLOT2, TRIGGER_SLOT2, TRIGGER_SLOT2]);
          expect(slotOne(writes)).toEqual([]);
        });

        // Without a 0x12 every frame this session could send for a slot is
        // openScale's, for slot 1; the CS10G took that A2 in such a session.
        /** Every frame that names a user slot: A00D, A2, A4 and 0x22. */
        const slotFrames = (writes: number[][]): number[][] =>
          writes.filter((w) => [0xa0, 0xa2, 0xa4, 0x22].includes(w[0]));
        const HOLD_LINE =
          'QN: no frame for a user slot until a scale-info frame (0x12) names the dialect: no ' +
          'ready-time A2, no profile frame or START on the config request, no weight echo or ' +
          're-query. ble.qn_user_slot is 2, and without a 0x12 they would be for user slot 1 ' +
          '(#501)';

        it.each<[string, AdapterRuntimeConfig, Array<{ frame?: Buffer; advance: number }>]>([
          ['the fallback', {}, [{ advance: 6000 }]],
          [
            'the 0x14 and 0x21',
            {},
            [
              { frame: READY_501, advance: 300 },
              { frame: CONFIG_REQ_501, advance: 6000 },
            ],
          ],
          [
            'the fallback, with qn_report_byte, qn_weight_ack and qn_a4_prelude',
            { qnReportByte: 252, qnWeightAck: true, qnA4Prelude: true },
            [{ advance: 6000 }],
          ],
        ])(
          'sends no frame for a user slot without a 0x12, the handshake driven by %s',
          async (_name, o, steps) => {
            const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
            try {
              const writes = await driveSteps(slotted(o), P180, steps);
              expect(slotFrames(writes)).toEqual([]);
              // AE01 init, 0x13, 0x20 and `pass` still go out.
              expect(writes.filter((w) => w[0] === 0xfe)).toHaveLength(1);
              expect(writes.some((w) => w[0] === 0x13)).toBe(true);
              expect(writes.some((w) => w[0] === 0x20)).toBe(true);
              expect(writes).toContainEqual([0x02, 0x70, 0x61, 0x73, 0x73]);
              const lines = debug.mock.calls.map((c) => String(c[0]));
              expect(lines.filter((l) => l === HOLD_LINE)).toHaveLength(1);
              expect(lines).toContain(
                'QN: config request: not sending the profile frame until a 0x12 (#501)',
              );
            } finally {
              debug.mockRestore();
            }
          },
        );

        // The skipped step is not marked as sent, so a 0x21 after a late 0x12
        // still runs it, for slot 2.
        it('runs the config-request step on a 0x21 that comes after a late 0x12', async () => {
          const writes = await driveSteps(slotted(), P180, [
            { advance: 3500 },
            { frame: INFO_501, advance: 300 },
            { frame: CONFIG_REQ_501, advance: 300 },
            { frame: ACCEPTED_SLOT2, advance: 500 },
          ]);
          expect(profileFrames(writes)).toEqual([VISIT_SLOT2]);
          const startIndex = writes.findIndex((w) => w[0] === 0x22);
          expect(writes.slice(startIndex)).toEqual([START_SLOT2, TRIGGER_SLOT2, TRIGGER_SLOT2]);
          expect(slotFrames(writes.slice(0, startIndex))).toEqual([VISIT_SLOT2]);
        });

        it('sends no weight echo before a 0x12', async () => {
          const writes = await driveSteps(slotted({ qnWeightAck: true }), P180, [
            { frame: LIVE_253, advance: 100 },
          ]);
          expect(writes.filter((w) => w[0] === 0xa2)).toEqual([]);
          expect(writes.filter((w) => w[0] === 0x1f)).toHaveLength(1);
        });

        it('sends no stored-data re-query before a 0x12', async () => {
          const writes = await driveSteps(slotted(), P180, [
            { frame: NO_STORED_501, advance: 3500 },
          ]);
          expect(writes.filter((w) => w[0] === 0x22)).toEqual([]);
        });

        it('keeps the fallback frames of slot 1 when set to 1', async () => {
          const steps = [{ advance: 6000 }];
          const one = await driveSteps(slotted({ qnUserSlot: 1 }), P180, steps);
          const keyOnly = makeAdapter();
          keyOnly.configure({ qnUserKey: 1000 });
          const plain = await driveSteps(keyOnly, P180, steps);
          expect(profileFrames(one)).toEqual([OPENSCALE_PROFILE]);
          expect(one.filter((w) => w[0] !== 0x20)).toEqual(plain.filter((w) => w[0] !== 0x20));
        });

        it('sends openScale frames for slot 1 after a classic 0x12', async () => {
          const writes = await driveSteps(slotted(), P180, [
            { frame: INFO_CLASSIC, advance: 300 },
            { frame: READY_501, advance: 300 },
            { frame: CONFIG_REQ_501, advance: 1000 },
          ]);
          expect(profileFrames(writes)).toEqual([OPENSCALE_PROFILE]);
          expect(writes.filter((w) => w[0] === 0xa2 && w[2] === 0x01)).toHaveLength(1);
          expect(writes.filter((w) => w[0] === 0x22 && w[4] === 0x03)).toHaveLength(1);
        });

        it('is ignored with one warning without ble.qn_user_key', async () => {
          const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
          try {
            const adapter = makeAdapter();
            adapter.configure({ qnUserSlot: 2 });
            expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
              'QN: ble.qn_user_slot is set (2) without ble.qn_user_key, so it is ignored and ' +
                'the profile frame goes to user slot 1. Set ble.qn_user_key too (#501).',
            ]);
            const steps = [...HANDSHAKE_501, { frame: REFUSED_501, advance: 500 }];
            const writes = await driveSteps(adapter, P180, steps);
            const plain = await driveSteps(makeAdapter(), P180, steps);
            expect(writes.filter((w) => w[0] !== 0x20)).toEqual(plain.filter((w) => w[0] !== 0x20));
          } finally {
            warn.mockRestore();
          }
        });

        it('does not send the A4 prelude, which writes slot 1, for another slot', async () => {
          const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
          try {
            const adapter = slotted({ qnA4Prelude: true });
            expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
              'QN: ble.qn_a4_prelude is not sent with ble.qn_user_slot 2: its frames write user ' +
                'slot 1 (#501).',
            ]);
            const writes = await driveSteps(adapter, P180, [
              ...HANDSHAKE_501,
              { frame: ACCEPTED_SLOT2, advance: 1000 },
            ]);
            expect(writes.filter((w) => w[0] === 0xa4)).toEqual([]);
            // Slot 1 itself gets it as before.
            const one = await driveSteps(slotted({ qnUserSlot: 1, qnA4Prelude: true }), P180, [
              ...HANDSHAKE_501,
              { frame: VISIT_OK_463, advance: 1000 },
            ]);
            expect(one.filter((w) => w[0] === 0xa4)).toHaveLength(2);
          } finally {
            warn.mockRestore();
          }
        });

        it('warns when ble.qn_report_byte deletes the slot of ble.qn_user_slot', () => {
          const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
          const lines = () =>
            warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('qn_user_slot'));
          try {
            // 252 deletes slots 3 to 8.
            slotted({ qnUserSlot: 3, qnReportByte: 252 });
            expect(lines()).toEqual([
              'QN: ble.qn_report_byte 252 selects user slot 3, the slot of ble.qn_user_slot, so ' +
                'every QN session deletes that user from the scale before it sends the profile ' +
                'frame (#461, #501).',
            ]);
            warn.mockClear();
            slotted({ qnUserSlot: 2, qnReportByte: 252 });
            expect(lines()).toEqual([]);
          } finally {
            warn.mockRestore();
          }
        });

        it('names both options when the scale refuses the profile for the slot', async () => {
          const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
          try {
            await driveSteps(slotted(), P180, [
              ...HANDSHAKE_501,
              { frame: REFUSED_SLOT2, advance: 500 },
            ]);
            expect(
              info.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('refused')),
            ).toEqual([
              'QN: the scale refused the profile frame sent with ble.qn_user_key 1000 for user ' +
                'slot 2. Most likely the vendor app set up that slot with another key, or never ' +
                'set it up. Check ble.qn_user_key and ble.qn_user_slot, and that the first user ' +
                "in config.yaml is the vendor app's user in that slot (#463, #501).",
            ]);
          } finally {
            info.mockRestore();
          }
        });

        it('keeps every frame of slot 1 when set to 1', async () => {
          const steps = [...HANDSHAKE_501, { frame: VISIT_OK_463, advance: 500 }];
          const one = await driveSteps(slotted({ qnUserSlot: 1 }), P180, steps);
          const keyOnly = makeAdapter();
          keyOnly.configure({ qnUserKey: 1000 });
          const plain = await driveSteps(keyOnly, P180, steps);
          expect(one.filter((w) => w[0] !== 0x20)).toEqual(plain.filter((w) => w[0] !== 0x20));
        });
      });

      it('changes nothing on the fallback handshake without a 0x12', async () => {
        const profile = defaultProfile({ age: 51, height: 182 });
        const keyed = makeAdapter();
        keyed.configure({ qnUserKey: 1000 });
        const writes = await driveSteps(keyed, profile, [{ advance: 6000 }]);
        expect(profileFrames(writes)).toEqual([OPENSCALE_PROFILE]);
        expect(preStartA2(writes)).toEqual([[0xa2, 0x06, 0x01, 0x32, 0x33, 0x0e]]);
      });

      // As with qn_weight_ack on the 19-byte dialect: an 18-byte 0x12 after the
      // fallback's ready step does not switch the profile frame alone.
      it('keeps both openScale frames when the 18-byte 0x12 arrives after a fallback ready', async () => {
        const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
        try {
          const adapter = makeAdapter();
          adapter.configure({ qnUserKey: 1000 });
          const writes = await driveSteps(adapter, defaultProfile({ age: 51, height: 182 }), [
            { advance: 2701 },
            { frame: INFO_461, advance: 3000 },
          ]);
          expect(profileFrames(writes)).toEqual([OPENSCALE_PROFILE]);
          expect(preStartA2(writes)).toEqual([[0xa2, 0x06, 0x01, 0x32, 0x33, 0x0e]]);
          // The late 0x12 says why; "not used on this dialect" would be wrong here.
          const lines = debug.mock.calls.map((c) => String(c[0]));
          expect(lines).toContain(
            "QN: 18-byte 0x12 after the handshake already chose openScale's frames; " +
              'the profile frame stays as sent (#331)',
          );
          expect(lines.filter((l) => l.includes('is not used on this dialect'))).toEqual([]);
        } finally {
          debug.mockRestore();
        }
      });

      it('logs one info line when the scale refuses the frame sent with the option', async () => {
        const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
        const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
        const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
        const keyLines = () =>
          info.mock.calls.filter((c) => String(c[0]).includes('refused the profile frame'));
        try {
          const keyed = makeAdapter();
          keyed.configure({ qnUserKey: 1234 });
          await driveHandshake(keyed, INFO_461, defaultProfile(), physiq);
          keyed.parseNotification(REFUSED);
          keyed.parseNotification(REFUSED);
          // The text configuration.md quotes, with the key that was sent.
          expect(keyLines().map((c) => String(c[0]))).toEqual([
            'QN: the scale refused the profile frame sent with ble.qn_user_key 1234 for user ' +
              'slot 1. Most likely the vendor app set up that slot with another key, or never ' +
              'set it up. Check ble.qn_user_key, and that the first user in config.yaml is the ' +
              'first user in the vendor app (#463).',
          ]);
          expect(warn).not.toHaveBeenCalled();
          // The debug line the docs quote stays as it was.
          expect(debug.mock.calls.map((c) => String(c[0]))).toContain(
            'QN: the scale did not accept the profile for user slot 1 (#331)',
          );

          info.mockClear();
          const accepted = makeAdapter();
          accepted.configure({ qnUserKey: 1000 });
          await driveHandshake(accepted, INFO_461, defaultProfile(), physiq);
          accepted.parseNotification(ACCEPTED);
          expect(keyLines()).toEqual([]);

          // Without the option the log does not change.
          const plain = makeAdapter();
          await driveHandshake(plain, INFO_461, defaultProfile(), physiq);
          plain.parseNotification(REFUSED);
          expect(keyLines()).toEqual([]);
          // Nor where the vendor frame goes out without it (19-byte, qn_weight_ack).
          const acked = makeAdapter();
          acked.configure({ qnWeightAck: true });
          await driveHandshake(
            acked,
            ARBOLEAF_2A_INFO,
            defaultProfile({ lastKnownWeight: 74.05 }),
            arboleaf2a,
          );
          acked.parseNotification(REFUSED);
          expect(keyLines()).toEqual([]);
          expect(warn).not.toHaveBeenCalled();
        } finally {
          info.mockRestore();
          warn.mockRestore();
          debug.mockRestore();
        }
      });
    });

    it.each([
      ['18-byte es26m', () => makeEs26mScaleInfo()],
      [
        '11-byte classic',
        () => {
          const info = Buffer.alloc(11);
          info[0] = 0x12;
          info[2] = 0xab;
          info[10] = 1;
          return info;
        },
      ],
    ])('sends the anchor pair after START on the %s dialect too', async (_name, info) => {
      const adapter = makeAdapter();
      adapter.configure({ qnWeightAck: true });
      const writes = await driveHandshake(adapter, info(), defaultProfile({ lastKnownWeight: 76 }));
      const startIndex = writes.findIndex((w) => w[0] === 0x22);
      // 7600 = 0x1db0.
      const anchor = [0xa2, 0x06, 0x01, 0x1d, 0xb0, 0x76];
      expect(writes.slice(startIndex + 1)).toEqual([anchor, anchor]);
      const beforeStart = writes.slice(0, startIndex).filter((w) => w[0] === 0xa2);
      expect(beforeStart).toHaveLength(1);
      expect(beforeStart[0][3]).toBe(0x32);
    });

    it('sends no anchor after START on the 19-byte dialect when forced off', async () => {
      const adapter = makeAdapter();
      adapter.configure({ qnWeightAck: false });
      const writes = await driveHandshake(
        adapter,
        ARBOLEAF_2A_INFO,
        defaultProfile({ lastKnownWeight: 74.05 }),
        arboleaf2a,
      );
      const startIndex = writes.findIndex((w) => w[0] === 0x22);
      expect(writes.slice(startIndex + 1).filter((w) => w[0] === 0xa2)).toHaveLength(0);
      expect(writes.slice(0, startIndex).filter((w) => w[0] === 0xa2)).toHaveLength(1);
    });

    // The extended burst is the hardware-confirmed one (#235) and must not pick
    // up the 75 ms the es26m pair waits before its first copy.
    it('starts the extended burst straight after START, without the es26m delay', async () => {
      const adapter = makeAdapter();
      const timed: TimedWrite[] = [];
      const writes = await driveHandshake(adapter, makeExtendedScaleInfo(), defaultProfile(), {
        timed,
      });
      const startIndex = writes.findIndex((w) => w[0] === 0x22);
      const trigger = [0xa2, 0x06, 0x01, 0x1e, 0x23, 0xea];
      expect(writes.slice(startIndex + 1)).toEqual([trigger, trigger]);
      expect(timed[startIndex + 1].at).toBe(timed[startIndex].at);
    });

    // The pair spans two timers and writeCmd reads this.ctx when it writes, so
    // a session that ends inside the window and reconnects must not be handed
    // the previous session's anchor.
    it('does not hand a reconnected session the previous session anchor', async () => {
      const adapter = makeAdapter();
      adapter.configure({ qnWeightAck: true });
      const makeCtx = (sink: number[][], profile: UserProfile): ConnectionContext =>
        ({
          write: async (_uuid: string, data: Buffer | number[]) => {
            sink.push([...data]);
          },
          read: async () => Buffer.alloc(0),
          subscribe: async () => {},
          profile,
          deviceAddress: '',
          availableChars: new Set<string>(),
        }) as unknown as ConnectionContext;
      vi.useFakeTimers();
      try {
        const first: number[][] = [];
        const second: number[][] = [];
        adapter.onSessionStart?.();
        await adapter.onConnected(makeCtx(first, defaultProfile({ lastKnownWeight: 74.05 })));
        adapter.parseNotification(ARBOLEAF_2A_INFO);
        adapter.parseNotification(ARBOLEAF_2A_READY);
        adapter.parseNotification(ARBOLEAF_2A_CONFIG_REQ);
        // Up to and including START, then end the session inside the 75 ms.
        await vi.advanceTimersByTimeAsync(400);
        expect(first.some((w) => w[0] === 0x22)).toBe(true);
        adapter.onSessionEnd!();
        adapter.onSessionStart?.();
        await adapter.onConnected(makeCtx(second, defaultProfile({ lastKnownWeight: 60 })));
        // Well past the pair, well short of the new session's 2 s fallback.
        await vi.advanceTimersByTimeAsync(1000);
        expect(second.filter((w) => w[0] === 0xa2)).toEqual([]);
        expect(first.filter((w) => w[0] === 0xa2 && w[3] === 0x1c)).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    // The same binding for every other step that sleeps between writes: the
    // A00D profile frame and START here, the 0x13 config after the AE01 init, and the
    // whole fallback handshake below. Default config, no opt-ins.
    it('does not hand a reconnected session the previous session A00D or START', async () => {
      const adapter = makeAdapter();
      const makeCtx = (sink: number[][]): ConnectionContext =>
        ({
          write: async (_uuid: string, data: Buffer | number[]) => {
            sink.push([...data]);
          },
          read: async () => Buffer.alloc(0),
          subscribe: async () => {},
          profile: defaultProfile(),
          deviceAddress: '',
          availableChars: new Set<string>(),
        }) as unknown as ConnectionContext;
      vi.useFakeTimers();
      try {
        const first: number[][] = [];
        const second: number[][] = [];
        adapter.onSessionStart?.();
        await adapter.onConnected(makeCtx(first));
        adapter.parseNotification(ARBOLEAF_2A_INFO);
        adapter.parseNotification(ARBOLEAF_2A_READY);
        adapter.parseNotification(ARBOLEAF_2A_CONFIG_REQ);
        // The time sync is out; the A00D profile frame and START are still
        // sleeping when the session ends (no user-delete frame by default,
        // #461, so the 200 ms before the profile frame is what is pending).
        await vi.advanceTimersByTimeAsync(100);
        expect(first.some((w) => w[0] === 0x20)).toBe(true);
        expect(first.some((w) => w[0] === 0xa0)).toBe(false);
        adapter.onSessionEnd!();
        adapter.onSessionStart?.();
        await adapter.onConnected(makeCtx(second));
        // Past the old sequence, short of the new session's 2 s fallback.
        await vi.advanceTimersByTimeAsync(1000);
        expect(second).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not let a previous fallback handshake run into a reconnected session', async () => {
      const adapter = makeAdapter();
      const makeCtx = (sink: number[][]): ConnectionContext =>
        ({
          write: async (_uuid: string, data: Buffer | number[]) => {
            sink.push([...data]);
          },
          read: async () => Buffer.alloc(0),
          subscribe: async () => {},
          profile: defaultProfile(),
          deviceAddress: '',
          availableChars: new Set<string>(),
        }) as unknown as ConnectionContext;
      vi.useFakeTimers();
      try {
        const first: number[][] = [];
        const second: number[][] = [];
        adapter.onSessionStart?.();
        await adapter.onConnected(makeCtx(first));
        // No 0x12 ever arrives, so the 2 s fallback starts and sends the AE01
        // init, then sleeps 200 ms before the 0x13 config.
        await vi.advanceTimersByTimeAsync(2100);
        expect(first.some((w) => w[0] === 0xfe)).toBe(true);
        adapter.onSessionEnd!();
        adapter.onSessionStart?.();
        await adapter.onConnected(makeCtx(second));
        // Past the old fallback's config, time sync and START, short of the
        // new session's own fallback.
        await vi.advanceTimersByTimeAsync(1500);
        expect(second).toEqual([]);
        // The new session's own fallback still runs in full: the old one must
        // not have set its dedup flags. It fires 2 s after this connect and
        // reaches START about 1.6 s later.
        await vi.advanceTimersByTimeAsync(3000);
        expect(second.some((w) => w[0] === 0x13)).toBe(true);
        expect(second.some((w) => w[0] === 0x20)).toBe(true);
        expect(second.some((w) => w[0] === 0x22)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('sends no pre-START anchor on the 19-byte dialect by default', async () => {
      const adapter = makeAdapter();
      const writes = await driveHandshake(
        adapter,
        makeArboleafScaleInfo(),
        defaultProfile({ lastKnownWeight: 88.45 }),
      );
      const startIndex = writes.findIndex((w) => w[0] === 0x22);
      const beforeStart = writes.slice(0, startIndex).filter((w) => w[0] === 0xa2);
      // Only openScale's ready-time profile frame, `a2 06 01 32 <age>`.
      expect(beforeStart).toHaveLength(1);
      expect(beforeStart[0][3]).toBe(0x32);
      expect(writes.slice(startIndex + 1).filter((w) => w[0] === 0xa2)).toHaveLength(0);
    });

    // #331: the Arboleaf vendor app's 0x20 is 9 bytes where ours is 8. Both
    // close under the family checksum, both carry the same little-endian
    // 2000-epoch timestamp at [3..6], and the whole difference is one 0x08
    // before the checksum. The meaning of that byte is not decoded.
    describe('0x20 time sync (ble.qn_time_sync_long, #331)', () => {
      it('reproduces our own 8-byte frame from the reporter log byte for byte', () => {
        // 0x3222aaa1 = 841132705 s since 2000-01-01.
        expect(buildTimeSync(0xff, 0x3222aaa1)).toEqual([
          0x20, 0x08, 0xff, 0xa1, 0xaa, 0x22, 0x32, 0xc6,
        ]);
      });

      it('reproduces the vendor-app 9-byte frame byte for byte', () => {
        // 0x3222b3f3 = 841135091 s since 2000-01-01, 2386 s after the frame
        // above and on the same capture day.
        expect(buildTimeSync(0xff, 0x3222b3f3, true)).toEqual([
          0x20, 0x09, 0xff, 0xf3, 0xb3, 0x22, 0x32, 0x08, 0x2a,
        ]);
      });

      it('reproduces a second, independent vendor-app 9-byte frame', () => {
        // #331 Android btsnoop, 2026-09-29: 0x324ebca0 = 2026-09-29 18:14:56
        // on the scale clock.
        expect(buildTimeSync(0xff, 0x324ebca0, true)).toEqual([
          0x20, 0x09, 0xff, 0xa0, 0xbc, 0x4e, 0x32, 0x08, 0x0c,
        ]);
      });

      it('sends the 8-byte form by default', async () => {
        const adapter = makeAdapter();
        const writes = await driveHandshake(adapter, makeArboleafScaleInfo());
        const t = writes.find((w) => w[0] === 0x20)!;
        expect(t).toHaveLength(8);
        expect(t.slice(0, 3)).toEqual([0x20, 0x08, 0xff]);
      });

      // The extra byte is the host's UTC offset in 15-minute units, bit 7 west
      // of UTC (the vendor's published SDK). All three captures were taken in
      // CEST, hence their 0x08. It used to be that 0x08 for every host.
      it.each([
        ['UTC+2, as in the captures', -120, 0x08],
        ['UTC+1', -60, 0x04],
        ['UTC-5', 300, 0x94],
        ['UTC+5:45', -345, 0x17],
        ['UTC', 0, 0x00],
      ])(
        'sends the 9-byte form with the host UTC offset (%s) when ble.qn_time_sync_long is set',
        async (_name, jsOffset, tz) => {
          const spy = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(jsOffset);
          try {
            const adapter = makeAdapter();
            adapter.configure({ qnTimeSyncLong: true });
            const writes = await driveHandshake(adapter, makeArboleafScaleInfo());
            const t = writes.find((w) => w[0] === 0x20)!;
            expect(t).toHaveLength(9);
            // The timestamp bytes are wall-clock dependent, but nothing else is:
            // the trailer must be appended after them, never inside them. The
            // tests above pin the arithmetic against the captured frames.
            expect(t.slice(0, 3)).toEqual([0x20, 0x09, 0xff]);
            expect(t[7]).toBe(tz);
            expect(hasValidSumChecksum(t)).toBe(true);
          } finally {
            spy.mockRestore();
          }
        },
      );

      it('reproduces both captured 9-byte frames from the CEST offset', () => {
        expect(buildTimeSync(0xff, 0x3222b3f3, true, timeZoneByte(120))).toEqual([
          0x20, 0x09, 0xff, 0xf3, 0xb3, 0x22, 0x32, 0x08, 0x2a,
        ]);
        expect(buildTimeSync(0xff, 0x324ebca0, true, timeZoneByte(120))).toEqual([
          0x20, 0x09, 0xff, 0xa0, 0xbc, 0x4e, 0x32, 0x08, 0x0c,
        ]);
      });

      it('leaves every other frame alone when the long form is on', async () => {
        const adapter = makeAdapter();
        adapter.configure({ qnTimeSyncLong: true });
        const writes = await driveHandshake(adapter, makeArboleafScaleInfo());
        expect(writes.find((w) => w[0] === 0x13 && w[4] === 0x10)).toHaveLength(9);
        expect(writes.find((w) => w[0] === 0x22)).toEqual([0x22, 0x06, 0xff, 0x00, 0x03, 0x2a]);
      });
    });

    // The last documented difference between our QN handshake and the vendor
    // app's. Two independent captures show a 10-byte 0x13 where we send 9; the
    // first seven bytes are identical, all three close under the family
    // checksum, and the captures disagree on the trailing pair's value.
    describe('0x13 config (ble.qn_config_long, #331)', () => {
      // This 9-byte frame is also exactly what the Arboleaf app sends in both
      // Android captures of one unit (#331, #75).
      it('reproduces our own 9-byte frame from the #235 capture byte for byte', () => {
        expect(buildConfig(0xff, 0x01)).toEqual([
          0x13, 0x09, 0xff, 0x01, 0x10, 0x00, 0x00, 0x00, 0x2c,
        ]);
      });

      it('reproduces the vendor-app 10-byte frame byte for byte', () => {
        expect(buildConfig(0xff, 0x01, true)).toEqual([
          0x13, 0x0a, 0xff, 0x01, 0x10, 0x00, 0x00, 0x02, 0x00, 0x2f,
        ]);
      });

      it('keeps the length byte and the checksum consistent for lb as well', () => {
        const lb = buildConfig(0xff, 0x02, true);
        expect(lb).toHaveLength(10);
        expect(lb[1]).toBe(0x0a);
        expect(lb[lb.length - 1]).toBe(lb.slice(0, -1).reduce((a, b) => a + b, 0) & 0xff);
      });

      it('sends the 9-byte form by default', async () => {
        const adapter = makeAdapter();
        const writes = await driveHandshake(adapter, makeArboleafScaleInfo());
        const c = writes.find((w) => w[0] === 0x13 && w[4] === 0x10)!;
        expect(c).toHaveLength(9);
        expect(c[1]).toBe(0x09);
      });

      it('sends the 10-byte form when ble.qn_config_long is set', async () => {
        const adapter = makeAdapter();
        adapter.configure({ qnConfigLong: true });
        const writes = await driveHandshake(adapter, makeArboleafScaleInfo());
        const c = writes.find((w) => w[0] === 0x13 && w[4] === 0x10)!;
        expect(c).toHaveLength(10);
        expect(c[1]).toBe(0x0a);
        expect(c.slice(7)).toEqual([0x02, 0x00, 0x2f]);
      });

      it('leaves every other frame alone when the long form is on', async () => {
        const adapter = makeAdapter();
        adapter.configure({ qnConfigLong: true });
        const writes = await driveHandshake(adapter, makeArboleafScaleInfo());
        expect(writes.find((w) => w[0] === 0x20)).toHaveLength(8);
        expect(writes.find((w) => w[0] === 0x22)).toEqual([0x22, 0x06, 0xff, 0x00, 0x03, 0x2a]);
      });

      it('is independent of qn_time_sync_long', async () => {
        const adapter = makeAdapter();
        adapter.configure({ qnConfigLong: true, qnTimeSyncLong: true });
        const writes = await driveHandshake(adapter, makeArboleafScaleInfo());
        expect(writes.find((w) => w[0] === 0x13 && w[4] === 0x10)).toHaveLength(10);
        expect(writes.find((w) => w[0] === 0x20)).toHaveLength(9);
      });
    });

    it('leaves the extended dialect anchor after START, never before', async () => {
      const adapter = makeAdapter();
      adapter.configure({ qnWeightAck: true });
      const writes = await driveHandshake(
        adapter,
        makeExtendedScaleInfo(),
        defaultProfile({ lastKnownWeight: 76 }),
      );
      const startIndex = writes.findIndex((w) => w[0] === 0x22);
      // Ready-time A2 only before START; the burst of two stays after it, where
      // the #235 hardware confirmation put it.
      expect(writes.slice(0, startIndex).filter((w) => w[0] === 0xa2)).toHaveLength(1);
      expect(writes.slice(startIndex + 1).filter((w) => w[0] === 0xa2)).toHaveLength(2);
    });

    it('echoes on any dialect when qn_weight_ack forces it on', async () => {
      const adapter = makeAdapter();
      adapter.configure({ qnWeightAck: true });
      const writes: number[][] = [];
      const ctx = {
        write: async (_uuid: string, data: Buffer | number[]) => {
          writes.push([...data]);
        },
        read: async () => Buffer.alloc(0),
        subscribe: async () => {},
        profile: defaultProfile(),
        deviceAddress: '',
        availableChars: new Set<string>(),
      } as unknown as ConnectionContext;
      await adapter.onConnected(ctx);
      adapter.parseNotification(makeEs26mScaleInfo());
      writes.length = 0;
      const b = Buffer.alloc(14);
      b[0] = 0x10;
      b[1] = 0x0e;
      b[2] = 0xff;
      b.writeUInt16BE(0x1ebe, 3);
      adapter.parseNotification(b);
      await Promise.resolve();
      expect(writes.filter((w) => w[0] === 0xa2)).toEqual([[0xa2, 0x06, 0x01, 0x1e, 0xbe, 0x85]]);
    });

    it('suppresses the echo on the extended dialect when forced off', async () => {
      const adapter = makeAdapter();
      adapter.configure({ qnWeightAck: false });
      const writes = await driveHandshake(adapter, makeExtendedScaleInfo());
      const startIndex = writes.findIndex((w) => w[0] === 0x22);
      // The post-START trigger still goes out; only the per-frame echo is off,
      // and no live frame was fed here.
      expect(writes.slice(startIndex + 1).filter((w) => w[0] === 0xa2)).toHaveLength(2);
      const b = Buffer.alloc(14);
      b[0] = 0x10;
      b[1] = 0x0e;
      b[2] = 0xff;
      b.writeUInt16BE(0x1ebe, 3);
      const before = writes.length;
      adapter.parseNotification(b);
      await Promise.resolve();
      expect(writes.length).toBe(before);
    });

    it('does not echo live weight frames on the es26m dialect', async () => {
      const adapter = makeAdapter();
      const writes: number[][] = [];
      const ctx = {
        write: async (_uuid: string, data: Buffer | number[]) => {
          writes.push([...data]);
        },
        read: async () => Buffer.alloc(0),
        subscribe: async () => {},
        profile: defaultProfile(),
        deviceAddress: '',
        availableChars: new Set<string>(),
      } as unknown as ConnectionContext;
      await adapter.onConnected(ctx);
      adapter.parseNotification(makeEs26mScaleInfo());
      writes.length = 0;
      const b = Buffer.alloc(14);
      b[0] = 0x10;
      b[1] = 0x0e;
      b[2] = 0xff;
      b.writeUInt16BE(0x1ebe, 3);
      adapter.parseNotification(b);
      await Promise.resolve();
      expect(writes.filter((w) => w[0] === 0xa2)).toHaveLength(0);
    });

    // #331: the live frame both Arboleaf captures show is 20 bytes with the
    // weight at [5..6]. The parser reads [3..4] there, 0x0011, so with the echo
    // on every live frame used to be answered with `a2 06 01 00 11 ba`: 0.17 kg.
    it('does not answer a real 20-byte live frame with an A2 (es26m, forced on)', async () => {
      const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
      try {
        const adapter = makeAdapter();
        adapter.configure({ qnWeightAck: true });
        const writes = await driveHandshake(
          adapter,
          ARBOLEAF_2A_INFO,
          defaultProfile({ lastKnownWeight: 74.05 }),
          arboleaf2a,
        );
        const before = writes.length;
        expect(adapter.parseNotification(ARBOLEAF_2A_LIVE)).toBeNull();
        await Promise.resolve();
        expect(writes.slice(before).filter((w) => w[0] === 0xa2)).toEqual([]);
        // The one diagnostic line carries the weight from where the captures put it.
        const lines = debug.mock.calls.map((c) => String(c[0]));
        const line = lines.find((l) => l.startsWith('QN: 20-byte live frame'));
        expect(line).toContain('76.2 kg at [5..6]');
        // Once per session, not once per frame.
        adapter.parseNotification(ARBOLEAF_2A_LIVE);
        const again = debug.mock.calls
          .map((c) => String(c[0]))
          .filter((l) => l.startsWith('QN: 20-byte live frame'));
        expect(again).toHaveLength(1);
      } finally {
        debug.mockRestore();
      }
    });

    // Same layout on the GE CS 10 G, where the echo is on by default. Latent
    // there: none of the reporter's logs ever delivered a 0x10 to this adapter,
    // but should one arrive it must not be answered with 0.17 kg either.
    it('does not answer a real 20-byte live frame with an A2 on the extended default', async () => {
      const adapter = makeAdapter();
      const writes = await driveHandshake(adapter, makeExtendedScaleInfo());
      const before = writes.length;
      expect(adapter.parseNotification(GE_LIVE)).toBeNull();
      await Promise.resolve();
      expect(writes.slice(before).filter((w) => w[0] === 0xa2)).toEqual([]);
    });

    // [2] of the extended dialect's 20-byte live frame is the user slot (#501).
    it.each([
      ['user slot 1', GE_LIVE, 'QN: 20-byte live frame, weight 78.7 kg at [5..6], user slot 1, '],
      [
        'user slot 2',
        LIVE_GE_SLOT2,
        'QN: 20-byte live frame, weight 78.7 kg at [5..6], user slot 2, ',
      ],
    ])('names the %s of an extended 20-byte live frame', async (_name, frame, start) => {
      const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
      try {
        const adapter = makeAdapter();
        await driveHandshake(adapter, makeExtendedScaleInfo());
        expect(adapter.parseNotification(frame)).toBeNull();
        const lines = debug.mock.calls
          .map((c) => String(c[0]))
          .filter((l) => l.startsWith('QN: 20-byte live frame'));
        expect(lines).toEqual([start + 'not echoed and not yet decoded (#331)']);
      } finally {
        debug.mockRestore();
      }
    });

    // The original layout reads [5] as its stability byte, which in this shape
    // is the weight's high byte, so a frame between 2.56 and 5.11 kg read as a
    // stable 1.7 kg, was acknowledged with 0x1F, and at exactly 2.56 kg ([6]
    // zero, so no impedance either) completed the session. The live stream does
    // ramp through low weights: the #235 GE capture shows `11 14 78`, `11 11 e4`,
    // `11 0f 78` in a row (52.40, 45.80, 39.60 kg; posted truncated). No capture
    // has a frame inside that band, so these are the captured Arboleaf frame
    // with only its weight field and checksum changed. They test that the frame
    // is NOT read, not how it is read.
    it.each([
      ['2.56 kg, no impedance bytes', 0x0100],
      ['5.00 kg', 0x01f4],
    ])('does not turn a 20-byte live frame at %s into a reading', async (_name, raw) => {
      const frame = Buffer.from(ARBOLEAF_2A_LIVE);
      frame.writeUInt16BE(raw, 5);
      frame[19] = [...frame.subarray(0, 19)].reduce((a, b) => a + b, 0) & 0xff;
      const adapter = makeAdapter();
      adapter.configure({ qnWeightAck: true });
      const writes = await driveHandshake(
        adapter,
        ARBOLEAF_2A_INFO,
        defaultProfile({ lastKnownWeight: 74.05 }),
        arboleaf2a,
      );
      const before = writes.length;
      expect(adapter.parseNotification(frame)).toBeNull();
      await Promise.resolve();
      // No 0x1F stable ack and no A2: nothing is written for this frame at all.
      expect(writes.slice(before)).toEqual([]);
    });

    // #331, D037: the 19-byte dialect streams 20-byte 0x10 frames, sends one
    // stable frame, runs its BIA for about 13 s, and closes the weigh-in with a
    // 0x23 marker, a three-part result block, 0x15 and 0x16.
    // The same stream runs behind the Arboleaf CS10K's 20-byte 0x12 (#530):
    // that scale sends these frames under the extended handshake. That row is
    // derived from the #331 frames; the CS10K's own session is replayed in
    // 'Arboleaf CS10K session, captured (#530)'.
    describe.each([
      ['19-byte dialect weigh-in stream (#331, D037)', 'va19'],
      [
        'weigh-in stream behind a 20-byte 0x12 without the dynamic-package bit (CS10K, #530)',
        'cs10k',
      ],
    ])('%s', (_title, which) => {
      const hex = (h: string): Buffer => Buffer.from(h.replace(/ /g, ''), 'hex');
      const withSum = (frame: Buffer): Buffer => {
        const f = Buffer.from(frame);
        f[f.length - 1] = [...f.subarray(0, f.length - 1)].reduce((a, b) => a + b, 0) & 0xff;
        return f;
      };
      /** A copy of `frame` with `bytes` written at `at` and the checksum recomputed. */
      const patched = (frame: Buffer, at: number, ...bytes: number[]): Buffer => {
        const f = Buffer.from(frame);
        f.set(bytes, at);
        return withSum(f);
      };

      // #331 DEBUG log, 2026-10-06. Byte for byte from the log.
      const INFO_19 = hex('12 13 ff 54 0b 04 00 07 ff 15 0f 27 00 00 05 03 e0 6f 2f');
      const INFO = which === 'cs10k' ? INFO_CS10K : INFO_19;
      const READY = hex('14 0b ff 01 00 01 00 00 00 00 20');
      const CONFIG_REQ = hex('21 05 ff 01 26');
      const MEASURING = hex('10 14 01 00 11 1e 05 00 00 00 00 00 00 00 00 00 00 00 00 59');
      const STABLE = hex('10 14 01 01 11 1e 05 00 00 00 00 00 00 00 00 00 00 00 00 5a');
      const END_MARKER = hex('23 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 23');
      // Derived from the captured frames: payload zeroed, checksum recomputed.
      // The captured payload is the person's body composition, which nothing
      // here decodes. Kept as captured: [0] and [1] of every frame, [2] on
      // 0x15/0x16, part 1's [2], status [3] and weight [5..6], and the part byte
      // [4] of each part. On parts 2 and 3, [2..3] is payload and was zeroed.
      const PART1 = withSum(hex('10 14 01 02 31 1e 05' + ' 00'.repeat(13)));
      const PART2 = withSum(hex('10 14 00 00 32' + ' 00'.repeat(15)));
      const PART3 = withSum(hex('10 14 00 00 33' + ' 00'.repeat(15)));
      const COMP_15 = withSum(hex('15 10 ff' + ' 00'.repeat(13)));
      const DONE_16 = withSum(hex('16 10 ff' + ' 00'.repeat(13)));

      const WEIGHT = { weight: 76.85, impedance: 0 };

      /** Hand-driven session under fake timers; the caller owns useFakeTimers. */
      async function openSession(
        adapter: QnScaleAdapter,
        info: Buffer = INFO,
        frames: { ready?: Buffer; configReq?: Buffer } = { ready: READY, configReq: CONFIG_REQ },
      ): Promise<number[][]> {
        const writes: number[][] = [];
        const ctx = {
          write: async (_uuid: string, data: Buffer | number[]) => {
            writes.push([...data]);
          },
          read: async () => Buffer.alloc(0),
          subscribe: async () => {},
          profile: defaultProfile({ lastKnownWeight: 76 }),
          deviceAddress: '',
          availableChars: new Set<string>(),
        } as unknown as ConnectionContext;
        adapter.onSessionStart?.();
        await adapter.onConnected(ctx);
        adapter.parseNotification(info);
        if (frames.ready) adapter.parseNotification(frames.ready);
        if (frames.configReq) adapter.parseNotification(frames.configReq);
        await vi.advanceTimersByTimeAsync(2000);
        return writes;
      }

      it('fixtures close under the family checksum', () => {
        for (const f of [MEASURING, STABLE, END_MARKER, PART1, PART2, PART3, COMP_15, DONE_16]) {
          expect(hasValidSumChecksum(f)).toBe(true);
        }
      });

      it.each([
        ['the reporter config (qn_weight_ack on)', { qnWeightAck: true }],
        ['the default config', {}],
      ])(
        'reads the stable weight as a provisional reading and writes nothing, with %s',
        async (_name, config) => {
          vi.useFakeTimers();
          try {
            const adapter = makeAdapter();
            adapter.configure(config);
            const writes = await openSession(adapter);
            const before = writes.length;

            expect(adapter.parseNotification(MEASURING)).toBeNull();
            expect(adapter.completionHoldMs).toBeUndefined();
            const reading = adapter.parseNotification(STABLE);
            expect(reading).toEqual(WEIGHT);
            expect(adapter.completionHoldMs).toBe(NINETEEN_BYTE_RESULT_HOLD_MS);
            expect(adapter.isFinal(reading!)).toBe(false);
            expect(adapter.isComplete(reading!)).toBe(true);

            await vi.advanceTimersByTimeAsync(0);
            // No 0x1F stable ack, no A2 echo: the logged weigh-in had neither.
            expect(writes.slice(before)).toEqual([]);
          } finally {
            vi.useRealTimers();
          }
        },
      );

      it('publishes the held weight on 0x16, final, and nothing else of the weigh-in', async () => {
        vi.useFakeTimers();
        const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
        try {
          const adapter = makeAdapter();
          adapter.configure({ qnWeightAck: true });
          const writes = await openSession(adapter);
          const before = writes.length;
          warn.mockClear();

          const sequence: [string, Buffer][] = [
            ['measuring', MEASURING],
            ['stable', STABLE],
            ['marker', END_MARKER],
            ['part1', PART1],
            ['part2', PART2],
            ['part3', PART3],
            ['0x15', COMP_15],
            ['0x16', DONE_16],
          ];
          const returned: string[] = [];
          const pending: Record<string, boolean> = {};
          const readings: Record<string, ReturnType<QnScaleAdapter['parseNotification']>> = {};
          for (const [name, frame] of sequence) {
            const r = adapter.parseNotification(frame);
            if (r) returned.push(name);
            readings[name] = r;
            // Optional call: on the code before D037 the method does not exist,
            // and this test has to fail on the readings, not on a TypeError.
            pending[name] = adapter.isCompositionPending?.() === true;
          }

          expect(returned).toEqual(['stable', 'part1', '0x16']);
          expect(readings['0x16']).toEqual(WEIGHT);
          expect(adapter.isFinal(readings.stable!)).toBe(false);
          expect(adapter.isFinal(readings.part1!)).toBe(false);
          expect(adapter.isFinal(readings['0x16']!)).toBe(true);
          // Pending over the whole BIA, from the stable weight to 0x16, not only
          // across the result block: the hold only asks when its window ends.
          expect(pending).toEqual({
            measuring: false,
            stable: true,
            marker: true,
            part1: true,
            part2: true,
            part3: true,
            '0x15': true,
            '0x16': false,
          });
          // A continuation part read as a first part would trip the [2] warning.
          expect(warn).not.toHaveBeenCalled();

          await vi.advanceTimersByTimeAsync(20_000);
          expect(writes.slice(before)).toEqual([]);
        } finally {
          warn.mockRestore();
          vi.useRealTimers();
        }
      });

      // Continuation parts carry payload at [2..3] and [5..6] too, so they must be
      // skipped on the part byte before the first-part checks run. This one is
      // shaped like a stable first part in every byte those checks look at.
      it('skips a continuation part whose payload looks like a stable weight', async () => {
        vi.useFakeTimers();
        const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
        try {
          const adapter = makeAdapter();
          await openSession(adapter);
          warn.mockClear();
          adapter.parseNotification(STABLE);
          adapter.parseNotification(END_MARKER);
          adapter.parseNotification(PART1);

          // PART2 with [2..3] = 01 01 and [5..6] = 0x2000 (81.92 kg).
          const lookalike = patched(patched(PART2, 2, 0x01, 0x01), 5, 0x20, 0x00);
          expect(adapter.parseNotification(lookalike)).toBeNull();
          expect(adapter.completionHoldMs).toBe(NINETEEN_BYTE_RESULT_HOLD_MS);
          expect(warn).not.toHaveBeenCalled();
          // The weight 0x16 publishes is still the stable one.
          expect(adapter.parseNotification(DONE_16)).toEqual(WEIGHT);
        } finally {
          warn.mockRestore();
          vi.useRealTimers();
        }
      });

      // The log: `23 00 .. 00 23` read as an empty stored record, and 3 s later
      // the re-query `22 06 ff 00 03 2a` into a finished weigh-in. Per the
      // vendor's published SDK the 0x23 is the "no stored weigh-ins" answer to
      // that same 0x22.
      it('does not re-send 0x22 after the "no stored weigh-ins" answer', async () => {
        vi.useFakeTimers();
        try {
          const adapter = makeAdapter();
          adapter.configure({ qnWeightAck: true });
          const writes = await openSession(adapter);
          expect(writes.filter((w) => w[0] === 0x22)).toHaveLength(1);

          adapter.parseNotification(STABLE);
          expect(adapter.parseNotification(END_MARKER)).toBeNull();
          await vi.advanceTimersByTimeAsync(20_000);
          expect(writes.filter((w) => w[0] === 0x22)).toHaveLength(1);
        } finally {
          vi.useRealTimers();
        }
      });

      // Per the vendor's published SDK only the part count in [4] decides
      // whether a 0x23 holds a stored record; with 0 parts it is the "none"
      // answer whatever else it carries. Neither it nor a 0x23 that fails its
      // checksum is answered with another 0x22, which is the same request again.
      it('reads a 0x23 with no parts as "no stored weigh-ins", without a re-query', async () => {
        vi.useFakeTimers();
        const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
        try {
          const adapter = makeAdapter();
          const writes = await openSession(adapter);
          adapter.parseNotification(STABLE);
          // The marker with one payload byte set: still 0 parts at [4].
          expect(adapter.parseNotification(patched(END_MARKER, 5, 0x01))).toBeNull();
          const lines = debug.mock.calls.map((c) => String(c[0]));
          expect(lines).toContain(
            'QN: 0x23 with no parts: the scale holds no stored weigh-ins (#331)',
          );
          await vi.advanceTimersByTimeAsync(20_000);
          expect(writes.filter((w) => w[0] === 0x22)).toHaveLength(1);
        } finally {
          debug.mockRestore();
          vi.useRealTimers();
        }
      });

      // With [1..18] all zero the sum is 0x23, so only the checksum tells
      // `23 00 .. 00 24` from the "none" answer.
      it('drops a 0x23 with a bad checksum, without a re-query', async () => {
        vi.useFakeTimers();
        const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
        try {
          const adapter = makeAdapter();
          const writes = await openSession(adapter);
          adapter.parseNotification(STABLE);
          const bad = Buffer.from(END_MARKER);
          bad[19] = 0x24;
          expect(adapter.parseNotification(bad)).toBeNull();
          const lines = debug.mock.calls.map((c) => String(c[0]));
          expect(lines.some((l) => l.includes('not a stored-record part dropped'))).toBe(true);
          await vi.advanceTimersByTimeAsync(20_000);
          expect(writes.filter((w) => w[0] === 0x22)).toHaveLength(1);
        } finally {
          debug.mockRestore();
          vi.useRealTimers();
        }
      });

      // Before the stream as well. No log shows the scale answering before it
      // measures; even so the answer is never re-queried (#331).
      it('reads the "no stored weigh-ins" answer before the stream without a re-query', async () => {
        vi.useFakeTimers();
        try {
          const adapter = makeAdapter();
          const writes = await openSession(adapter);
          expect(adapter.parseNotification(END_MARKER)).toBeNull();
          await vi.advanceTimersByTimeAsync(20_000);
          expect(writes.filter((w) => w[0] === 0x22)).toHaveLength(1);
        } finally {
          vi.useRealTimers();
        }
      });

      it('drops a stable frame with a bad checksum', async () => {
        vi.useFakeTimers();
        try {
          const adapter = makeAdapter();
          await openSession(adapter);
          const bad = Buffer.from(STABLE);
          bad[19] ^= 0x01;
          expect(adapter.parseNotification(bad)).toBeNull();
          expect(adapter.completionHoldMs).toBeUndefined();
        } finally {
          vi.useRealTimers();
        }
      });

      it('drops a stable frame with an unknown status', async () => {
        vi.useFakeTimers();
        try {
          const adapter = makeAdapter();
          await openSession(adapter);
          expect(adapter.parseNotification(patched(STABLE, 3, 0x03))).toBeNull();
          expect(adapter.completionHoldMs).toBeUndefined();
        } finally {
          vi.useRealTimers();
        }
      });

      // [2] is the scale's user slot per the vendor's published SDK, not a unit
      // (#331): a weigh-in the scale assigned to another slot is still read.
      it('reads the weight of a weigh-in on another user slot, without a warning', async () => {
        vi.useFakeTimers();
        const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
        try {
          const adapter = makeAdapter();
          await openSession(adapter);
          const slot2 = patched(STABLE, 2, 0x02);
          const reading = adapter.parseNotification(slot2);
          expect(reading).toEqual(WEIGHT);
          expect(adapter.isFinal(reading!)).toBe(false);
          expect(adapter.completionHoldMs).toBe(NINETEEN_BYTE_RESULT_HOLD_MS);
          expect(warn).not.toHaveBeenCalled();
        } finally {
          warn.mockRestore();
          vi.useRealTimers();
        }
      });

      // Same bounds as the extended result frames: exclusive, so 5.00 kg is out.
      it.each([
        ['2.56 kg', 0x0100, null],
        ['5.00 kg', 0x01f4, null],
        ['5.01 kg', 0x01f5, { weight: 5.01, impedance: 0 }],
      ])('reads a stable %s frame as %j', async (_name, raw, expected) => {
        vi.useFakeTimers();
        try {
          const adapter = makeAdapter();
          await openSession(adapter);
          const frame = patched(STABLE, 5, raw >> 8, raw & 0xff);
          expect(adapter.parseNotification(frame)).toEqual(expected);
        } finally {
          vi.useRealTimers();
        }
      });

      it.each([
        ['index 0', 0x10],
        ['index past the count', 0x12],
        ['a count of 0', 0x01],
      ])('drops a stable frame whose part byte has %s', async (_name, part) => {
        vi.useFakeTimers();
        const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
        try {
          const adapter = makeAdapter();
          await openSession(adapter);
          expect(adapter.parseNotification(patched(STABLE, 4, part))).toBeNull();
          expect(adapter.completionHoldMs).toBeUndefined();
          // Index past the count would otherwise pass as a continuation part,
          // also null, so the line is what tells the guard apart.
          const lines = debug.mock.calls.map((c) => String(c[0]));
          const byte = part.toString(16).padStart(2, '0');
          expect(lines).toContain(`QN: 20-byte frame with part byte 0x${byte} dropped (#331)`);
        } finally {
          debug.mockRestore();
          vi.useRealTimers();
        }
      });

      it('publishes nothing on a 0x16 that follows no stable weight', async () => {
        vi.useFakeTimers();
        try {
          const adapter = makeAdapter();
          await openSession(adapter);
          adapter.parseNotification(MEASURING);
          expect(adapter.parseNotification(DONE_16)).toBeNull();
        } finally {
          vi.useRealTimers();
        }
      });

      it('starts the next session with nothing held', async () => {
        vi.useFakeTimers();
        try {
          const adapter = makeAdapter();
          await openSession(adapter);
          adapter.parseNotification(STABLE);
          adapter.onSessionEnd();
          adapter.onSessionStart();
          expect(adapter.completionHoldMs).toBeUndefined();
          expect(adapter.isCompositionPending()).toBe(false);
        } finally {
          vi.useRealTimers();
        }
      });

      // Scope: every other dialect, and the 19-byte one without a stream, stays
      // as it was. These pass on the code before D037 as well.
      // With ble.qn_result_ack as well: it is for the 19-byte stream only.
      describe.each(
        which === 'va19'
          ? [
              ['by default', {}],
              ['with ble.qn_result_ack', { qnResultAck: true }],
            ]
          : [],
      )('other dialects are untouched, %s', (_label, config: AdapterRuntimeConfig) => {
        it('extended: a GE-shaped stable 20-byte frame is still not read or answered', async () => {
          const adapter = makeAdapter();
          adapter.configure(config);
          const writes = await driveHandshake(adapter, makeExtendedScaleInfo());
          const before = writes.length;
          // GE_LIVE (#235) with [3] 00 -> 01 and its checksum recomputed.
          expect(adapter.parseNotification(patched(GE_LIVE, 3, 0x01))).toBeNull();
          await Promise.resolve();
          expect(writes.slice(before)).toEqual([]);
          expect(adapter.completionHoldMs).toBeUndefined();
        });

        it('18-byte es26m: the barefoot frame still reads weight and impedance at once', async () => {
          const adapter = makeAdapter();
          adapter.configure(config);
          await driveHandshake(adapter, makeEs26mScaleInfo());
          const reading = adapter.parseNotification(
            hex('10 0e ff 01 02 26 39 01 f5 01 f3 01 34 9e'),
          );
          expect(reading).not.toBeNull();
          expect(reading!.weight).toBeCloseTo(97.85);
          expect(reading!.impedance).toBe(501);
          expect(adapter.completionHoldMs).toBeUndefined();
          // As waitForRawReading asks it; before D037 the method did not exist.
          const final = adapter.isFinal ? adapter.isFinal(reading!) : true;
          expect(final).toBe(true);
        });

        it('18-byte es26m: the 0x23 marker shape still triggers the re-query', async () => {
          vi.useFakeTimers();
          try {
            const adapter = makeAdapter();
            adapter.configure(config);
            const writes = await openSession(adapter, makeEs26mScaleInfo(), {});
            const starts = writes.filter((w) => w[0] === 0x22).length;
            expect(adapter.parseNotification(END_MARKER)).toBeNull();
            await vi.advanceTimersByTimeAsync(3000);
            expect(writes.filter((w) => w[0] === 0x22)).toHaveLength(starts + 1);
          } finally {
            vi.useRealTimers();
          }
        });

        it.each([
          ['classic', 'classic'],
          ['19-byte with no 20-byte stream', '19'],
        ])('%s: 0x15 and 0x16 still reach the ignore branch', (_name, which) => {
          const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
          try {
            const adapter = makeAdapter();
            adapter.configure(config);
            adapter.onSessionStart();
            if (which === 'classic') {
              const info = Buffer.alloc(11);
              info[0] = 0x12;
              info[2] = 0xab;
              info[10] = 1;
              adapter.parseNotification(info);
            } else {
              adapter.parseNotification(INFO);
            }
            expect(adapter.parseNotification(COMP_15)).toBeNull();
            expect(adapter.parseNotification(DONE_16)).toBeNull();
            const ignored = debug.mock.calls
              .map((c) => String(c[0]))
              .filter((l) => l.startsWith('QN: ignoring frame'));
            expect(ignored).toEqual([
              `QN: ignoring frame opcode=0x15 len=16 hex=${COMP_15.toString('hex')}`,
              `QN: ignoring frame opcode=0x16 len=16 hex=${DONE_16.toString('hex')}`,
            ]);
          } finally {
            debug.mockRestore();
          }
        });
      });

      // What only the CS10K row can show: the 0x12 decides, so each of these
      // is paired with the same frames behind a CS10E 0x12 (#530).
      if (which === 'cs10k') {
        // The CS10E's real 0x12 (#331, [18] 0xeb sets the dynamic-package bit) and
        // its one-part 0xB1 of 92.9 kg, both from the 2026-11-04 log.
        const INFO_CS10E = INFO_CS10E_1104;
        const B1_CS10E = B1_CS10E_1104;
        const NOW = new Date('2026-11-09T10:00:00Z');

        const debugLines = () => {
          const spy = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
          return {
            lines: (): string[] => spy.mock.calls.map((c) => String(c[0])),
            restore: () => spy.mockRestore(),
          };
        };

        // The same stream behind a CS10E 0x12 is the extended dialect's: a stable
        // frame is not a reading there, and D096 relies on that.
        it('reads nothing from the same stream behind a CS10E 0x12', async () => {
          vi.useFakeTimers();
          try {
            const adapter = makeAdapter();
            adapter.configure({ qnWeightAck: true });
            await openSession(adapter, INFO_CS10E);
            expect(adapter.parseNotification(MEASURING)).toBeNull();
            expect(adapter.parseNotification(STABLE)).toBeNull();
            expect(adapter.completionHoldMs).toBeUndefined();
            expect(adapter.parseNotification(DONE_16)).toBeNull();
          } finally {
            vi.useRealTimers();
          }
        });

        // A 0x23 behind a CS10E 0x12 is read in the VA layout, and the empty one
        // is asked for again; the CS10K's is the 19-byte answer "none".
        it('answers the empty 0x23 with a re-query behind a CS10E 0x12, not behind the CS10K', async () => {
          vi.useFakeTimers();
          try {
            const run = async (info: Buffer) => {
              const adapter = makeAdapter();
              adapter.configure({ qnWeightAck: true });
              const writes = await openSession(adapter, info);
              const queries = () => writes.filter((w) => w[0] === 0x22).length;
              const first = queries();
              adapter.parseNotification(STABLE);
              adapter.parseNotification(END_MARKER);
              await vi.advanceTimersByTimeAsync(3500);
              return queries() - first;
            };
            expect(await run(INFO_CS10E)).toBeGreaterThan(0);
            expect(await run(INFO_CS10K)).toBe(0);
          } finally {
            vi.useRealTimers();
          }
        });

        // The handshake is the extended one on both, so what the scale hears is
        // the same. The 0x20 time sync carries the clock, hence one fixed time.
        it('writes what it writes behind a CS10E 0x12 with the vendor visit key', async () => {
          vi.useFakeTimers();
          try {
            const run = async (info: Buffer) => {
              vi.setSystemTime(NOW);
              const adapter = makeAdapter();
              adapter.configure({ qnUserKey: 1000 });
              return openSession(adapter, info);
            };
            const cs10e = await run(INFO_CS10E);
            const cs10k = await run(INFO_CS10K);
            expect(cs10k.length).toBeGreaterThan(0);
            expect(cs10k).toEqual(cs10e);
          } finally {
            vi.useRealTimers();
          }
        });

        it('still reads a one-part 0xB1 as the final weigh-in', async () => {
          vi.useFakeTimers();
          try {
            const adapter = makeAdapter();
            adapter.configure({ qnWeightAck: true });
            await openSession(adapter, INFO_CS10K);
            const reading = adapter.parseNotification(B1_CS10E);
            expect(reading).toMatchObject({ weight: 92.9, impedance: 0 });
            expect(adapter.isFinal(reading!)).toBe(true);
          } finally {
            vi.useRealTimers();
          }
        });

        it('names the missing bit once per scale-info frame, with the byte it read', async () => {
          vi.useFakeTimers();
          const debug = debugLines();
          try {
            const adapter = makeAdapter();
            await openSession(adapter, INFO_CS10K);
            const line =
              'QN: 20-byte scale-info frame without the dynamic-package bit ([18] 0x0b): ' +
              'reading the weigh-in as the 19-byte dialect sends it (#530)';
            expect(debug.lines().filter((l) => l === line)).toHaveLength(1);
            // A proxy that delivers the 0x12 twice: the flag stays, both are logged.
            adapter.parseNotification(INFO_CS10K);
            expect(debug.lines().filter((l) => l === line)).toHaveLength(2);
            expect(debug.lines().filter((l) => l.startsWith('QN: scale info (20B'))).toHaveLength(
              2,
            );
            expect(adapter.parseNotification(STABLE)).toEqual(WEIGHT);

            debug.restore();
            const other = debugLines();
            await openSession(makeAdapter(), INFO_CS10E);
            expect(other.lines().some((l) => l.includes('dynamic-package bit'))).toBe(false);
            other.restore();
          } finally {
            debug.restore();
            vi.useRealTimers();
          }
        });

        // A scale that sets the bit and still sends the three-part block would
        // lose its weigh-in; one line per session tells the reporter's log.
        it('logs a status-02 result block behind a CS10E 0x12 once, and not behind the CS10K', async () => {
          vi.useFakeTimers();
          const debug = debugLines();
          try {
            const triage =
              'QN: 20-byte result block in a session whose scale-info frame sets the ' +
              'dynamic-package bit, not read; please report this log on #530';
            const adapter = makeAdapter();
            await openSession(adapter, INFO_CS10E);
            // PART1 with its checksum broken is noise, not a block: no line.
            const damaged = Buffer.from(PART1);
            damaged[damaged.length - 1] ^= 0xff;
            adapter.parseNotification(damaged);
            expect(debug.lines().filter((l) => l === triage)).toHaveLength(0);
            adapter.parseNotification(PART1);
            adapter.parseNotification(PART2);
            adapter.parseNotification(PART1);
            expect(debug.lines().filter((l) => l === triage)).toHaveLength(1);

            debug.restore();
            const other = debugLines();
            const cs10k = makeAdapter();
            await openSession(cs10k, INFO_CS10K);
            cs10k.parseNotification(PART1);
            expect(other.lines().some((l) => l.includes('please report this log on #530'))).toBe(
              false,
            );
            other.restore();
          } finally {
            debug.restore();
            vi.useRealTimers();
          }
        });
      }
    });

    // Every anchor frame a capture shows, rebuilt from its weight. 74.05 and
    // 71.85 sit on the Math.round boundary (7404.999... and 7184.999...).
    it('rebuilds the captured anchor frames byte for byte', () => {
      // #331 Android btsnoop, 2026-09-29.
      expect(buildMeasurementTrigger(74.05)).toEqual([0xa2, 0x06, 0x01, 0x1c, 0xed, 0xb2]);
      // #75 Android btsnoop of the same unit, a month earlier.
      expect(buildMeasurementTrigger(71.85)).toEqual([0xa2, 0x06, 0x01, 0x1c, 0x11, 0xd6]);
      // #331 iOS transcript.
      expect(buildMeasurementTrigger(88.45)).toEqual([0xa2, 0x06, 0x01, 0x22, 0x8d, 0x58]);
    });

    it('rounds the anchor to the nearest 10 g and keeps the frame well formed', () => {
      expect(buildMeasurementTrigger(76.004)).toEqual([0xa2, 0x06, 0x01, 0x1d, 0xb0, 0x76]);
      expect(buildMeasurementTrigger(76.006)).toEqual([0xa2, 0x06, 0x01, 0x1d, 0xb1, 0x77]);
    });

    it('clamps an out-of-range anchor instead of emitting a malformed frame', () => {
      const huge = buildMeasurementTrigger(10_000);
      expect(huge).toEqual([0xa2, 0x06, 0x01, 0xff, 0xff, 0xa7]);
      const negative = buildMeasurementTrigger(-5);
      expect(negative).toEqual([0xa2, 0x06, 0x01, 0x00, 0x00, 0xa9]);
      for (const t of [huge, negative]) {
        expect(t[5]).toBe(t.slice(0, 5).reduce((a, b) => a + b, 0) & 0xff);
      }
    });

    // #320: the nameless fallback keys on serviceUuids, so it can claim a
    // 1byone/Eufy device on a transport that delivers no local name. That shape
    // has no QN write characteristic at all, so the handshake cannot work and
    // the session used to end in two failed writes explaining nothing.
    it('warns when the discovered characteristics are the 1byone layout', async () => {
      const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      try {
        const adapter = makeAdapter();
        await adapter.onConnected({
          write: async () => {},
          read: async () => Buffer.alloc(0),
          subscribe: async () => {},
          profile: defaultProfile(),
          deviceAddress: '',
          // fff1 + fff4, never fff2: the 1byone signature.
          availableChars: new Set([uuid16(0xfff1), uuid16(0xfff4)]),
        } as unknown as ConnectionContext);
        const msg = warn.mock.calls.flat().join(' ');
        expect(msg).toContain('1byone/Eufy layout');
        expect(msg).toContain('#320');
      } finally {
        warn.mockRestore();
      }
    });

    it('does not warn about the 1byone layout when a QN write characteristic exists', async () => {
      const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      try {
        const adapter = makeAdapter();
        await adapter.onConnected({
          write: async () => {},
          read: async () => Buffer.alloc(0),
          subscribe: async () => {},
          profile: defaultProfile(),
          deviceAddress: '',
          // A genuine QN scale that also exposes fff4 keeps its own fff2.
          availableChars: new Set([uuid16(0xfff1), uuid16(0xfff2), uuid16(0xfff4)]),
        } as unknown as ConnectionContext);
        expect(warn.mock.calls.flat().join(' ')).not.toContain('1byone/Eufy layout');
      } finally {
        warn.mockRestore();
      }
    });

    it('does not send the trigger on the ES-26M dialect', async () => {
      const adapter = makeAdapter();
      const writes = await driveHandshake(adapter, makeEs26mScaleInfo());
      const startIndex = writes.findIndex((w) => w[0] === 0x22);
      expect(startIndex).toBeGreaterThanOrEqual(0);
      expect(writes.slice(startIndex + 1).filter((w) => w[0] === 0xa2)).toHaveLength(0);
    });

    it('does not send the trigger on the classic dialect', async () => {
      const adapter = makeAdapter();
      const info = Buffer.alloc(11);
      info[0] = 0x12;
      info[2] = 0xab;
      info[10] = 1;
      const writes = await driveHandshake(adapter, info);
      const startIndex = writes.findIndex((w) => w[0] === 0x22);
      expect(startIndex).toBeGreaterThanOrEqual(0);
      expect(writes.slice(startIndex + 1).filter((w) => w[0] === 0xa2)).toHaveLength(0);
    });

    // The trigger is a different frame from the A2 user profile sent at ready
    // time, so the profile must still go out exactly once, before START.
    it('keeps the ready-time A2 user profile distinct from the trigger', async () => {
      const adapter = makeAdapter();
      const writes = await driveHandshake(adapter, makeExtendedScaleInfo());
      const startIndex = writes.findIndex((w) => w[0] === 0x22);
      const beforeStart = writes.slice(0, startIndex).filter((w) => w[0] === 0xa2);
      expect(beforeStart).toHaveLength(1);
      expect(beforeStart[0][3]).toBe(0x32);
      expect(beforeStart[0][4]).toBe(30); // defaultProfile age
    });

    it('keeps the long-frame impedance grace path on the extended dialect', () => {
      const adapter = makeAdapter();
      adapter.parseNotification(makeExtendedScaleInfo());
      const stableNoImpedance = Buffer.alloc(14);
      stableNoImpedance[0] = 0x10;
      stableNoImpedance[1] = 0x0e;
      stableNoImpedance[2] = 0xff;
      stableNoImpedance[3] = 0x01;
      stableNoImpedance[4] = 0x02;
      stableNoImpedance.writeUInt16BE(9790, 5);
      // First stable R1=R2=0 frame only starts the grace timer.
      expect(adapter.parseNotification(stableNoImpedance)).toBeNull();
      (
        adapter as unknown as { s: { firstStableNoImpedanceAt: number } }
      ).s.firstStableNoImpedanceAt = Date.now() - 2000;
      const reading = adapter.parseNotification(stableNoImpedance);
      expect(reading).not.toBeNull();
      expect(reading!.weight).toBeCloseTo(97.9);
      expect(reading!.impedance).toBe(0);
    });
  });
});

describe('QN per-session reset ordering (#406)', () => {
  it('clears the previous session before any frame can be parsed', () => {
    const adapter = new QnScaleAdapter();
    // Session 1 learns a long-frame dialect and a protocol byte from its own
    // scale-info frame.
    adapter.onSessionStart?.();
    // A 19-byte 0x12 scale-info frame from an Arboleaf capture: it is what
    // switches the adapter onto the long-frame dialect.
    adapter.parseNotification(
      Buffer.from([
        0x12, 0x13, 0xff, 0x54, 0x0b, 0x04, 0x00, 0x07, 0xff, 0x15, 0x0f, 0x27, 0x00, 0x02, 0x05,
        0x03, 0xe0, 0x6f, 0x31,
      ]),
    );
    const first = adapter as unknown as {
      s: { seenProtocolType: number; kind: string; configSent: boolean; weightScaleFactor: number };
    };
    expect(first.s.kind).toBe('va19');

    adapter.onSessionEnd?.();
    // Session 2 starts. onConnected has NOT run yet, which is the real
    // ordering: subscribeAndInit enables every notify binding before it awaits
    // init, so a frame can arrive in this window.
    adapter.onSessionStart?.();

    expect(first.s.kind).toBe('unknown');
    expect(first.s.configSent).toBe(false);
    expect(first.s.weightScaleFactor).toBe(100);
  });

  // #530: the dynamic-package flag is read from the 0x12 and dies with the session.
  it('clears the dynamic-package flag with the dialect', () => {
    const adapter = makeAdapter();
    const state = adapter as unknown as {
      s: { kind: string; dynamicPackage: boolean | null };
    };
    adapter.onSessionStart?.();
    adapter.parseNotification(INFO_CS10K);
    expect(state.s.kind).toBe('ext20');
    expect(state.s.dynamicPackage).toBe(false);

    adapter.onSessionEnd?.();
    adapter.onSessionStart?.();
    expect(state.s.kind).toBe('unknown');
    expect(state.s.dynamicPackage).toBeNull();
  });

  // The test above checks three fields. This one covers every instance field
  // that is not configuration or a session-boundary value, so a reset dropped
  // from onSessionStart, or a new per-session field added without one, fails
  // here by name. A field that genuinely must survive a session belongs in
  // SURVIVES, with the reason next to it.
  it('resets every per-session field to its constructor value', () => {
    const SURVIVES = new Set([
      // Identity and wiring, fixed for the instance.
      'name',
      'match',
      'charNotifyUuid',
      'charWriteUuid',
      'altCharNotifyUuid',
      'altCharWriteUuid',
      // Configuration from configure(), not session state.
      'displayUnit',
      'opts',
      'userWeights',
      // Session-boundary values: set by onConnected / onSessionEnd, bumped
      // rather than reset, re-stamped with the current time, or replaced by a
      // fresh promise that cannot equal the constructor's.
      'ctx',
      'sessionGeneration',
      'sessionStartedScaleSeconds',
      'ae01Chain',
      // The answer to this session's profile frame (#501): a fresh promise and
      // its resolver.
      'visitAnswered',
      'answerVisit',
      // Keyed by reading object; an earlier session's reading is never handed
      // back, so there is nothing to clear (#331).
      'provisionalReadings',
      // What a later session's stored records and result blocks are compared
      // with: the newest stored weigh-in reported and the recent live results
      // (#331).
      'ledger',
      // Keyed by reading, like provisionalReadings.
      'scaleComposition',
      // The protocol byte each scale's last 0x12 gave, by address: a session
      // without a 0x12 opens on it (#501).
      'protoByUnit',
    ]);
    vi.useFakeTimers();
    try {
      // The per-session fields live in the adapter's session object (D075).
      expect(Object.keys(new QnScaleAdapter()).filter((k) => !SURVIVES.has(k))).toEqual(['s']);
      const usedAdapter = new QnScaleAdapter();
      const fresh = (new QnScaleAdapter() as unknown as { s: Record<string, unknown> }).s;
      const used = (usedAdapter as unknown as { s: Record<string, unknown> }).s;
      const perSession = Object.keys(fresh).filter((k) => !SURVIVES.has(k));
      // Guards the filter itself: if these vanished, the loop below would
      // silently check nothing.
      expect(perSession).toEqual(
        expect.arrayContaining([
          'seenProtocolType',
          'weightScaleFactor',
          'kind',
          'extendedResultEmitted',
          'historyResponseSent',
          'timeSyncSent',
          'firstStableNoImpedanceAt',
          'fallbackTimer',
          'storedRetryTimer',
        ]),
      );

      // Dirty every per-session field with a value its constructor never has.
      for (const key of perSession) {
        const v = fresh[key];
        if (key.endsWith('Timer')) used[key] = setTimeout(() => {}, 60_000);
        else if (typeof v === 'boolean') used[key] = !v;
        else if (typeof v === 'number') used[key] = v + 7;
        else if (typeof v === 'string') used[key] = `${v}-dirty`;
        else if (v === null) used[key] = key === 'ae02Subscribe' ? Promise.resolve(true) : 12345;
        else if (v instanceof Set) used[key] = new Set([7]);
        else if (Array.isArray(v)) used[key] = [7];
        else throw new Error(`no dirty value for field ${key} (${typeof v}); extend this test`);
      }

      usedAdapter.onSessionStart();

      const next = (usedAdapter as unknown as { s: Record<string, unknown> }).s;
      for (const key of perSession) {
        expect({ [key]: next[key] }).toEqual({ [key]: fresh[key] });
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('buildUserProfileFrame (#331)', () => {
  // Both vendor-app captures, different apps and scales (#331, #235).
  it('reproduces the GE and Arboleaf app profile frames', () => {
    expect(buildUserProfileFrame(51, 182)).toEqual([
      0xa0, 0x0d, 0x02, 0x01, 0x03, 0xe8, 0x00, 0x33, 0x07, 0x1c, 0x04, 0x02, 0xf7,
    ]);
    expect(buildUserProfileFrame(26, 193)).toEqual([
      0xa0, 0x0d, 0x02, 0x01, 0x03, 0xe8, 0x00, 0x1a, 0x07, 0x8a, 0x04, 0x02, 0x4c,
    ]);
  });

  // ble.qn_algorithm (#331): [10] as given, without the athlete step.
  it('puts the algorithm option at [10] in place of the default and the athlete step', () => {
    const plain = buildUserProfileFrame(51, 182);
    for (const athlete of [false, true]) {
      const set = buildUserProfileFrame(51, 182, 'male', { athlete, algorithm: 7 });
      expect(set[10]).toBe(0x07);
      expect([...set.slice(0, 10), ...set.slice(11, 12)]).toEqual([
        ...plain.slice(0, 10),
        ...plain.slice(11, 12),
      ]);
      expect(hasValidSumChecksum(set)).toBe(true);
    }
    expect(buildUserProfileFrame(51, 182, 'male', { algorithm: 4 })).toEqual(plain);
    expect(buildUserProfileFrame(51, 182, 'male', { algorithm: 0 })[10]).toBe(0x00);
  });

  // [6] is the sex per the vendor's published SDK (0 male, 1 female). Both
  // captures are of men; before #331 every profile went out as male.
  it('sends the sex at [6], 0 for male and 1 for female', () => {
    const male = buildUserProfileFrame(51, 182, 'male');
    expect(male).toEqual(buildUserProfileFrame(51, 182));
    const female = buildUserProfileFrame(51, 182, 'female');
    expect(female[6]).toBe(0x01);
    expect(female.slice(0, 6)).toEqual(male.slice(0, 6));
    expect(female.slice(7, 12)).toEqual(male.slice(7, 12));
    expect(female[12]).toBe((male[12] + 1) & 0xff);
  });

  it('clamps the age to a byte', () => {
    const f = buildUserProfileFrame(300, 182.04);
    expect(f[7]).toBe(0xff);
    expect([f[8], f[9]]).toEqual([0x07, 0x1c]);
  });

  // #501, D119: the vendor app sends the profile's height in whole centimetres,
  // as millimetres (cm x 10); a fraction of a centimetre is rounded, never sent.
  it('sends the height in whole centimetres, as millimetres', () => {
    const whole = buildUserProfileFrame(51, 182);
    // 182.4 and 181.6 are 182 cm; 71.7 in is 182.118 cm, which the old
    // millimetre rounding sent as 1821.
    for (const cm of [182.4, 181.6, 182.04, 71.7 * 2.54]) {
      const f = buildUserProfileFrame(51, cm);
      expect([f[8], f[9]]).toEqual([0x07, 0x1c]);
      expect(f).toEqual(whole);
    }
  });

  it('rounds half a centimetre up and stays on a multiple of ten', () => {
    const mm = (cm: number): number => {
      const f = buildUserProfileFrame(51, cm);
      return (f[8] << 8) | f[9];
    };
    expect(mm(177.5)).toBe(1780);
    expect(mm(177.49)).toBe(1770);
    // 75 in is 190.5 cm.
    expect(mm(75 * 2.54)).toBe(1910);
    expect(mm(177)).toBe(1770);
  });

  it('clamps the height to the frame and keeps its checksum', () => {
    const mm = (cm: number): number => {
      const f = buildUserProfileFrame(51, cm);
      expect(hasValidSumChecksum(f)).toBe(true);
      return (f[8] << 8) | f[9];
    };
    expect(mm(1e9)).toBe(0xffff);
    expect(mm(-5)).toBe(0);
  });

  it("falls back to openScale's age and height for a non-finite input", () => {
    const f = buildUserProfileFrame(Number.NaN, Number.POSITIVE_INFINITY);
    expect(f[7]).toBe(33);
    expect((f[8] << 8) | f[9]).toBe(1720);
  });

  // [4..5] is the user key (#463). openScale's constant frame is this builder
  // with key 8 and openScale's own profile, byte for byte.
  it("builds openScale's constant frame from key 8 and its profile", () => {
    expect(buildUserProfileFrame(33, 172, 'male', { key: 0x0008 })).toEqual([
      0xa0, 0x0d, 0x02, 0x01, 0x00, 0x08, 0x00, 0x21, 0x06, 0xb8, 0x04, 0x02, 0x9d,
    ]);
    expect(buildUserProfileFrame(51, 182, 'male', { key: 1234 }).slice(4, 6)).toEqual([0x04, 0xd2]);
  });

  // Derived from the GE capture, not captured: the vendor's published SDK adds
  // 10 to the algorithm byte for an athlete (4 -> 14), and that is the only
  // byte that moves besides the checksum.
  it('adds 10 to the algorithm byte for an athlete', () => {
    const ge = [0xa0, 0x0d, 0x02, 0x01, 0x03, 0xe8, 0x00, 0x1a, 0x07, 0x8a, 0x04, 0x02, 0x4c];
    expect(buildUserProfileFrame(26, 193, 'male', { athlete: false })).toEqual(ge);
    expect(buildUserProfileFrame(26, 193, 'male', { athlete: true })).toEqual([
      0xa0, 0x0d, 0x02, 0x01, 0x03, 0xe8, 0x00, 0x1a, 0x07, 0x8a, 0x0e, 0x02, 0x56,
    ]);
  });
});

describe('infoDynamicPackage (#530)', () => {
  // Byte 18 of every 20-byte 0x12 seen so far, with the scale it came from.
  it.each([
    ['Arboleaf CS10K (#530), bit clear', INFO_CS10K, false],
    ['Arboleaf CS10E (#331)', INFO_CS10E_1104, true],
    ['Arboleaf CS10G (#501)', INFO_501, true],
    ['GE CS 10 G (#235)', INFO_GE_235, true],
  ])('reads %s', (_name, info, expected) => {
    expect(classifyInfoFrame(info)).toBe('ext20');
    expect(infoDynamicPackage(info)).toBe(expected);
  });

  // The CS10K frame is the log's with the MAC rewritten, so its sum is ours.
  it('closes the rewritten CS10K frame under the family checksum', () => {
    expect(hasValidSumChecksum(INFO_CS10K)).toBe(true);
  });

  // Byte 18 of a 19-byte frame is its checksum, so it says nothing. The first
  // frame has the bit set in that checksum and the second has it clear.
  it.each([
    ['19-byte, checksum with bit 5 set (#331)', INFO_ARBOLEAF_331],
    [
      '19-byte, checksum with bit 5 clear (#331)',
      Buffer.from('1213ff010000000002150f2700000503e06fc9', 'hex'),
    ],
    ['18-byte (#461)', INFO_461],
    ['17-byte classic (#283)', INFO_283],
  ])('has no verdict for the %s frame', (_name, info) => {
    expect(infoDynamicPackage(info)).toBeNull();
  });

  it('has no verdict for a 20-byte frame that does not carry its length', () => {
    const noLength = Buffer.from(INFO_CS10K);
    noLength[1] = 0x00;
    expect(infoDynamicPackage(noLength)).toBeNull();
  });
});

// #569: the QN sessions of the Renpho scale that also advertises with no name,
// from the reporter's DEBUG logs (tests/fixtures/qn/elis-569.ts). The adapter is
// named by the fixture, so this is the session the matching change opens to
// that scale, not proof of the matching (qn-scale matching tests and
// registry-collision.test.ts are).
describe('Renpho SIG scale over QN, captured (#569)', () => {
  it.each([
    ['2026-12-13', session569, '569-nameless-renpho-qn-weigh-in', 82.85, 502, '2008001096b132b1'],
    [
      '2026-12-14',
      session569v145,
      '569-nameless-renpho-qn-weigh-in-v145',
      83.45,
      508,
      '20080034f2b23232',
    ],
  ])(
    'reads the weight and the resistance of %s and writes the host clock as logged',
    async (_day, fixture, key, weight, impedance, timeSync) => {
      const r = await replaySession(freshAdapter(fixture), fixture.traces[key], fixture);
      expect(r.settled.by).toBe('reading');
      expect(r.reading).toEqual({ weight, impedance });
      // The 0x20 write of the log, byte for byte: UTC seconds since 2000 at the
      // first notification.
      expect(r.writes.filter((w) => w.hex.startsWith('2008')).map((w) => w.hex)).toEqual([
        timeSync,
      ]);
      expect(r.payload?.impedance).toBe(impedance);
    },
  );
});

// #530: the whole weigh-in of an Arboleaf CS10K, from the reporter's DEBUG log
// of v1.40.0. Before the fix a 20-byte 0x12 without the dynamic-package bit
// read as the extended dialect and no reading came out.
describe('Arboleaf CS10K session, captured (#530)', () => {
  const trace = session530.traces['530-cs10k-weigh-in'];

  it('carries a valid sum checksum on every frame of the session', () => {
    const steps = trace.steps.filter((s) => s.uuid === 'fff1');
    // 48 frames in the log, 2 of them on AE02.
    expect(steps).toHaveLength(46);
    for (const step of steps) {
      expect(hasValidSumChecksum(Buffer.from(step.hex, 'hex')), step.hex).toBe(true);
    }
  });

  it("settles on the 0x16 with the scale's own composition and the stored record as history", async () => {
    const r = await replaySession(freshAdapter(session530), trace, session530);
    expect(r.settled).toEqual({ by: 'reading', atMs: 22678 });
    expect(r.reading).toMatchObject({ weight: 82.4, impedance: 0 });
    expect(r.reading?.scaleComposition).toBeDefined();
    expect(r.history).toEqual([
      { weight: 81.55, impedance: 0, timestamp: new Date('2026-11-15T06:56:24.000Z') },
    ]);
    expect(r.payload).toMatchObject({
      weight: 82.4,
      impedance: 0,
      bodyFatPercent: 19.5,
      waterPercent: 58,
      muscleMass: 63.04,
      boneMass: 3.3,
      visceralFat: 8,
      bmr: 1802,
      metabolicAge: 27,
      bmi: 26.01,
      physiqueRating: 5,
    });
  });

  it('answers with the handshake of the extended dialect and the profile of the fixture', async () => {
    const r = await replaySession(freshAdapter(session530), trace, session530);
    expect(r.writes.map((w) => [w.uuid, w.hex])).toEqual([
      ['ae01', 'fedcbac00600020101ef'],
      ['fff2', '1309ff01100000002c'],
      ['fff2', '2008ffd0158c32ca'],
      ['ae01', '0270617373'],
      ['ae01', '01cedf8434b5d86a3c591d4fa5632235ca'],
      ['fff2', 'a00d020103e8002806f40402c3'],
      ['fff2', '2206ff00032a'],
      ['fff2', 'a206012328f4'],
      ['fff2', 'a206012328f4'],
    ]);
  });
});

// #331: the one-part 0xB1 of the 20-byte CS10E, in the layout the vendor's
// published SDK reads. Its values are checked against each other only: the
// frame says nothing the test could compare them with otherwise.
describe('decodeExtendedResult (#331)', () => {
  const both = [
    ['the 2026-11-03 frame', B1_CS10E_331],
    ['the 2026-11-04 frame', B1_CS10E_1104],
  ] as const;

  it('reads the public frame at the offsets of the SDK layout', () => {
    expect(decodeExtendedResult(B1_CS10E_331)).toEqual({
      result: {
        slot: 1,
        weight: 93.15,
        original: [345.1, 308.4, 334.5, 299.4, 262.3, 231.9, 258, 227.5, 26.5, 23.2],
        adjusted: [336.9, 301.3, 337.1, 302.7, 262.5, 234.1, 257.6, 228.7, 25.9, 22.5],
        fatPercent: 23.8,
        heartRate: 0,
      },
      composition: {
        bmi: 28.1,
        water: 55,
        muscle: 72.4,
        visceral: 10,
        bodyAge: 41,
        bmr: 1902,
        protein: 17.4,
        heartIndex: 0,
        bone: 3.8,
        lbm: 76.2,
        subcutaneousFat: 20.8,
        skeletalMuscle: 49.2,
        score: 71,
        bodyShape: 7,
      },
      handle: 0,
      bmiFine: 28.12,
      biaType: 1,
    });
  });

  it.each(both)('decodes %s into values that agree with each other', (_name, frame) => {
    const d = decodeExtendedResult(frame)!;
    const { result: r, composition: c } = d;
    // Lean mass and body fat are the two halves of the body, in %.
    expect(Math.abs(c.lbm + r.fatPercent - 100)).toBeLessThanOrEqual(0.15);
    // Muscle is lean mass without bone, both in % of the weight.
    expect(Math.abs(c.lbm - c.bone - c.muscle)).toBeLessThanOrEqual(0.15);
    // The 19-byte dialect's BMR rule: 370 + 21.6 x the fat-free mass.
    const ffm = r.weight * (1 - r.fatPercent / 100);
    expect(Math.abs(370 + 21.6 * ffm - c.bmr)).toBeLessThanOrEqual(2);
    // [115..116] is the BMI to 0.01, [51..52] to 0.1.
    expect(Math.abs(d.bmiFine - c.bmi)).toBeLessThanOrEqual(0.1);
    // Segment impedances: a limb is far above a trunk.
    expect(Math.min(...r.original.slice(0, 8))).toBeGreaterThan(
      5 * Math.max(...r.original.slice(8)),
    );
    expect(Math.min(...r.adjusted.slice(0, 8))).toBeGreaterThan(
      5 * Math.max(...r.adjusted.slice(8)),
    );
  });

  it('gives both frames the same implied height', () => {
    const [a, b] = both.map(([, f]) => decodeExtendedResult(f)!);
    const heightSquared = (d: typeof a): number => d.result.weight / d.bmiFine;
    expect(Math.abs(heightSquared(a) - heightSquared(b))).toBeLessThan(0.005);
  });

  it.each([
    ['the first part of a split record', B1_501],
    ['a later part', B1_501_PART2],
    ['a one-part frame that names two parts', B1_CS10E_TWO_PARTS],
    ['a frame whose [1] is not its length', B1_CS10E_NOT_ITS_LENGTH],
    ['a frame with a bad checksum', Buffer.from([...B1_CS10E_331.subarray(0, -1), 0x00])],
    ['a truncated frame', B1_CS10E_331.subarray(0, 118)],
    ['a 0xB4', B4_501],
  ])('reads nothing from %s', (_what, frame) => {
    expect(decodeExtendedResult(frame)).toBeNull();
  });
});

// #331, D096: the 20-byte dialect's one-part 0xB1 as the source of the body
// composition, only with ble.qn_algorithm in the profile frame.
describe("20-byte dialect: the scale's own body composition (#331)", () => {
  const decoded = decodeExtendedResult(B1_CS10E_331)!;
  const { result: R, composition: C } = decoded;
  // A neutral age and sex; the height is the one the frame's BMI implies, as
  // the scale computes for the height in the profile frame.
  const P = defaultProfile({
    age: 30,
    height: Math.round(Math.sqrt(R.weight / decoded.bmiFine) * 100),
    lastKnownWeight: 90,
  });
  const ALGO = { qnUserKey: 1000, qnAlgorithm: 7 };

  interface Step {
    frame?: Buffer;
    advance?: number;
    /** Options handed to configure() at this point (a reload). */
    configure?: Record<string, unknown>;
  }

  /** The session up to the 0xB1 and the reading it gives. */
  async function weighIn(
    opts: Record<string, unknown>,
    steps: Step[],
    profile: UserProfile = P,
  ): Promise<{ adapter: QnScaleAdapter; reading: ScaleReading | null }> {
    vi.useFakeTimers();
    try {
      const adapter = makeAdapter();
      adapter.configure(opts);
      const ctx = {
        write: async () => {},
        read: async () => Buffer.alloc(0),
        subscribe: async () => {},
        profile,
        deviceAddress: '',
        availableChars: new Set<string>(),
      } as unknown as ConnectionContext;
      adapter.onSessionStart?.();
      await adapter.onConnected(ctx);
      let reading: ScaleReading | null = null;
      for (const step of steps) {
        if (step.configure) adapter.configure(step.configure);
        if (step.frame) reading = adapter.parseNotification(step.frame) ?? reading;
        await vi.advanceTimersByTimeAsync(step.advance ?? 0);
      }
      return { adapter, reading };
    } finally {
      vi.useRealTimers();
    }
  }

  /** The relations of the record the parts join to. */
  const checksOf = (parts: Buffer[]) =>
    extendedResultChecks(decodeExtendedResult(joinExtendedResultParts(parts)!)!);

  const HANDSHAKE: Step[] = [
    { frame: INFO_CS10E_1104, advance: 300 },
    { frame: READY_CS10E_1104, advance: 300 },
    { frame: CONFIG_REQ_CS10E_1104, advance: 300 },
  ];
  /** Accepted, a live frame (status 00) after it, then the result. */
  const ACCEPTED_THEN = (b1: Buffer): Step[] => [
    ...HANDSHAKE,
    { frame: VISIT_OK_CS10E_1104, advance: 100 },
    { frame: LIVE_CS10E_331, advance: 1000 },
    { frame: b1 },
  ];

  /** computeMetrics with the info lines it logged. */
  function metrics(adapter: QnScaleAdapter, reading: ScaleReading, profile: UserProfile = P) {
    const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
    try {
      const payload = adapter.computeMetrics(reading, profile);
      return { payload, lines: info.mock.calls.map((c) => String(c[0])) };
    } finally {
      info.mockRestore();
    }
  }
  const NOT_USED = "QN: the scale's own body composition is not used for this weigh-in: ";
  const USED = "QN: using the scale's own body composition for this weigh-in (#331)";
  const rejected = (lines: string[]): string[] =>
    lines.filter((l) => l.startsWith(NOT_USED)).map((l) => l.slice(NOT_USED.length));
  /** The rest of the line for a 0xB1 sooner than EXT20_RESULT_MIN_MS with no live frame (#501). */
  const NO_LIVE_BEFORE =
    'after it accepted the profile, with no live weight in between, so it most likely ' +
    'measured before that; estimating instead (#331)';

  it("exports the scale's values with ble.qn_algorithm and an accepted profile", async () => {
    const { adapter, reading } = await weighIn(ALGO, ACCEPTED_THEN(B1_CS10E_331));
    expect(reading).not.toBeNull();
    const { payload, lines } = metrics(adapter, reading!);
    expect(lines).toContain(USED);
    const w = reading!.weight;
    expect(payload.bodyFatPercent).toBe(R.fatPercent);
    expect(payload.waterPercent).toBe(C.water);
    expect(payload.muscleMass).toBeCloseTo((C.muscle * w) / 100, 2);
    expect(payload.boneMass).toBeCloseTo((C.bone * w) / 100, 2);
    expect(payload.visceralFat).toBe(C.visceral);
    expect(payload.bmr).toBe(C.bmr);
    expect(payload.metabolicAge).toBe(C.bodyAge);
    expect(payload.skeletalMusclePercent).toBe(C.skeletalMuscle);
    // The segments do not go out.
    expect(Object.keys(payload).filter((k) => /^impedance[A-Z]/.test(k))).toEqual([]);
    assertPayloadRanges(payload);
  });

  it('does not use them without ble.qn_algorithm, and says why', async () => {
    const { adapter, reading } = await weighIn({ qnUserKey: 1000 }, ACCEPTED_THEN(B1_CS10E_331));
    const { payload, lines } = metrics(adapter, reading!);
    expect(lines).not.toContain(USED);
    expect(rejected(lines)).toEqual([
      'the profile frame went out without ble.qn_algorithm, which the 20-byte dialect needs; ' +
        'estimating instead (#331)',
    ]);
    expect(payload.bodyFatPercent).not.toBe(R.fatPercent);
    expect(payload).not.toHaveProperty('skeletalMusclePercent');
  });

  it.each([
    ['0 %', B1_CS10E_SKELETAL_0],
    ['the 0xffff sentinel', B1_CS10E_SKELETAL_FFFF],
  ])('exports the set without a skeletal muscle percentage of %s', async (_what, b1) => {
    const real = await weighIn(ALGO, ACCEPTED_THEN(B1_CS10E_331));
    const { skeletalMusclePercent, ...rest } = metrics(real.adapter, real.reading!).payload;
    expect(skeletalMusclePercent).toBe(C.skeletalMuscle);
    const { adapter, reading } = await weighIn(ALGO, ACCEPTED_THEN(b1));
    const { payload, lines } = metrics(adapter, reading!);
    expect(lines).toContain(USED);
    expect(payload).not.toHaveProperty('skeletalMusclePercent');
    expect(payload).toEqual(rest);
  });

  it('does not use them without a live frame after the acceptance', async () => {
    const { adapter, reading } = await weighIn(ALGO, [
      ...HANDSHAKE,
      { frame: LIVE_CS10E_331, advance: 100 },
      { frame: VISIT_OK_CS10E_1104, advance: 1000 },
      { frame: B1_CS10E_331 },
    ]);
    expect(rejected(metrics(adapter, reading!).lines)).toEqual([
      `the scale sent its result 1.0 s ${NO_LIVE_BEFORE}`,
    ]);
  });

  // A CS10G woken by the person stepping on sends no live frame; its 0xB1
  // comes about 13 s after the acceptance, the length of its BIA (#501).
  /** Accepted, no live frame, the 0xB1 the given time after the acceptance. */
  const NO_LIVE_THEN = (ms: number, first: Step[] = []): Step[] => [
    ...HANDSHAKE,
    ...first,
    { frame: VISIT_OK_CS10E_1104, advance: ms },
    { frame: B1_CS10E_331 },
  ];

  it('uses them without a live frame when the 0xB1 comes 8 s or more after the acceptance', async () => {
    const { adapter, reading } = await weighIn(ALGO, NO_LIVE_THEN(8000));
    expect(adapter.s.measuredAfterVisit).toBe(false);
    expect(reading!.scaleComposition).toMatchObject({ resultAfterVisitMs: 8000 });
    const { payload, lines } = metrics(adapter, reading!);
    expect(lines).toContain(USED);
    expect(payload.bodyFatPercent).toBe(R.fatPercent);
  });

  it('does not use them without a live frame when the 0xB1 comes sooner than 8 s', async () => {
    const { adapter, reading } = await weighIn(ALGO, NO_LIVE_THEN(7999));
    expect(rejected(metrics(adapter, reading!).lines)).toEqual([
      `the scale sent its result 8.0 s ${NO_LIVE_BEFORE}`,
    ]);
  });

  // The time counts from the acceptance of the profile frame's slot, not from
  // one for another slot before it.
  it('times the 0xB1 from the acceptance for the slot of the profile frame', async () => {
    const { adapter, reading } = await weighIn(
      ALGO,
      NO_LIVE_THEN(1000, [{ frame: ACCEPTED_SLOT2, advance: 9000 }]),
    );
    expect(reading!.scaleComposition).toMatchObject({ resultAfterVisitMs: 1000 });
    expect(rejected(metrics(adapter, reading!).lines)).toEqual([
      `the scale sent its result 1.0 s ${NO_LIVE_BEFORE}`,
    ]);
  });

  // The time only stands in for a live frame: one with another weight still
  // says the 0xB1 is not of this weigh-in.
  it('does not use them when a live frame of another weight came, however late the 0xB1', async () => {
    const { adapter, reading } = await weighIn(ALGO, [
      ...HANDSHAKE,
      { frame: VISIT_OK_CS10E_1104, advance: 100 },
      { frame: LIVE_CS10E_OTHER_WEIGHT, advance: 9000 },
      { frame: B1_CS10E_331 },
    ]);
    expect(rejected(metrics(adapter, reading!).lines)).toEqual([
      "the result's weight is not the one the scale streamed after it accepted the profile; " +
        'estimating instead (#331)',
    ]);
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])('does not use a 20-byte pin without a live frame whose 0xB1 time is %s', async (_w, ms) => {
    const { adapter, reading } = await weighIn(ALGO, NO_LIVE_THEN(8000));
    (reading!.scaleComposition as ScaleCompositionPin).resultAfterVisitMs = ms;
    expect(metrics(adapter, reading!).lines).not.toContain(USED);
  });

  it('does not use a 20-byte pin without a live frame that has no time for its 0xB1', async () => {
    const { adapter, reading } = await weighIn(ALGO, NO_LIVE_THEN(8000));
    delete (reading!.scaleComposition as ScaleCompositionPin).resultAfterVisitMs;
    expect(rejected(metrics(adapter, reading!).lines)).toEqual([
      'the scale sent no live weight after it accepted the profile; estimating instead (#331)',
    ]);
  });

  // A 0xB1 the scale replays after a reconnect comes after live frames of
  // another weigh-in, or none.
  it('does not use them when the live weight after the acceptance is another one', async () => {
    const { adapter, reading } = await weighIn(ALGO, [
      ...HANDSHAKE,
      { frame: VISIT_OK_CS10E_1104, advance: 100 },
      { frame: LIVE_CS10E_OTHER_WEIGHT, advance: 1000 },
      { frame: B1_CS10E_331 },
    ]);
    expect(rejected(metrics(adapter, reading!).lines)).toEqual([
      "the result's weight is not the one the scale streamed after it accepted the profile; " +
        'estimating instead (#331)',
    ]);
  });

  it.each([
    ['status 02', LIVE_CS10E_STATUS2],
    ['another user slot', LIVE_CS10E_SLOT2],
    ['a weight below the range', LIVE_CS10E_LIGHT],
  ])('does not count a live frame with %s as measured', async (_what, live) => {
    const { adapter, reading } = await weighIn(ALGO, [
      ...HANDSHAKE,
      { frame: VISIT_OK_CS10E_1104, advance: 100 },
      { frame: live, advance: 1000 },
      { frame: B1_CS10E_331 },
    ]);
    expect(rejected(metrics(adapter, reading!).lines)).toEqual([
      `the scale sent its result 1.1 s ${NO_LIVE_BEFORE}`,
    ]);
  });

  // The time the timing checks count from is that of the acceptance for the
  // profile frame's slot (#331, #501).
  it('does not time an acceptance for another slot as the acceptance of the profile', async () => {
    const other = await weighIn(ALGO, [...HANDSHAKE, { frame: ACCEPTED_SLOT2 }]);
    expect(other.adapter.s.visitAcceptedAtMs).toBeNull();
    const own = await weighIn(ALGO, [...HANDSHAKE, { frame: VISIT_OK_CS10E_1104 }]);
    expect(own.adapter.s.visitAcceptedAtMs).not.toBeNull();
  });

  // An acceptance names a slot; one for another slot than the profile
  // frame's is no acceptance of it, so the live frames after it do not count.
  it('does not count live frames after an acceptance for another slot', async () => {
    const { adapter, reading } = await weighIn(
      ALGO,
      ACCEPTED_THEN(B1_CS10E_331).map((step) =>
        step.frame === VISIT_OK_CS10E_1104 ? { ...step, frame: ACCEPTED_SLOT2 } : step,
      ),
    );
    expect(adapter.s.measuredAfterVisit).toBe(false);
    expect(adapter.s.liveWeightAfterVisit).toBeNull();
    expect(rejected(metrics(adapter, reading!).lines)).toEqual([
      'the scale did not accept the profile; estimating instead (#331)',
    ]);
  });

  it('names the body composition in the result line only with ble.qn_algorithm', async () => {
    const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
    try {
      const line = () =>
        debug.mock.calls
          .map((c) => String(c[0]))
          .filter((l) => l.startsWith('QN: extended result 0xb1'));
      await weighIn(ALGO, ACCEPTED_THEN(B1_CS10E_331));
      expect(line()).toEqual([
        "QN: extended result 0xb1 decoded 93.15kg, user slot 1 (no whole-body impedance, with the scale's own body composition) #235",
      ]);
      debug.mockClear();
      const { reading } = await weighIn({ qnUserKey: 1000 }, ACCEPTED_THEN(B1_CS10E_331));
      expect(reading!.scaleComposition).toBeDefined();
      expect(line()).toEqual([
        'QN: extended result 0xb1 decoded 93.15kg, user slot 1 (no whole-body impedance, emitting weight-only) #235',
      ]);
    } finally {
      debug.mockRestore();
    }
  });

  it('does not use them for a weigh-in on another user slot', async () => {
    const { adapter, reading } = await weighIn(ALGO, ACCEPTED_THEN(B1_CS10E_SLOT2));
    expect(rejected(metrics(adapter, reading!).lines)).toEqual([
      'the weigh-in is on another user slot of the scale; estimating instead (#331)',
    ]);
  });

  it('does not use them when the scale refused the profile', async () => {
    const { adapter, reading } = await weighIn(ALGO, [
      ...HANDSHAKE,
      { frame: VISIT_REFUSED_CS10E, advance: 100 },
      { frame: LIVE_CS10E_331, advance: 1000 },
      { frame: B1_CS10E_331 },
    ]);
    expect(rejected(metrics(adapter, reading!).lines)).toEqual([
      'the scale did not accept the profile; estimating instead (#331)',
    ]);
  });

  it('does not use them when lean mass and body fat do not add up to 100 %', async () => {
    const { adapter, reading } = await weighIn(ALGO, ACCEPTED_THEN(B1_CS10E_LEAN_OFF));
    expect(rejected(metrics(adapter, reading!).lines)).toEqual([
      "the scale's lean mass and body fat do not add up to 100 %; estimating instead (#331)",
    ]);
  });

  describe('a 0xB1 in several parts (#501, D103)', () => {
    const [P1, P2, P3] = SPLIT_CS10E;
    const WEIGHT = { weight: R.weight, impedance: 0 };

    /** The session up to the first part; later parts go straight to the adapter. */
    const afterFirstPart = async (opts: Record<string, unknown> = ALGO, first = P1) =>
      weighIn(opts, ACCEPTED_THEN(first));

    /** The debug lines the adapter logs while `run` goes. */
    async function debugLines(run: () => Promise<void> | void): Promise<string[]> {
      const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
      try {
        await run();
        return debug.mock.calls.map((c) => String(c[0]));
      } finally {
        debug.mockRestore();
      }
    }

    it('holds the weight of the first part for the others, and gives the weight only', async () => {
      const { adapter, reading } = await weighIn(ALGO, ACCEPTED_THEN(B1_501));
      expect(reading).toEqual({ weight: 77.95, impedance: 0 });
      expect(adapter.isFinal(reading!)).toBe(false);
      expect(adapter.completionHoldMs).toBe(EXTENDED_RESULT_PARTS_HOLD_MS);
      expect(adapter.completionHoldMs).toBe(5000);
      expect(ext20.hold(adapter.s)).toEqual({ ms: 5000, pending: false });
    });

    it('ends the hold with the weight when the last part has come', async () => {
      const { adapter, reading } = await afterFirstPart();
      expect(reading).toEqual(WEIGHT);
      expect(adapter.isFinal(reading!)).toBe(false);
      expect(adapter.parseNotification(P2)).toBeNull();
      expect(adapter.completionHoldMs).toBe(5000);
      const last = adapter.parseNotification(P3);
      expect(last).toMatchObject(WEIGHT);
      expect(adapter.isFinal(last!)).toBe(true);
      expect(adapter.completionHoldMs).toBeUndefined();
      expect(adapter.s.resultAssembly).toBeNull();
    });

    // D103: the joined record goes the way of a one-part one. The reading that
    // goes out is a copy; the one the HoldTimer holds is never pinned.
    it("exports the scale's own composition from the parts, as from one part", async () => {
      const single = await weighIn(ALGO, ACCEPTED_THEN(B1_CS10E_331));
      const expected = metrics(single.adapter, single.reading!).payload;
      const { adapter, reading: first } = await afterFirstPart();
      const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      let last: ScaleReading | null = null;
      const lines = await debugLines(() => {
        adapter.parseNotification(P2);
        last = adapter.parseNotification(P3);
      });
      const infos = info.mock.calls.map((c) => String(c[0]));
      info.mockRestore();
      expect(first).toEqual(WEIGHT);
      expect(last).toMatchObject(WEIGHT);
      expect(last).not.toBe(first);
      expect(first).not.toHaveProperty('scaleComposition');
      expect(last).toHaveProperty('scaleComposition');
      expect(infos).toContain(
        'QN: the scale sent its own body composition for this weigh-in (#331)',
      );
      expect(infos.filter((l) => l.includes('not exported yet'))).toEqual([]);
      expect(lines.filter((l) => l.startsWith('QN: 0xb1 part'))).toEqual([
        expect.stringMatching(
          /^QN: 0xb1 part 2 of 3 \(45 bytes\), -?\d+ ms after part 1 \(#501\)$/,
        ),
        expect.stringMatching(
          /^QN: 0xb1 part 3 of 3 \(39 bytes\), -?\d+ ms after part 1 \(#501\)$/,
        ),
      ]);
      expect(
        lines.some((l) =>
          /^QN: 0xb1 put together from 3 parts \(45, 45, 39 bytes, 0, -?\d+, -?\d+ ms/.test(l),
        ),
      ).toBe(true);
      expect(lines.some((l) => /^QN: extended result, user slot 1, /.test(l))).toBe(true);
      expect(
        lines.some((l) => /^QN: extended result checks: lean \+ fat 100, muscle/.test(l)),
      ).toBe(true);
      expect(lines.filter((l) => l.startsWith('QN: dry run'))).toEqual([]);
      const m = metrics(adapter, last!);
      expect(m.lines).toContain(USED);
      // The parts are the one-part record cut up: the payload is the same, to the digit.
      expect(m.payload).toEqual(expected);
      expect(m.payload.bodyFatPercent).toBe(R.fatPercent);
      expect(m.payload.skeletalMusclePercent).toBe(C.skeletalMuscle);
      // The held reading stays the weight alone for the estimate.
      expect(metrics(adapter, first!).lines.filter((l) => l === USED)).toEqual([]);
    });

    it('does not use them from the parts without ble.qn_algorithm, and says why', async () => {
      const { adapter } = await afterFirstPart({ qnUserKey: 1000 });
      adapter.parseNotification(P2);
      const last = adapter.parseNotification(P3);
      expect(last).toHaveProperty('scaleComposition');
      const m = metrics(adapter, last!);
      expect(m.lines).not.toContain(USED);
      expect(rejected(m.lines)).toEqual([
        'the profile frame went out without ble.qn_algorithm, which the 20-byte dialect needs; ' +
          'estimating instead (#331)',
      ]);
      expect(m.payload).not.toHaveProperty('skeletalMusclePercent');
    });

    // The context is the one at the first part: what the scale streams while it
    // measures, between the first part and the last, changes no verdict.
    it('judges the record by what the session knew at the first part, not at the last', async () => {
      const early = await weighIn(ALGO, [
        ...HANDSHAKE,
        { frame: VISIT_OK_CS10E_1104, advance: 100 },
        { frame: P1 },
      ]);
      early.adapter.parseNotification(LIVE_CS10E_331);
      early.adapter.parseNotification(P2);
      const earlyLast = early.adapter.parseNotification(P3);
      expect(early.adapter.s.measuredAfterVisit).toBe(true);
      expect(rejected(metrics(early.adapter, earlyLast!).lines)).toEqual([
        `the scale sent its result 0.1 s ${NO_LIVE_BEFORE}`,
      ]);

      const late = await afterFirstPart();
      late.adapter.parseNotification(LIVE_CS10E_OTHER_WEIGHT);
      late.adapter.parseNotification(P2);
      const lateLast = late.adapter.parseNotification(P3);
      expect(late.adapter.s.liveWeightAfterVisit).not.toBe(R.weight);
      expect(metrics(late.adapter, lateLast!).lines).toContain(USED);
    });

    // The time is that of the first part: parts that come after 8 s do not
    // make a first part that came sooner count (#501).
    it('times a split 0xB1 by its first part', async () => {
      const { adapter } = await weighIn(ALGO, [
        ...HANDSHAKE,
        { frame: VISIT_OK_CS10E_1104, advance: 7999 },
        { frame: P1, advance: 10 },
        { frame: P2, advance: 10 },
      ]);
      const last = adapter.parseNotification(P3);
      expect(last!.scaleComposition).toMatchObject({ resultAfterVisitMs: 7999 });
      expect(rejected(metrics(adapter, last!).lines)).toEqual([
        `the scale sent its result 8.0 s ${NO_LIVE_BEFORE}`,
      ]);
    });

    // A record whose first part is from one weigh-in and the others from another
    // (the scale replays after a reconnect) is not used, though the weight, the
    // slot, the live frame and the BMI all pass.
    // The BMR is off in either direction: a first part from a lighter weigh-in
    // than the others gives a positive difference, a heavier one a negative.
    it.each([
      ['lighter', MIXED_501.p1, MIXED_501.p2, MIXED_501.p3, LIVE_MIXED_501, 1],
      [
        'heavier',
        BURSTS_501[0].p1,
        COHERENT_501.p2,
        COHERENT_501.p3,
        LIVE_FINAL_1115_501.frame,
        -1,
      ],
    ] as const)(
      'does not use a record whose first part is of a %s weigh-in than the others, and says the BMR is off',
      async (_what, p1, p2, p3, live, sign) => {
        const steps: Step[] = [
          ...HANDSHAKE,
          { frame: VISIT_ACK_501.frame, advance: 100 },
          { frame: live, advance: 1000 },
          { frame: p1 },
        ];
        const impliedCm = Math.round(
          extendedResultChecks(
            decodeExtendedResult(
              joinExtendedResultParts([COHERENT_501.p1, COHERENT_501.p2, COHERENT_501.p3])!,
            )!,
          ).impliedHeightCm!,
        );
        expect(live.readUInt16BE(5)).toBe(p1.readUInt16LE(5));
        const { adapter } = await weighIn(
          { ...ALGO, qnUserSlot: 2 },
          steps,
          defaultProfile({ age: 30, height: impliedCm, lastKnownWeight: 90 }),
        );
        const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
        adapter.parseNotification(p2);
        const last = adapter.parseNotification(p3);
        const infos = info.mock.calls.map((c) => String(c[0]));
        info.mockRestore();
        expect(last).toMatchObject({ impedance: 0 });
        expect(adapter.isFinal(last!)).toBe(true);
        expect(last).not.toHaveProperty('scaleComposition');
        const lines = infos.filter((l) => l.includes('do not belong to one weigh-in'));
        expect(lines).toEqual([
          expect.stringMatching(
            /^QN: the scale's own body composition is not used for this weigh-in: the parts of its 0xb1 do not belong to one weigh-in \(the BMR is -?[\d.]+ kcal off its own lean mass, [\d.]+ allowed\) \(#501\)$/,
          ),
        ]);
        const off = Number(/the BMR is (-?[\d.]+) kcal/.exec(lines[0])![1]);
        expect(Math.sign(off)).toBe(sign);
        expect(infos).not.toContain(
          'QN: the scale sent its own body composition for this weigh-in (#331)',
        );
      },
    );

    it('gives the weight alone when reading the joined record throws', async () => {
      for (const [spy, prefix] of [
        ['debug', 'QN: 0xb1 put together'],
        ['info', 'QN: the scale sent its own body composition'],
      ] as const) {
        const { adapter } = await afterFirstPart();
        expect(adapter.parseNotification(P2)).toBeNull();
        const quiet = vi
          .spyOn(bleLog, spy === 'debug' ? 'info' : 'debug')
          .mockImplementation(() => {});
        const throwing = vi.spyOn(bleLog, spy).mockImplementation((m: string) => {
          if (m.startsWith(prefix)) throw new Error('log failed');
        });
        try {
          const last = adapter.parseNotification(P3);
          expect(last).toMatchObject(WEIGHT);
          expect(last).not.toHaveProperty('scaleComposition');
          expect(adapter.isFinal(last!)).toBe(true);
        } finally {
          throwing.mockRestore();
          quiet.mockRestore();
        }
      }
    });

    it('puts a 39/39/36 split together as well', async () => {
      const split = splitB1(B1_CS10E_331, [39, 39, 36]);
      const { adapter, reading } = await afterFirstPart(ALGO, split[0]);
      expect(reading).toEqual(WEIGHT);
      expect(adapter.parseNotification(split[1])).toBeNull();
      expect(adapter.isFinal(adapter.parseNotification(split[2])!)).toBe(true);
    });

    it.each([
      ['a gap (part 1, then part 3)', (a: QnScaleAdapter) => a.parseNotification(P3)],
      [
        'a bad checksum',
        (a: QnScaleAdapter) =>
          a.parseNotification(Buffer.from([...P2.subarray(0, -1), P2.at(-1)! ^ 0xff])),
      ],
      [
        '[1] that is not its length',
        (a: QnScaleAdapter) => a.parseNotification(derive(P2, { 1: 0x2c })),
      ],
      ['another part count', (a: QnScaleAdapter) => a.parseNotification(derive(P2, { 2: 0x04 }))],
      [
        'a new part 1 with other bytes',
        (a: QnScaleAdapter) => a.parseNotification(SPLIT_CS10E_1104[0]),
      ],
      [
        'other bytes for a part held',
        (a: QnScaleAdapter) => {
          a.parseNotification(P2);
          return a.parseNotification(derive(P2, { 10: P2[10] ^ 0x01 }));
        },
      ],
      [
        'more than the record holds',
        (a: QnScaleAdapter) => {
          a.parseNotification(P2);
          return a.parseNotification(splitB1(B1_CS10E_331, [40, 40, 35])[2]);
        },
      ],
    ])('gives the first part weight at once on %s', async (_what, feed) => {
      const { adapter } = await afterFirstPart();
      const out = feed(adapter);
      expect(out).toEqual(WEIGHT);
      expect(out).not.toHaveProperty('scaleComposition');
      expect(adapter.isFinal(out!)).toBe(true);
      expect(adapter.completionHoldMs).toBeUndefined();
      // The session has its reading: later parts come to nothing.
      expect(adapter.parseNotification(P3)).toBeNull();
    });

    it('gives the weight as soon as the parts hold more than the record', async () => {
      const body = [0xb1, 85, 3, 2, ...new Array<number>(80).fill(0x11)];
      const tooMuch = Buffer.from([...body, body.reduce((a, b) => a + b, 0) & 0xff]);
      const { adapter } = await afterFirstPart();
      let out: ScaleReading | null = null;
      const lines = await debugLines(() => {
        out = adapter.parseNotification(tooMuch);
      });
      expect(out).toEqual(WEIGHT);
      expect(out).not.toHaveProperty('scaleComposition');
      expect(adapter.isFinal(out!)).toBe(true);
      expect(lines).toContain(
        'QN: 0xb1 parts add up to more than 114 bytes; the weight of part 1 goes out as it is (#501)',
      );
    });

    it('gives the weight when the diagnostics throw', async () => {
      const { adapter } = await afterFirstPart();
      expect(adapter.parseNotification(P2)).toBeNull();
      const debug = vi.spyOn(bleLog, 'debug').mockImplementation((m: string) => {
        if (m.startsWith('QN: 0xb1 put together')) throw new Error('log failed');
      });
      try {
        const last = adapter.parseNotification(P3);
        expect(last).toEqual(WEIGHT);
        expect(last).not.toHaveProperty('scaleComposition');
        expect(adapter.isFinal(last!)).toBe(true);
        expect(
          debug.mock.calls.some((c) =>
            String(c[0]).startsWith('QN: could not read the 0xb1 put together from its parts'),
          ),
        ).toBe(true);
      } finally {
        debug.mockRestore();
      }
    });

    it('does not wait for a first part that is not whole, or that names one part', async () => {
      const notItsLength = await weighIn(ALGO, ACCEPTED_THEN(derive(P1, { 1: 0x2c })));
      expect(notItsLength.reading).toEqual(WEIGHT);
      expect(notItsLength.adapter.isFinal(notItsLength.reading!)).toBe(true);
      expect(notItsLength.adapter.completionHoldMs).toBeUndefined();
      const onePart = await weighIn(ALGO, ACCEPTED_THEN(derive(P1, { 2: 0x01 })));
      expect(onePart.reading).toEqual(WEIGHT);
      expect(onePart.adapter.isFinal(onePart.reading!)).toBe(true);
      expect(onePart.adapter.completionHoldMs).toBeUndefined();
    });

    it('reads a record without a measurement, and says the scale sent none', async () => {
      const zeros: Record<number, number> = {};
      for (let at = 7; at < 49; at++) zeros[at] = 0;
      const [z1, z2, z3] = splitB1(derive(B1_CS10E_331, zeros), [40, 40, 34]);
      const { adapter, reading } = await afterFirstPart(ALGO, z1);
      expect(reading).toEqual(WEIGHT);
      const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
      let last: ScaleReading | null = null;
      await debugLines(() => {
        adapter.parseNotification(z2);
        last = adapter.parseNotification(z3);
      });
      const infos = info.mock.calls.map((c) => String(c[0]));
      info.mockRestore();
      expect(adapter.isFinal(last!)).toBe(true);
      expect(last).toEqual(WEIGHT);
      // One line, from the one place that pins.
      expect(infos.filter((l) => l.includes('no body composition'))).toEqual([
        'QN: the scale sent no body composition for this weigh-in (#331)',
      ]);
      expect(infos.filter((l) => l.includes('do not belong to one weigh-in'))).toEqual([]);
    });

    it('keeps its own copy of every part, whatever the transport does with its buffer', async () => {
      const mine = [Buffer.from(P1), Buffer.from(P2), Buffer.from(P3)];
      const { adapter } = await weighIn(ALGO, ACCEPTED_THEN(mine[0]));
      mine[0].fill(0);
      const lines = await debugLines(() => {
        adapter.parseNotification(mine[1]);
        mine[1].fill(0);
        expect(adapter.isFinal(adapter.parseNotification(mine[2])!)).toBe(true);
      });
      const record = [...B1_CS10E_331.subarray(4, -1)]
        .map((b) => b.toString(16).padStart(2, '0'))
        .join(' ');
      expect(lines.some((l) => l.includes(`${record} (#501)`))).toBe(true);
    });

    it('says when a 0x23 is ignored while the parts are awaited', async () => {
      const stored = Buffer.alloc(19);
      stored[0] = 0x23;
      stored[1] = 19;
      const { adapter } = await afterFirstPart();
      const lines = await debugLines(() => {
        expect(adapter.parseNotification(stored)).toBeNull();
      });
      expect(lines).toContain('QN: 0x23 ignored while a 0xb1 waits for its parts (#501)');
    });

    it('ignores a byte-identical repeat of any part held', async () => {
      for (const order of [
        [P2, P2],
        [P1, P2],
        [P2, P1, P2],
      ]) {
        const { adapter } = await afterFirstPart();
        for (const frame of order) expect(adapter.parseNotification(frame)).toBeNull();
        expect(adapter.completionHoldMs).toBe(5000);
        const last = adapter.parseNotification(P3);
        expect(adapter.isFinal(last!)).toBe(true);
      }
    });

    it('gives the weight, and logs that the parts do not add up, for a total other than the record', async () => {
      const short = splitB1(B1_CS10E_331, [40, 40, 33]);
      const { adapter } = await afterFirstPart(ALGO, short[0]);
      expect(adapter.parseNotification(short[1])).toBeNull();
      let last: ScaleReading | null = null;
      const lines = await debugLines(() => {
        last = adapter.parseNotification(short[2]);
      });
      expect(last).toEqual(WEIGHT);
      expect(last).not.toHaveProperty('scaleComposition');
      expect(adapter.isFinal(last!)).toBe(true);
      expect(lines).toContain('QN: the 0xb1 parts do not add up to one record, not read (#501)');
    });

    it('keeps the held weight through frames of other kinds in the window', async () => {
      // A 0x23 stamped now: a stored record of this session, which on its own
      // is a reading and ends the session on its weight.
      const stored = Buffer.alloc(19);
      stored[0] = 0x23;
      stored[1] = 19;
      stored[5] = 1;
      stored.writeUInt32LE(Math.floor(Date.now() / 1000) - SCALE_EPOCH_OFFSET, 6);
      stored.writeUInt16BE(7000, 10);
      const alone = await weighIn(ALGO, [...ACCEPTED_THEN(LIVE_CS10E_331).slice(0, -1)]);
      expect(alone.adapter.parseNotification(stored)?.weight).toBe(70);

      const { adapter, reading } = await afterFirstPart();
      expect(reading).toEqual(WEIGHT);
      expect(adapter.parseNotification(stored)).toBeNull();
      expect(adapter.parseNotification(B4_501)).toBeNull();
      expect(adapter.parseNotification(LIVE_CS10E_331)).toBeNull();
      expect(adapter.completionHoldMs).toBe(5000);
      expect(adapter.parseNotification(P2)).toBeNull();
      expect(adapter.isFinal(adapter.parseNotification(P3)!)).toBe(true);
    });

    it('stops the 0x22 re-query timer when the wait begins, and times the parts', async () => {
      vi.useFakeTimers();
      try {
        const adapter = makeAdapter();
        adapter.configure(ALGO);
        adapter.onSessionStart?.();
        await adapter.onConnected({
          write: async () => {},
          read: async () => Buffer.alloc(0),
          subscribe: async () => {},
          profile: P,
          deviceAddress: '',
          availableChars: new Set<string>(),
        } as unknown as ConnectionContext);
        for (const f of [INFO_CS10E_1104, READY_CS10E_1104, CONFIG_REQ_CS10E_1104]) {
          adapter.parseNotification(f);
          await vi.advanceTimersByTimeAsync(300);
        }
        adapter.parseNotification(VISIT_OK_CS10E_1104);
        adapter.parseNotification(LIVE_CS10E_331);
        adapter.scheduleStoredDataRetry();
        expect(adapter.s.storedRetryTimer).not.toBeNull();
        adapter.parseNotification(P1);
        expect(adapter.s.storedRetryTimer).toBeNull();
        const debug = vi.spyOn(bleLog, 'debug').mockImplementation(() => {});
        await vi.advanceTimersByTimeAsync(30);
        adapter.parseNotification(P2);
        await vi.advanceTimersByTimeAsync(1);
        adapter.parseNotification(P3);
        const lines = debug.mock.calls.map((c) => String(c[0]));
        debug.mockRestore();
        expect(lines).toContain('QN: 0xb1 part 2 of 3 (45 bytes), 30 ms after part 1 (#501)');
        expect(lines).toContain('QN: 0xb1 part 3 of 3 (39 bytes), 31 ms after part 1 (#501)');
        expect(
          lines.some((l) =>
            l.includes('put together from 3 parts (45, 45, 39 bytes, 0, 30, 31 ms'),
          ),
        ).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not wait without a profile frame sent, or for a first part it does not read', async () => {
      const none = await weighIn({ qnAlgorithm: 7 }, ACCEPTED_THEN(B1_501));
      expect(none.adapter.isFinal(none.reading!)).toBe(true);
      expect(none.adapter.completionHoldMs).toBeUndefined();
      const noWeight = await weighIn(ALGO, ACCEPTED_THEN(B1_501_NO_WEIGHT));
      expect(noWeight.reading).toBeNull();
      expect(noWeight.adapter.completionHoldMs).toBeUndefined();
      const bad = await weighIn(
        ALGO,
        ACCEPTED_THEN(Buffer.from([...P1.subarray(0, -1), P1.at(-1)! ^ 0xff])),
      );
      expect(bad.reading).toBeNull();
      expect(bad.adapter.completionHoldMs).toBeUndefined();
      const light = await weighIn(ALGO, ACCEPTED_THEN(derive(P1, { 5: 0x01, 6: 0x00 })));
      expect(light.reading).toBeNull();
      expect(light.adapter.completionHoldMs).toBeUndefined();
    });

    it('does not wait for a first part that came after a later one', async () => {
      const { adapter } = await weighIn(ALGO, [...ACCEPTED_THEN(P2)]);
      const first = adapter.parseNotification(P1);
      expect(first).toEqual(WEIGHT);
      expect(adapter.isFinal(first!)).toBe(true);
      expect(adapter.completionHoldMs).toBeUndefined();
    });

    it('leaves a 0xB1 in one part as it was, pinned and final', async () => {
      const { adapter, reading } = await weighIn(ALGO, ACCEPTED_THEN(B1_CS10E_331));
      expect(adapter.isFinal(reading!)).toBe(true);
      expect(adapter.completionHoldMs).toBeUndefined();
      expect(reading).toHaveProperty('scaleComposition');
    });

    it('logs a session that ends with parts missing, and starts the next one clean', async () => {
      const { adapter } = await afterFirstPart();
      adapter.parseNotification(P2);
      const lines = await debugLines(() => adapter.onSessionEnd());
      expect(lines).toContain(
        'QN: the session ended with a 0xb1 still missing parts: 2 of 3 had come, the weight ' +
          'of the first one is all there is (#501)',
      );
      adapter.onSessionStart?.();
      expect(adapter.s.resultAssembly).toBeNull();
      expect(adapter.completionHoldMs).toBeUndefined();
    });

    // #501: the CS10G's own parts through the session. The first part is
    // captured; the parts 2 and 3 are of another weigh-in at the same weight
    // (derived composite), so what this proves is the hold, the join, the pin
    // and the log lines on real bytes. The whole triples of 2026-11-15 are in
    // qn-scale-501-1115.test.ts.
    describe("the reporter's CS10G parts through the session (#501)", () => {
      /**
       * The reporter's session as user slot 2: the CS10E handshake, the CS10G's
       * answer to the profile frame of that slot, its stable live frame (which
       * only counts for the slot of the profile frame sent) and a real first part.
       */
      const SLOT_2 = { ...ALGO, qnUserSlot: 2 };
      const realSteps = (p1: Buffer, live = true, liveFrame = LIVE_FINAL_501.frame): Step[] => [
        ...HANDSHAKE,
        { frame: VISIT_ACK_501.frame, advance: 100 },
        ...(live ? [{ frame: liveFrame, advance: 1000 }] : []),
        { frame: p1 },
      ];
      const weightOf = (p1: Buffer): number => p1.readUInt16LE(5) / 100;
      /** The whole-cm height the BMI of the pairs implies, and a profile with a height. */
      const impliedCm = Math.round(
        checksOf([COHERENT_501.p1, COHERENT_501.p2, COHERENT_501.p3]).impliedHeightCm!,
      );
      const profileOf = (heightCm: number): UserProfile =>
        defaultProfile({ age: 30, height: heightCm, lastKnownWeight: 90 });

      /** The lines the adapter logs while the parts 2 and 3 come, and the last reading. */
      async function joinLines(adapter: QnScaleAdapter, p2: Buffer, p3: Buffer) {
        const info = vi.spyOn(bleLog, 'info').mockImplementation(() => {});
        let last: ScaleReading | null = null;
        let second: ScaleReading | null = null;
        const lines = await debugLines(() => {
          second = adapter.parseNotification(p2);
          last = adapter.parseNotification(p3);
        });
        const infos = info.mock.calls.map((c) => String(c[0]));
        info.mockRestore();
        return {
          lines,
          infos,
          second: second as ScaleReading | null,
          last: last as ScaleReading | null,
        };
      }

      /** The numbers of the checks line: lean + fat, muscle, BMI, BMR. */
      const checkNumbers = (lines: string[]): number[] => {
        const line = lines.find((l) => l.startsWith('QN: extended result checks: '))!;
        const m =
          /lean \+ fat (-?[\d.]+), muscle - \(lean - bone\) (-?[\d.]+), BMI - bmiFine (-?[\d.]+), BMR - Katch-McArdle (-?[\d.]+) kcal/.exec(
            line,
          )!;
        return m.slice(1).map(Number);
      };

      it.each(FIRST_PARTS_501.map((f) => [f.at, f] as const))(
        'holds the weight of the real first part of %s',
        async (_at, first) => {
          const { adapter, reading } = await weighIn(SLOT_2, realSteps(first.p1));
          expect(reading).toEqual({ weight: weightOf(first.p1), impedance: 0 });
          expect(adapter.isFinal(reading!)).toBe(false);
          expect(adapter.completionHoldMs).toBe(5000);
        },
      );

      it.each(PAIRS_501.map((p) => [p.at2, p] as const))(
        'joins, logs and exports the real parts 2 and 3 of %s after a real first part',
        async (_at, pair) => {
          const { adapter, reading } = await weighIn(
            SLOT_2,
            realSteps(COHERENT_501.p1),
            profileOf(impliedCm),
          );
          const { lines, infos, second, last } = await joinLines(adapter, pair.p2, pair.p3);
          expect(second).toBeNull();
          expect(last).toMatchObject(reading!);
          expect(last).not.toBe(reading);
          expect(adapter.isFinal(last!)).toBe(true);
          expect(adapter.completionHoldMs).toBeUndefined();
          expect(reading).not.toHaveProperty('scaleComposition');
          expect(last).toHaveProperty('scaleComposition');
          expect(lines.filter((l) => l.startsWith('QN: 0xb1 part'))).toHaveLength(2);
          expect(
            lines.some((l) => l.includes('put together from 3 parts (45, 45, 39 bytes,')),
          ).toBe(true);
          const [leanFat, muscle, bmi, bmr] = checkNumbers(lines);
          expect(leanFat).toBe(100);
          expect(muscle).toBe(0);
          // The line is rounded to 0.01 as well: one step is the most BMI and bmiFine differ by.
          expect(Math.abs(bmi)).toBeLessThanOrEqual(0.01 + 1e-9);
          expect(Math.abs(bmr)).toBeLessThanOrEqual(2);
          expect(infos).toContain(
            'QN: the scale sent its own body composition for this weigh-in (#331)',
          );
          // The live frame was consumed and the height sent is the whole-cm one the
          // scale's BMI fits, so the D096 gate takes this set.
          const decoded = decodeExtendedResult(
            joinExtendedResultParts([COHERENT_501.p1, pair.p2, pair.p3])!,
          )!;
          const m = metrics(adapter, last!, profileOf(impliedCm));
          expect(m.lines).toContain(USED);
          expect(m.payload.bodyFatPercent).toBe(decoded.result.fatPercent);
          expect(m.payload.waterPercent).toBe(decoded.composition.water);
          expect(m.payload.skeletalMusclePercent).toBe(decoded.composition.skeletalMuscle);
        },
      );

      it('does not use a mix of two weigh-ins at another weight, and still exports the weight', async () => {
        const { adapter, reading } = await weighIn(SLOT_2, realSteps(MIXED_501.p1));
        expect(reading).toEqual({ weight: weightOf(MIXED_501.p1), impedance: 0 });
        expect(weightOf(MIXED_501.p1)).not.toBe(weightOf(COHERENT_501.p1));
        const { lines, infos, last } = await joinLines(adapter, MIXED_501.p2, MIXED_501.p3);
        expect(last).toEqual(reading);
        expect(last).not.toHaveProperty('scaleComposition');
        expect(adapter.isFinal(last!)).toBe(true);
        const [leanFat, , , bmr] = checkNumbers(lines);
        expect(leanFat).toBe(100);
        expect(Math.abs(bmr)).toBeGreaterThan(2);
        expect(infos.filter((l) => l.includes('do not belong to one weigh-in'))).toHaveLength(1);
      });

      it('shows the live frame is read: without it the set is pinned and then rejected', async () => {
        const { adapter } = await weighIn(
          SLOT_2,
          realSteps(COHERENT_501.p1, false),
          profileOf(impliedCm),
        );
        const { last } = await joinLines(adapter, COHERENT_501.p2, COHERENT_501.p3);
        expect(rejected(metrics(adapter, last!, profileOf(impliedCm)).lines)).toEqual([
          `the scale sent its result 0.1 s ${NO_LIVE_BEFORE}`,
        ]);
      });

      // The visit carries whole centimetres (D119): a fraction of a centimetre
      // rounds to the height the BMI fits, a whole centimetre more does not.
      it('takes a profile height that rounds to the one the BMI fits, as the app sends it', async () => {
        const { adapter } = await weighIn(
          SLOT_2,
          realSteps(COHERENT_501.p1),
          profileOf(impliedCm + 0.4),
        );
        const { last } = await joinLines(adapter, COHERENT_501.p2, COHERENT_501.p3);
        expect(metrics(adapter, last!, profileOf(impliedCm + 0.4)).lines).toContain(USED);
      });

      it('rejects a profile height a whole centimetre off the one the BMI fits (hypothesis)', async () => {
        const { adapter } = await weighIn(
          SLOT_2,
          realSteps(COHERENT_501.p1),
          profileOf(impliedCm + 1),
        );
        const { last } = await joinLines(adapter, COHERENT_501.p2, COHERENT_501.p3);
        expect(rejected(metrics(adapter, last!, profileOf(impliedCm + 1)).lines)).toEqual([
          "the scale's BMI does not fit the height sent to it; estimating instead (#331)",
        ]);
      });

      // The whole triples of 2026-12-01 (captured): their lean + fat is off 100, and the
      // pin must not read that as two weigh-ins mixed.
      it.each(BURSTS_1201_501.map((b) => [b.at1, b] as const))(
        'pins the scale composition of the triple of %s, not rejecting its BMR',
        async (_at, b) => {
          const cm = Math.round(checksOf([b.p1, b.p2, b.p3]).impliedHeightCm!);
          const { adapter } = await weighIn(
            SLOT_2,
            realSteps(b.p1, true, LIVE_FINAL_1201_501.frame),
            profileOf(cm),
          );
          const { infos, last } = await joinLines(adapter, b.p2, b.p3);
          expect(infos.filter((l) => l.includes('do not belong to one weigh-in'))).toEqual([]);
          expect(infos).toContain(
            'QN: the scale sent its own body composition for this weigh-in (#331)',
          );
          expect(last).toHaveProperty('scaleComposition');
        },
      );
    });
  });

  describe('joinExtendedResultParts and the checks (#501, D103)', () => {
    it.each([
      ['40/40/34', [40, 40, 34]],
      ['39/39/36', [39, 39, 36]],
      ['one part of 114', [114]],
    ])('rebuilds the one-part frame byte for byte from %s', (_what, sizes) => {
      for (const source of [B1_CS10E_331, B1_CS10E_1104]) {
        const joined = joinExtendedResultParts(splitB1(source, sizes));
        expect(joined).not.toBeNull();
        expect(joined!.equals(source)).toBe(true);
        expect(decodeExtendedResult(joined!)).toEqual(decodeExtendedResult(source));
      }
    });

    // The allowance follows the rounding of the inputs (katchRounding).
    it.each([30, 50, 78.5, 120, 200, 300])(
      'allows a BMR difference that covers the rounding of the inputs at %s kg',
      (weight) => {
        for (const fat of [60, 40, 20, 5]) {
          expect(joinedBmrToleranceKcal(weight)).toBeGreaterThan(katchRounding(weight, fat));
        }
      },
    );

    it('allows more at a heavier weight, and about 1.9 kcal at the weight of the 2026-11-15 triples', () => {
      expect(joinedBmrToleranceKcal(120)).toBeGreaterThan(joinedBmrToleranceKcal(60));
      expect(joinedBmrToleranceKcal(78.5)).toBeCloseTo(1.86, 2);
    });

    it('reads nothing from parts that do not belong together', () => {
      const [a, b, c] = SPLIT_CS10E;
      const bad = Buffer.from([...b.subarray(0, -1), b.at(-1)! ^ 1]);
      expect(joinExtendedResultParts([])).toBeNull();
      expect(joinExtendedResultParts([a, b])).toBeNull(); // 3 announced, 2 given
      expect(joinExtendedResultParts([a, c, b])).toBeNull(); // order
      expect(joinExtendedResultParts([a, bad, c])).toBeNull(); // checksum
      expect(joinExtendedResultParts([a, derive(b, { 1: 0x2c }), c])).toBeNull(); // [1]
      expect(joinExtendedResultParts([a, b, derive(c, { 0: 0xb4 })])).toBeNull(); // opcode
      expect(joinExtendedResultParts(splitB1(B1_CS10E_331, [40, 40, 33]))).toBeNull(); // short
      expect(joinExtendedResultParts(splitB1(B1_CS10E_331, [40, 40, 35]))).toBeNull(); // long
      expect(joinExtendedResultParts([Buffer.alloc(0)])).toBeNull();
    });

    it('holds the relations of the scale record for a record joined from one weigh-in', () => {
      for (const parts of [SPLIT_CS10E, SPLIT_CS10E_1104]) {
        const c = checksOf(parts);
        expect(c.leanPlusFat).toBeCloseTo(100, 1);
        expect(Math.abs(c.muscleVsLeanLessBone)).toBeLessThanOrEqual(0.1 + 1e-9);
        expect(Math.abs(c.bmiVsBmiFine)).toBeLessThanOrEqual(0.05);
        expect(Math.abs(c.bmrVsKatchMcArdle)).toBeLessThanOrEqual(2);
        expect(c.impliedHeightCm).not.toBeNull();
      }
    });

    it('shows a first part from one weigh-in and the others from another', () => {
      const mixed = [SPLIT_CS10E_1104[0], SPLIT_CS10E[1], SPLIT_CS10E[2]];
      const c = checksOf(mixed);
      expect(Math.abs(c.bmrVsKatchMcArdle)).toBeGreaterThan(2);
    });

    // #501: the CS10G's own parts (fixtures/qn/cs10g-501-parts.ts). The six
    // pairs are captured; the first part that gives them a weight is of a
    // weigh-in a minute away at the same stable weight, so every composite is
    // derived. No literal value of the reporter's is repeated here.
    describe("the reporter's CS10G parts (#501)", () => {
      const sessionWeight = COHERENT_501.p1.readUInt16LE(5) / 100;
      const withFirst = (p1: Buffer, p2: Buffer, p3: Buffer) => checksOf([p1, p2, p3]);

      it.each(PAIRS_501.map((p) => [p.at2, p] as const))(
        'has parts 2 and 3 of %s that join as the shape says',
        (_at, pair) => {
          for (const [part, index, length] of [
            [pair.p2, 2, 45],
            [pair.p3, 3, 39],
          ] as const) {
            expect(part).toHaveLength(length);
            expect(part[0]).toBe(0xb1);
            expect(part[1]).toBe(length);
            expect(part[2]).toBe(3);
            expect(part[3]).toBe(index);
            expect(hasValidSumChecksum(part)).toBe(true);
          }
        },
      );

      it('has first parts of the shape, and a stable live frame at the weight of the 00:40 weigh-in (COHERENT_501)', () => {
        for (const f of FIRST_PARTS_501) {
          expect(f.p1).toHaveLength(45);
          expect([f.p1[0], f.p1[1], f.p1[2], f.p1[3]]).toEqual([0xb1, 45, 3, 1]);
          expect(hasValidSumChecksum(f.p1)).toBe(true);
        }
        const live = LIVE_FINAL_501.frame;
        expect(hasValidSumChecksum(live)).toBe(true);
        expect([live[0], live[3]]).toEqual([0x10, 0x01]); // status: stable
        // The weight of the 0x10 is big-endian at [5..6], the 0xB1's little-endian.
        expect(live.readUInt16BE(5) / 100).toBe(sessionWeight);
      });

      it.each(PAIRS_501.map((p) => [p.at2, p] as const))(
        'holds the relations of the scale record in the pair of %s, at the weight of the 00:40 weigh-in (COHERENT_501)',
        (_at, pair) => {
          const c = withFirst(COHERENT_501.p1, pair.p2, pair.p3);
          expect(c.leanPlusFat).toBeCloseTo(100, 5);
          expect(c.muscleVsLeanLessBone).toBeCloseTo(0, 5); // exact on the CS10G
          // BMI has 0.1 and bmiFine 0.01 resolution, and extendedResultChecks rounds the
          // difference to 0.01: one such step is all the two may differ by.
          expect(Math.abs(c.bmiVsBmiFine)).toBeLessThanOrEqual(0.01 + 1e-9);
          // The Katch-McArdle difference may hold only the rounding of its inputs.
          const fat = decodeExtendedResult(
            joinExtendedResultParts([COHERENT_501.p1, pair.p2, pair.p3])!,
          )!.result.fatPercent;
          expect(Math.abs(c.bmrVsKatchMcArdle)).toBeLessThanOrEqual(
            katchRounding(sessionWeight, fat),
          );
          expect(Math.abs(c.bmrVsKatchMcArdle)).toBeLessThanOrEqual(2);
          // The BMI fits a whole-cm height (hypothesis), not a fractional one.
          expect(Math.abs(c.impliedHeightCm! - Math.round(c.impliedHeightCm!))).toBeLessThan(0.1);
        },
      );

      it('has one whole-cm height for all the pairs, at the weight of the 00:40 weigh-in (COHERENT_501)', () => {
        const heights = PAIRS_501.map((p) =>
          Math.round(withFirst(COHERENT_501.p1, p.p2, p.p3).impliedHeightCm!),
        );
        expect(new Set(heights).size).toBe(1);
      });

      it('passes the derived triple whose parts are one weight, and fails the mixed one', () => {
        const coherent = checksOf([COHERENT_501.p1, COHERENT_501.p2, COHERENT_501.p3]);
        expect(Math.abs(coherent.bmrVsKatchMcArdle)).toBeLessThanOrEqual(2);
        const mixed = checksOf([MIXED_501.p1, MIXED_501.p2, MIXED_501.p3]);
        expect(Math.abs(mixed.bmrVsKatchMcArdle)).toBeGreaterThan(2);
        // The other relations do not see the mix: they are inside the parts 2 and 3.
        expect(mixed.leanPlusFat).toBeCloseTo(100, 5);
        expect(Math.abs(mixed.bmiVsBmiFine)).toBeLessThanOrEqual(0.05);
      });

      // The triples of 2026-12-01 (captured, the values match the vendor app): the
      // scale rounds lean mass and body fat to 0.1 % each, so they do not sum to 100
      // and the BMR follows the body fat, not the lbm field.
      it.each(BURSTS_1201_501.map((b) => [b.at1, b] as const))(
        'holds the BMR relation on the body fat in the triple of %s, where lean + fat is off 100',
        (_at, b) => {
          const parts = [b.p1, b.p2, b.p3];
          const { weight, fatPercent } = decodeExtendedResult(
            joinExtendedResultParts(parts)!,
          )!.result;
          const c = checksOf(parts);
          expect(c.leanPlusFat).toBeCloseTo(100.1, 5);
          expect(Math.abs(c.bmrVsKatchMcArdle)).toBeLessThanOrEqual(
            katchRounding(weight, fatPercent),
          );
          expect(Math.abs(c.bmrVsKatchMcArdle)).toBeLessThanOrEqual(joinedBmrToleranceKcal(weight));
        },
      );

      it('shows every first part not at the weight of the 00:40 weigh-in (COHERENT_501) off against the pair of 00:39:28', () => {
        const off = FIRST_PARTS_501.map((f) => {
          const c = withFirst(f.p1, PAIRS_501[1].p2, PAIRS_501[1].p3);
          return f.p1.readUInt16LE(5) / 100 === sessionWeight
            ? null
            : Math.abs(c.bmrVsKatchMcArdle);
        }).filter((v) => v !== null);
        expect(off.length).toBeGreaterThan(0);
        for (const v of off) expect(v).toBeGreaterThan(2);
      });
    });
  });

  it('reads the option from the profile frame sent, not from a later reload', async () => {
    const steps = (reload: Record<string, unknown>): Step[] => [
      ...HANDSHAKE,
      { frame: VISIT_OK_CS10E_1104, advance: 100 },
      { configure: reload, frame: LIVE_CS10E_331, advance: 1000 },
      { frame: B1_CS10E_331 },
    ];
    const setLater = await weighIn({ qnUserKey: 1000 }, steps(ALGO));
    expect(rejected(metrics(setLater.adapter, setLater.reading!).lines)).toEqual([
      'the profile frame went out without ble.qn_algorithm, which the 20-byte dialect needs; ' +
        'estimating instead (#331)',
    ]);
    const removedLater = await weighIn(ALGO, steps({ qnUserKey: 1000 }));
    expect(metrics(removedLater.adapter, removedLater.reading!).lines).toContain(USED);
  });

  it('pins nothing on a session that sent no profile of a configured user', async () => {
    const { reading } = await weighIn({ qnAlgorithm: 7 }, ACCEPTED_THEN(B1_CS10E_331));
    expect(reading).toEqual({ weight: R.weight, impedance: 0 });
  });
});

// #501: the user slot of the A2, 0x22 and profile frames. Slot 1 is every
// frame captured before #501; slot 2 is the Arboleaf CS10G app's, whose
// `22 06 ff 00 05 2c` is in the reporter's capture. Every other slot is
// derived from the vendor's published SDK.
describe('user slot of the frame builders (#501)', () => {
  it('keeps the slot-1 frames when no slot is given', () => {
    expect(buildStoredDataQuery(0xff)).toEqual([0x22, 0x06, 0xff, 0x00, 0x03, 0x2a]);
    expect(buildStoredDataQuery(0xff, 1)).toEqual(buildStoredDataQuery(0xff));
    expect(buildA2Frame(0x1ced)).toEqual([0xa2, 0x06, 0x01, 0x1c, 0xed, 0xb2]);
    expect(buildMeasurementTrigger(74.05, 1)).toEqual(buildMeasurementTrigger(74.05));
    expect(buildUserProfileFrame(51, 182, 'male', { slot: 1 })).toEqual(
      buildUserProfileFrame(51, 182),
    );
  });

  it('asks the scale for slot 2 with the mask `00 05`, as the CS10G app does', () => {
    expect(buildStoredDataQuery(0xff, 2)).toEqual([0x22, 0x06, 0xff, 0x00, 0x05, 0x2c]);
  });

  it('sets the mask bit of slot 8 in the high byte', () => {
    expect(buildStoredDataQuery(0xff, 8)).toEqual([0x22, 0x06, 0xff, 0x01, 0x01, 0x29]);
    expect(buildStoredDataQuery(0x00, 8)).toEqual([0x22, 0x06, 0x00, 0x01, 0x01, 0x2a]);
  });

  it('puts the slot at [2] of an A2 frame and [3] of the profile frame', () => {
    expect(buildMeasurementTrigger(74.05, 2)).toEqual([0xa2, 0x06, 0x02, 0x1c, 0xed, 0xb3]);
    expect(buildA2Frame(0x1ced, 8)).toEqual([0xa2, 0x06, 0x08, 0x1c, 0xed, 0xb9]);
    expect(buildUserProfileFrame(51, 182, 'male', { slot: 2 })).toEqual([
      0xa0, 0x0d, 0x02, 0x02, 0x03, 0xe8, 0x00, 0x33, 0x07, 0x1c, 0x04, 0x02, 0xf8,
    ]);
  });
});

// #461: a Physiq (QN-Scale, 18-byte es26m) that delivered its weigh-in as a
// 0x23 stored record. Every frame below is byte for byte from the reporter's
// public DEBUG log (node-ble); the address is the one the log shows.
describe('QN stored record and impedance (#461)', () => {
  const EMPTY_461 = Buffer.from([0x23, 0x14, 0xff, ...new Array<number>(16).fill(0), 0x36]);
  /** Connect time in the log; the record is stamped 09:23:19. */
  const CONNECTED_461 = '2026-10-10T09:23:02.077Z';

  interface SessionOptions {
    now: string;
    deviceAddress?: string;
    manufacturerData?: { id: number; data: Buffer };
    /** Frames parsed after onSessionStart and before onConnected. */
    beforeConnect?: Buffer[];
  }

  /**
   * One session in transport order (onSessionStart, onConnected, frames), with
   * every write collected. Returns the last reading the frames produced.
   */
  async function runSession(
    adapter: QnScaleAdapter,
    frames: Buffer[],
    opts: SessionOptions,
    writes: number[][] = [],
  ) {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(opts.now));
      const ctx = {
        write: async (_uuid: string, data: Buffer | number[]) => {
          writes.push([...data]);
        },
        read: async () => Buffer.alloc(0),
        subscribe: async () => {},
        profile: defaultProfile(),
        deviceAddress: opts.deviceAddress ?? '',
        availableChars: new Set<string>(),
        ...(opts.manufacturerData ? { manufacturerData: opts.manufacturerData } : {}),
      } as unknown as ConnectionContext;
      adapter.onSessionStart?.();
      let reading = null;
      for (const frame of opts.beforeConnect ?? []) {
        reading = adapter.parseNotification(frame) ?? reading;
      }
      await adapter.onConnected(ctx);
      for (const frame of frames) {
        reading = adapter.parseNotification(frame) ?? reading;
        await vi.advanceTimersByTimeAsync(100);
      }
      return reading;
    } finally {
      vi.useRealTimers();
    }
  }

  describe('decodeStoredRecord', () => {
    it('reads both resistances big-endian at [12..13] and [14..15]', () => {
      expect(decodeStoredRecord(RECORD_461)).toEqual({
        weight: 71.65,
        recordSeconds: 844939399,
        r50: 4303,
        r500: 4301,
      });
    });

    it('needs at least 16 bytes', () => {
      expect(decodeStoredRecord(RECORD_461.subarray(0, 15))).toBeNull();
    });
  });

  // No body sends 4303 as it is, so without an advertisement the 18-byte
  // dialect reads it unscrambled (#463, D071).
  it('reads the #461 record without an advertisement unscrambled, as no body sends 4303', async () => {
    const reading = await runSession(makeAdapter(), [INFO_461, RECORD_461], {
      now: CONNECTED_461,
    });
    expect(reading).toEqual({ weight: 71.65, impedance: 502 });
  });

  it('still re-queries after the empty record #461 sent first', async () => {
    const writes: number[][] = [];
    const adapter = makeAdapter();
    await runSession(adapter, [INFO_461], { now: CONNECTED_461 }, writes);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-10-10T09:23:05.302Z'));
      writes.length = 0;
      expect(adapter.parseNotification(EMPTY_461)).toBeNull();
      await vi.advanceTimersByTimeAsync(3000);
      expect(writes.filter((w) => w[0] === 0x22)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // A classic scale's 0x23 has its own layout, which is not read at all (D068).
  it('leaves a classic session alone (#283)', async () => {
    const reading = await runSession(makeAdapter(), [INFO_283, RECORD_283], {
      now: '2026-07-19T04:37:40Z',
    });
    expect(reading).toBeNull();
  });

  // The scrambled impedance. The #461 advertisement sets the flag; the #75
  // Renpho Elis 1 advertisement (bluetoothctl dump in #75) is the same model
  // family with it clear, and that unit sends ~505 ohm as it is.
  const ADVERT_461 = {
    id: 0xffff,
    data: Buffer.from([
      0x08, 0x14, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x02, 0x61, 0x08, 0x01, 0x00,
      0x15,
    ]),
  };
  const ADDRESS_461 = '020000000001';
  const ADVERT_ELIS1 = {
    id: 0xffff,
    data: Buffer.from([
      0x09, 0x5b, 0x01, 0x00, 0x00, 0x1a, 0x9a, 0x0e, 0x00, 0x04, 0xff, 0x60, 0x08, 0x00, 0x00,
      0x01,
    ]),
  };
  const ADDRESS_ELIS1 = 'FF04000E9A1A';
  /** The maintainer's classic unit: 11 bytes, no marker at [11]. */
  const ADVERT_CLASSIC = {
    id: 0xffff,
    data: Buffer.from([0x05, 0x5d, 0x00, 0x00, 0x00, 0x04, 0xa1, 0x13, 0x00, 0x03, 0xff]),
  };

  describe('decryptQnResistance', () => {
    it('unscrambles the #461 values to a body resistance', () => {
      expect(decryptQnResistance(0x10cf)).toBe(502); // 4303, the record's R50
      expect(decryptQnResistance(0x10cd)).toBe(500); // 4301, its R500
      expect(decryptQnResistance(0x10dd)).toBe(501); // 4317, the reporter's earlier reading
    });

    it('is its own inverse for every byte', () => {
      for (let b = 0; b < 256; b++) {
        const v = (b << 8) | b;
        expect(decryptQnResistance(decryptQnResistance(v))).toBe(v);
      }
    });
  });

  describe('qnAdvertTraits', () => {
    it('reads model 129 with the scrambled flag from the #461 advertisement', () => {
      expect(qnAdvertTraits(ADVERT_461, ADDRESS_461)).toEqual({ category: 129, scrambled: true });
    });

    it('reads model 128 without the flag from the #75 Elis 1 advertisement', () => {
      expect(qnAdvertTraits(ADVERT_ELIS1, ADDRESS_ELIS1)).toEqual({
        category: 128,
        scrambled: false,
      });
    });

    it('finds no marker in the 11-byte classic advertisement', () => {
      expect(qnAdvertTraits(ADVERT_CLASSIC, 'FF030013A104')).toEqual({
        category: null,
        scrambled: false,
      });
    });

    it('ignores an advertisement whose MAC is not the connected device', () => {
      expect(qnAdvertTraits(ADVERT_461, ADDRESS_ELIS1)).toBeNull();
    });

    it('skips the MAC check when the transport has no address', () => {
      expect(qnAdvertTraits(ADVERT_461, '')).toEqual({ category: 129, scrambled: true });
    });

    it('ignores a company id the vendor SDK does not use', () => {
      expect(qnAdvertTraits({ ...ADVERT_461, id: 0x1a10 }, ADDRESS_461)).toBeNull();
      expect(qnAdvertTraits({ ...ADVERT_461, id: 0x01a8 }, ADDRESS_461)).toEqual({
        category: 129,
        scrambled: true,
      });
    });

    it('needs manufacturer data', () => {
      expect(qnAdvertTraits(undefined, ADDRESS_461)).toBeNull();
    });
  });

  it('unscrambles the #461 record when its advertisement says so', async () => {
    const reading = await runSession(makeAdapter(), [INFO_461, RECORD_461], {
      now: CONNECTED_461,
      deviceAddress: ADDRESS_461,
      manufacturerData: ADVERT_461,
    });
    expect(reading).toEqual({ weight: 71.65, impedance: 502 });
  });

  // The next session has an advertisement without the flag (the classic
  // one, address check skipped): without one at all it would be read
  // unscrambled for another reason (D071).
  it('does not carry the flag into the next session', async () => {
    const adapter = makeAdapter();
    await runSession(adapter, [INFO_461], {
      now: CONNECTED_461,
      deviceAddress: ADDRESS_461,
      manufacturerData: ADVERT_461,
    });
    const reading = await runSession(adapter, [INFO_461, RECORD_461], {
      now: CONNECTED_461,
      manufacturerData: ADVERT_CLASSIC,
    });
    expect(reading).toEqual({ weight: 71.65, impedance: 4303 });
  });

  it('leaves the record as sent when the advertisement belongs to another device', async () => {
    const reading = await runSession(makeAdapter(), [INFO_461, RECORD_461], {
      now: CONNECTED_461,
      deviceAddress: ADDRESS_ELIS1,
      manufacturerData: ADVERT_461,
    });
    expect(reading).toEqual({ weight: 71.65, impedance: 4303 });
  });

  it('leaves a classic session alone with its 11-byte advertisement too', async () => {
    const reading = await runSession(makeAdapter(), [INFO_283, RECORD_283], {
      now: '2026-07-19T04:37:40Z',
      deviceAddress: 'FF030013A104',
      manufacturerData: ADVERT_CLASSIC,
    });
    expect(reading).toBeNull();
  });

  // Live 0x10 path. No live frame from the #461 unit exists, so this pairs its
  // advertisement (address check skipped) with a real live frame from another
  // unit (#253, R 501 sent as is): it checks the wiring and the refutation
  // warning, not a value.
  describe('live frame', () => {
    it('reads it as sent without the flag', async () => {
      const reading = await runSession(makeAdapter(), [INFO_253, LIVE_253], {
        now: '2026-07-10T13:28:40Z',
      });
      expect(reading).toEqual({ weight: 84.8, impedance: 501 });
    });

    it('unscrambles it with the flag, and warns once that the result is not a body', async () => {
      const warn = vi.spyOn(bleLog, 'warn').mockImplementation(() => {});
      try {
        const reading = await runSession(makeAdapter(), [INFO_253, LIVE_253, LIVE_253], {
          now: '2026-07-10T13:28:40Z',
          manufacturerData: ADVERT_461,
        });
        expect(reading).toEqual({ weight: 84.8, impedance: 4317 });
        const notABody = warn.mock.calls.filter((c) => String(c[0]).includes('not a body'));
        expect(notABody).toHaveLength(1);
      } finally {
        warn.mockRestore();
      }
    });

    it('treats an unscrambled 0xffff as no contact', async () => {
      // Synthetic: the #253 frame with R50 overwritten (checksum left stale,
      // this branch does not check it). No scale in our logs sent 0xffff; the
      // 60000 cut-off is the vendor SDK's.
      const noContact = Buffer.from(LIVE_253);
      noContact.writeUInt16BE(0xffff, 7);
      const reading = await runSession(makeAdapter(), [INFO_253, noContact], {
        now: '2026-07-10T13:28:40Z',
        manufacturerData: ADVERT_461,
      });
      // R1 reads as 0 (no contact) after unscrambling.
      expect(reading).toEqual({ weight: 84.8, impedance: 0 });
    });
  });

  // #463, 2026-10-20 19:39: no advertisement reached the session, and the
  // scrambled 4317 went out as sent and was dropped. On the 18-byte dialect a
  // resistance with high byte 0x10 or 0x12 is now read unscrambled, and the
  // connection says once that the flag is unknown (D071). The finals are the
  // module's real frames; the derived ones say what they change.
  describe('impedance without an advertisement (#463, D071)', () => {
    const UNKNOWN =
      'QN: no advertisement reached this connection, so whether the scale scrambles its ' +
      'impedance is not known: one of 4096-4351 or 4608-4863 Ohm, which only a scrambled body ' +
      'gives, is read unscrambled, any other as sent, so a scrambled one of 151-255, 512-767 ' +
      'or 1024-1200 Ohm can be off by up to 39 Ohm (#463)';
    async function withInfo(
      adapter: QnScaleAdapter,
      frames: Buffer[],
      opts: SessionOptions,
    ): Promise<{ reading: ScaleReading | null; infoLines: string[] }> {
      const infoLines: string[] = [];
      const info = vi.spyOn(bleLog, 'info').mockImplementation((m) => void infoLines.push(m));
      try {
        const reading = await runSession(adapter, frames, opts);
        return { reading, infoLines };
      } finally {
        info.mockRestore();
      }
    }
    const AT_1019 = { now: '2026-10-19T16:38:13.480Z', deviceAddress: ADDRESS_461 };
    /** FINAL_1019 with R50 at [7..8] set to `raw`, [14] recomputed. */
    const finalWithR50 = (raw: number): Buffer =>
      derive(FINAL_1019, { 7: raw >> 8, 8: raw & 0xff });

    it('reads the 2026-10-19 final unscrambled and says once that the flag is unknown', async () => {
      // 0x12 three times, as the scale repeats it.
      const { reading, infoLines } = await withInfo(
        makeAdapter(),
        [INFO_1019, INFO_1019, INFO_1019, FINAL_1019],
        AT_1019,
      );
      expect(reading).toEqual({ weight: 71.15, impedance: 499 });
      expect(infoLines.filter((l) => l === UNKNOWN)).toHaveLength(1);
    });

    it('reads the 2026-10-20 17:58 record the same way without its advertisement', async () => {
      const { reading } = await withInfo(makeAdapter(), [INFO_1020, RECORD_1758], {
        now: '2026-10-20T17:58:11.269Z',
        deviceAddress: ADDRESS_461,
      });
      expect(reading).toEqual({ weight: 71.1, impedance: 504 });
    });

    it('reads it as the log of 17:58 did with the advertisement, without the line', async () => {
      const { reading, infoLines } = await withInfo(makeAdapter(), [INFO_1020, RECORD_1758], {
        now: '2026-10-20T17:58:11.269Z',
        deviceAddress: ADDRESS_461,
        manufacturerData: ADVERT_1019,
      });
      expect(reading).toEqual({ weight: 71.1, impedance: 504 });
      expect(infoLines).not.toContain(UNKNOWN);
    });

    it('leaves it to an advertisement without the flag', async () => {
      const { reading, infoLines } = await withInfo(makeAdapter(), [INFO_1019, FINAL_1019], {
        ...AT_1019,
        deviceAddress: '',
        manufacturerData: ADVERT_CLASSIC,
      });
      expect(reading).toEqual({ weight: 71.15, impedance: 4315 });
      expect(infoLines).not.toContain(UNKNOWN);
    });

    it('leaves a session without a 0x12 as sent, and says nothing', async () => {
      const { reading, infoLines } = await withInfo(makeAdapter(), [FINAL_1019], AT_1019);
      expect(reading).toEqual({ weight: 71.15, impedance: 4315 });
      expect(infoLines).not.toContain(UNKNOWN);
    });

    it('says nothing on the 19-byte dialect', async () => {
      const { infoLines } = await withInfo(makeAdapter(), [INFO_ARBOLEAF_331], AT_1019);
      expect(infoLines).not.toContain(UNKNOWN);
    });

    it.each([
      // Out of the body range, but unscrambled into it too: edge values a
      // clear resistance can have, so they stay as sent.
      ['1205 (0x04b5)', 1205, 1205],
      ['140 (0x008c)', 140, 140],
      // In the range: never touched, scrambled or not.
      ['513 (0x0201)', 0x0201, 0x0201],
      // High byte 0x12: unscrambled into 768-1023.
      ['4829 (0x12dd)', decryptQnResistance(0x12dd), 0x12dd],
    ])('reads R50 %s as %s', async (_label, expected, raw) => {
      const frame = finalWithR50(raw);
      expect(hasValidSumChecksum(frame)).toBe(true);
      const { reading, infoLines } = await withInfo(makeAdapter(), [INFO_1019, frame], AT_1019);
      expect(reading).toEqual({ weight: 71.15, impedance: expected });
      // Said whether or not this value is changed.
      expect(infoLines.filter((l) => l === UNKNOWN)).toHaveLength(1);
    });

    // BlueZ can expose a company id with an empty payload, and the transports
    // hand none over then; a company id without bytes still carries no flag.
    it('counts a company id without bytes as no advertisement', async () => {
      const { reading, infoLines } = await withInfo(makeAdapter(), [INFO_1019, FINAL_1019], {
        ...AT_1019,
        manufacturerData: { id: 0xffff, data: Buffer.alloc(0) },
      });
      expect(reading).toEqual({ weight: 71.15, impedance: 499 });
      expect(infoLines.filter((l) => l === UNKNOWN)).toHaveLength(1);
    });

    // QN's comments allow a 0x12 before onConnected; with no 0x12 after it,
    // the line has to come from onConnected, and a later 0x12 adds none.
    it('says it once when the 0x12 came before onConnected', async () => {
      const once = await withInfo(makeAdapter(), [FINAL_1019], {
        ...AT_1019,
        beforeConnect: [INFO_1019],
      });
      expect(once.reading).toEqual({ weight: 71.15, impedance: 499 });
      expect(once.infoLines.filter((l) => l === UNKNOWN)).toHaveLength(1);
      const { reading, infoLines } = await withInfo(makeAdapter(), [INFO_1019, FINAL_1019], {
        ...AT_1019,
        beforeConnect: [INFO_1019],
      });
      expect(reading).toEqual({ weight: 71.15, impedance: 499 });
      expect(infoLines.filter((l) => l === UNKNOWN)).toHaveLength(1);
    });

    it('unscrambles 0x12dd into the body range', () => {
      expect(decryptQnResistance(0x12dd)).toBeGreaterThanOrEqual(768);
      expect(decryptQnResistance(0x12dd)).toBeLessThanOrEqual(1023);
    });

    it('decides per session: with an advertisement after one without, and the line again', async () => {
      const adapter = makeAdapter();
      const first = await withInfo(adapter, [INFO_1019, FINAL_1019], AT_1019);
      expect(first.reading).toEqual({ weight: 71.15, impedance: 499 });
      const second = await withInfo(adapter, [INFO_1019, FINAL_1019], {
        ...AT_1019,
        deviceAddress: '',
        manufacturerData: ADVERT_CLASSIC,
      });
      expect(second.reading).toEqual({ weight: 71.15, impedance: 4315 });
      const third = await withInfo(adapter, [INFO_1019, FINAL_1019], AT_1019);
      expect(third.reading).toEqual({ weight: 71.15, impedance: 499 });
      expect(third.infoLines.filter((l) => l === UNKNOWN)).toHaveLength(1);
    });
  });

  // #463: the Physiq's first connection after step 3 of the reporter's test,
  // from the public DEBUG log of 2026-10-16. The record in it is a weigh-in
  // the scale kept from 259 s before the session (2026-10-13T17:59:38Z, user
  // slot 1). Frames are from that log; where a frame carries the scale's own
  // body fat (0x23 [16..17], live 0x10 [11..12]) those two bytes are zeroed
  // and the checksum recomputed. Nothing here reads them.
  describe('18-byte stored weigh-in from before the session (#463)', () => {
    const INFO_463 = Buffer.from([
      0x12, 0x12, 0xff, 0x01, 0x00, 0x00, 0x00, 0x00, 0x02, 0x13, 0x07, 0x16, 0x00, 0x01, 0x05,
      0x9f, 0x32, 0x2d,
    ]);
    const MEASURING_463 = Buffer.from([
      0x10, 0x0f, 0xff, 0x01, 0x01, 0x1b, 0xf8, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x33,
    ]);
    /** The live result after it, 71.60 kg / 507 Ohm; [11..12] zeroed, [14] recomputed. */
    const LIVE_463 = Buffer.from([
      0x10, 0x0f, 0xff, 0x01, 0x02, 0x1b, 0xf8, 0x10, 0xfb, 0x10, 0xf9, 0x00, 0x00, 0x00, 0x48,
    ]);
    /**
     * The final live frame of the 2026-10-13 18:10 session (#463 comment of
     * 2026-10-13T18:39Z), 71.55 kg / R50 4349; [11..12] zeroed, [14] recomputed.
     */
    const LIVE_463B = Buffer.from([
      0x10, 0x0f, 0xff, 0x01, 0x02, 0x1b, 0xf3, 0x10, 0xfd, 0x10, 0xfb, 0x00, 0x00, 0x00, 0x47,
    ]);
    const ADVERT_463 = {
      id: 0xffff,
      data: Buffer.from([
        0x08, 0x14, 0x01, 0x00, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x02, 0x61, 0x08, 0x01, 0x00,
        0x15,
      ]),
    };
    /** Session start in the log (onSessionStart), 259 s after the record. */
    const STARTED_463 = '2026-10-13T18:03:57.411Z';
    /** Real 20-byte 0x12 from a GE CS 10 G (#235), as makeExtendedScaleInfo. */
    const INFO_235 = Buffer.from([
      0x12, 0x14, 0xff, 0x4e, 0xc7, 0x0e, 0x00, 0x07, 0xff, 0x14, 0x0f, 0x42, 0x00, 0x08, 0x05,
      0x03, 0xe0, 0x6f, 0x2b, 0x3d,
    ]);
    /**
     * The #461 "no stored weigh-ins" 0x24 and 0x25 and its refused profile,
     * byte for byte from that log. The 0x24 and 0x25 after the 2026-10-20
     * 19:39 record are these bytes too, as are those of the 10-13 record with
     * their payload zeroed.
     */
    const EMPTY_24_461 = Buffer.from([0x24, 0x10, 0xff, ...new Array<number>(12).fill(0), 0x33]);
    const EMPTY_25_461 = Buffer.from([0x25, 0x0f, 0xff, ...new Array<number>(12).fill(0), 0x33]);
    const REFUSED_461 = Buffer.from([0xa1, 0x06, 0x02, 0x01, 0x00, 0xaa]);

    /** What a session has collected so far. */
    interface Collected {
      readings: ScaleReading[];
      writes: number[][];
      lines: string[];
      /** The info lines alone, in order (also in `lines`). */
      infoLines: string[];
    }

    /**
     * A frame to feed, a number of milliseconds to let pass, or a check to run
     * on what has been collected at that point.
     */
    type Step = Buffer | number | ((collected: Collected) => void);

    /**
     * One session in transport order, frames 100 ms apart unless a number
     * says otherwise, ended with onSessionEnd. Collects every reading, every
     * write and every debug and info line, and the info lines apart.
     */
    async function session(
      adapter: QnScaleAdapter,
      steps: Step[],
      now: string,
      advert: { id: number; data: Buffer } | null = ADVERT_463,
    ) {
      const writes: number[][] = [];
      const readings: ScaleReading[] = [];
      const lines: string[] = [];
      const infoLines: string[] = [];
      const debug = vi.spyOn(bleLog, 'debug').mockImplementation((m) => void lines.push(m));
      const info = vi.spyOn(bleLog, 'info').mockImplementation((m) => {
        lines.push(m);
        infoLines.push(m);
      });
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date(now));
        const ctx = {
          write: async (_uuid: string, data: Buffer | number[]) => {
            writes.push([...data]);
          },
          read: async () => Buffer.alloc(0),
          subscribe: async () => {},
          profile: defaultProfile(),
          deviceAddress: ADDRESS_461,
          availableChars: new Set<string>(),
          ...(advert ? { manufacturerData: advert } : {}),
        } as unknown as ConnectionContext;
        adapter.onSessionStart?.();
        await adapter.onConnected(ctx);
        for (const step of steps) {
          if (typeof step === 'number') {
            await vi.advanceTimersByTimeAsync(step);
            continue;
          }
          if (typeof step === 'function') {
            step({ readings, writes, lines, infoLines });
            continue;
          }
          const reading = adapter.parseNotification(step);
          if (reading) readings.push(reading);
          await vi.advanceTimersByTimeAsync(100);
        }
        adapter.onSessionEnd?.();
        return { readings, writes, lines, infoLines };
      } finally {
        vi.useRealTimers();
        debug.mockRestore();
        info.mockRestore();
      }
    }

    // The other dialects keep dropping such a record; the line says why. The
    // 20-byte case pairs the GE CS 10 G's 0x12 with the #463 record, which no
    // log shows together: it checks the wiring of the line, not a decode.
    it.each([
      [
        'classic (#283)',
        [INFO_283, RECORD_283],
        '2026-07-19T04:37:40Z',
        '0x23 on the classic dialect is not decoded (#461 S3), not read: [23 13 ff 04',
      ],
      [
        'without a scale-info frame (#461)',
        [RECORD_461],
        '2026-10-10T09:30:00Z',
        '0x23 in a session without a scale-info frame, not read: [23 14 ff 01 01 f0',
      ],
      [
        '20-byte extended',
        [INFO_235, RECORD_463],
        '2026-10-13T18:09:00Z',
        'stored weigh-in 71.55 kg at 2026-10-13T17:59:38.000Z, user slot 1, is 562 s older ' +
          'than this session (window 90 s), not read',
      ],
    ])(
      'logs why it does not read an old record on the %s dialect',
      async (_label, frames, now, needle) => {
        const { readings, lines } = await session(makeAdapter(), frames, now, null);
        expect(readings).toEqual([]);
        const line = lines.find((l) => l.startsWith('QN: 0x23') || l.startsWith('QN: stored'));
        expect(line ?? '(no line)').toContain(needle);
      },
    );

    it('does not read VA values into the classic line', async () => {
      const { lines } = await session(
        makeAdapter(),
        [INFO_283, RECORD_283],
        '2026-07-19T04:37:40Z',
        null,
      );
      const line = lines.find((l) => l.includes('classic dialect is not decoded'));
      expect(line).toBeDefined();
      expect(line).not.toContain('kg');
    });

    it('names the reason, not an age, for an out-of-range record without a 0x12 (#461)', async () => {
      // The empty record #461 sent first, here without its 0x12 before it.
      const { lines } = await session(makeAdapter(), [EMPTY_461], '2026-10-10T09:23:05.302Z', null);
      const line = lines.find((l) => l.includes('without a scale-info frame')) ?? '(no line)';
      expect(line).toContain(
        'read as the VA layout it is 0 kg at 2000-01-01T00:00:00.000Z, out of range',
      );
      expect(line).not.toContain('before the session');
    });

    it('says the scale holds no stored weigh-ins when the 0x23 count is 0 (#461)', async () => {
      // The empty record #461 sent first, after its own 0x12.
      const { lines } = await session(
        makeAdapter(),
        [INFO_461, EMPTY_461],
        '2026-10-10T09:23:05.302Z',
      );
      expect(lines).toContain('QN: 0x23 says the scale holds no stored weigh-ins (#463)');
    });

    describe('with ble.qn_user_key (D065)', () => {
      /** The #463 handshake up to and past our 0x22, as in the log. */
      const HANDSHAKE: Step[] = [INFO_463, READY_461, CONFIG_REQ_461, VISIT_OK_463, 1000];
      /** The record as the reading it must become. */
      const STORED: ScaleReading = {
        weight: 71.55,
        impedance: 497,
        timestamp: new Date('2026-10-13T17:59:38.000Z'),
        fromMemory: true,
      };
      const keyed = (): QnScaleAdapter => {
        const adapter = makeAdapter();
        adapter.configure({ qnUserKey: 1000 });
        return adapter;
      };

      // The session time is chosen (562 s after the record); the frames are real.
      it('reports a record from minutes before the session as history with its own time', async () => {
        const { readings, lines } = await session(
          keyed(),
          [...HANDSHAKE, MEASURING_463, RECORD_463],
          '2026-10-13T18:09:00Z',
        );
        expect(readings).toEqual([STORED]);
        expect(lines).toContain(
          'QN: stored weigh-in 71.55 kg at 2026-10-13T17:59:38.000Z, user slot 1, record 1 of 1, ' +
            'reported as history (#463)',
        );
      });

      it('reports the #463 record from 259 s before the session as history, too', async () => {
        const { readings } = await session(
          keyed(),
          [...HANDSHAKE, MEASURING_463, RECORD_463],
          STARTED_463,
        );
        expect(readings).toEqual([STORED]);
      });

      it('reports it once: not in the next session, nor after a restart that kept the mark', async () => {
        const adapter = keyed();
        await session(adapter, [...HANDSHAKE, RECORD_463], '2026-10-13T18:09:00Z');
        expect(adapter.dedupMark()).toBe(845229578);

        const next = await session(adapter, [...HANDSHAKE, RECORD_463], '2026-10-13T18:20:00Z');
        expect(next.readings).toEqual([]);
        expect(next.lines).toContain(
          'QN: stored weigh-in 71.55 kg at 2026-10-13T17:59:38.000Z was already reported (#463)',
        );

        const restarted = keyed();
        restarted.restoreDedupMark(845229578);
        const after = await session(restarted, [...HANDSHAKE, RECORD_463], '2026-10-13T18:20:00Z');
        expect(after.lines).toContain(
          'QN: stored weigh-in 71.55 kg at 2026-10-13T17:59:38.000Z was already reported (#463)',
        );
        expect(after.readings).toEqual([]);
      });

      it("does not export #461's record with no user from a session without an accepted profile", async () => {
        // #461's record (slot 0xf0, 09:23:19Z) after its own 0x12, 401 s later.
        // No ready frame, so no profile went out at all: the scale cannot have
        // accepted one.
        const { readings, lines } = await session(
          keyed(),
          [INFO_461, RECORD_461],
          '2026-10-10T09:30:00Z',
        );
        expect(readings).toEqual([]);
        expect(lines).toContain(
          'QN: a stored weigh-in (71.65 kg at 2026-10-10T09:23:19.000Z, assigned to no user) is ' +
            'not exported: the scale did not accept the profile for user slot 1 in this ' +
            'session, and a stored weigh-in goes out only in a connection in which it has (#463)',
        );
      });

      it('names ble.qn_user_key for a record with no user without the option', async () => {
        // With the option it can go out (D072), so the line points at it.
        const { lines } = await session(
          makeAdapter(),
          [INFO_461, RECORD_461],
          '2026-10-10T09:30:00Z',
        );
        expect(lines).toContain(
          'QN: a stored weigh-in (71.65 kg at 2026-10-10T09:23:19.000Z, assigned to no user) is ' +
            'not exported: without ble.qn_user_key ble-scale-sync does not export a weigh-in ' +
            'this scale kept from before the connection (#463)',
        );
      });

      // #463, 2026-10-20 19:39 (D072): the scale kept the 19:28 weigh-in for no
      // user, and every offline weigh-in of that day was such a record. The
      // frames are the module's 2026-10-20 ones, with the acceptance 293 ms
      // after the config request as in the log; the repeated 0x12 and the AE02
      // challenge of that session are left out. The sessions carry the unit's
      // advertisement (ADVERT_1019, which the 17:58 session had byte for byte),
      // so the impedance does not depend on how a session without one is read.
      describe('a weigh-in the scale kept for no user (0xf0)', () => {
        /** onConnected in the 19:39 log; the record is 694 s older. */
        const STARTED_1020 = '2026-10-20T19:39:50.232Z';
        const SESSION_1020: Step[] = [INFO_1020, READY_461, CONFIG_REQ_461, 193, VISIT_OK_463];
        /** RECORD_1928 as the reading it must become: R50 4303 unscrambled. */
        const NO_USER: ScaleReading = {
          weight: 72.6,
          impedance: 502,
          timestamp: new Date('2026-10-20T19:28:16.000Z'),
          fromMemory: true,
        };
        const run1020 = (adapter: QnScaleAdapter, steps: Step[], now = STARTED_1020) =>
          session(adapter, steps, now, ADVERT_1019);

        it('reports the weigh-in the scale kept for no user as history, next to the live one', async () => {
          const adapter = keyed();
          const { readings, lines, infoLines } = await run1020(adapter, [
            ...SESSION_1020,
            MEASURING_1020,
            RECORD_1928,
            EMPTY_24_461,
            EMPTY_25_461,
            MEASURING_1020,
            FINAL_1020,
          ]);
          expect(readings).toEqual([NO_USER, { weight: 72.55, impedance: 501 }]);
          // No slot to name: the runtime attributes it by its weight (D027).
          expect('userIndex' in readings[0]).toBe(false);
          expect(adapter.isFinal(readings[1])).toBe(true);
          expect(adapter.completionHoldMs).toBeUndefined();
          expect(lines).toContain(
            'QN: stored weigh-in 72.6 kg at 2026-10-20T19:28:16.000Z, assigned to no user, ' +
              'record 1 of 1, reported as history (#463)',
          );
          expect(infoLines.some((l) => l.includes('is not exported'))).toBe(false);
          expect(adapter.dedupMark()).toBe(845839696);
        });

        it.each([
          [
            'without ble.qn_user_key',
            makeAdapter,
            [INFO_1020, READY_461, CONFIG_REQ_461, 193, REFUSED_461, RECORD_1928],
            'without ble.qn_user_key ble-scale-sync does not export a weigh-in this scale kept ' +
              'from before the connection (#463)',
          ],
          [
            'when the scale refused the profile',
            keyed,
            [INFO_1020, READY_461, CONFIG_REQ_461, 193, REFUSED_461, RECORD_1928],
            'the scale did not accept the profile for user slot 1 in this session, and a ' +
              'stored weigh-in goes out only in a connection in which it has (#463)',
          ],
          [
            "after openScale's profile went out (the 0x12 after the ready frame)",
            keyed,
            [READY_461, INFO_1020, CONFIG_REQ_461, 193, VISIT_OK_463, RECORD_1928],
            "this session sent openScale's profile, not the first user with ble.qn_user_key " +
              '(the 18-byte 0x12 came after the handshake), and a stored weigh-in goes out only ' +
              "in a connection in which the scale accepted the first user's profile (#463)",
          ],
        ] as const)('does not export it, and says why, %s', async (_label, make, steps, why) => {
          const { readings, infoLines } = await run1020(make(), [...steps]);
          expect(readings).toEqual([]);
          const line =
            'QN: a stored weigh-in (72.6 kg at 2026-10-20T19:28:16.000Z, assigned to no user) ' +
            `is not exported: ${why}`;
          expect(infoLines.filter((l) => l === line)).toHaveLength(1);
        });

        it('reports a weigh-in kept for no user once: not in the next session, nor after a restart that kept the mark', async () => {
          const adapter = keyed();
          const first = await run1020(adapter, [...SESSION_1020, RECORD_1928]);
          expect(first.readings).toEqual([NO_USER]);
          expect(adapter.dedupMark()).toBe(845839696);
          const already =
            'QN: stored weigh-in 72.6 kg at 2026-10-20T19:28:16.000Z was already reported (#463)';

          const next = await run1020(
            adapter,
            [...SESSION_1020, RECORD_1928],
            '2026-10-20T19:50:00Z',
          );
          expect(next.readings).toEqual([]);
          expect(next.lines).toContain(already);

          const restarted = keyed();
          restarted.restoreDedupMark(845839696);
          const after = await run1020(
            restarted,
            [...SESSION_1020, RECORD_1928],
            '2026-10-20T19:50:00Z',
          );
          expect(after.readings).toEqual([]);
          expect(after.lines).toContain(already);
        });

        // The 17:58 session (onConnected 17:58:11.272), and the same record
        // handed over again at a time chosen: no log shows that.
        it("takes the 17:58 weigh-in with no user as that session's own, and drops it as that one when handed over again", async () => {
          const adapter = keyed();
          const first = await run1020(
            adapter,
            [...SESSION_1020, RECORD_1758],
            '2026-10-20T17:58:11.272Z',
          );
          expect(first.readings).toEqual([{ weight: 71.1, impedance: 504 }]);
          const again = await run1020(
            adapter,
            [...SESSION_1020, RECORD_1758],
            '2026-10-20T18:05:00Z',
          );
          expect(again.readings).toEqual([]);
          expect(again.lines.some((l) => l.includes('is the live result reported at'))).toBe(true);
        });

        it('does not read one from more than a year ago', async () => {
          const { readings, lines } = await run1020(
            keyed(),
            [...SESSION_1020, RECORD_1928],
            '2027-10-21T00:00:00Z',
          );
          expect(readings).toEqual([]);
          expect(lines).toContain(
            'QN: stored weigh-in 72.6 kg at 2026-10-20T19:28:16.000Z is not from the past year, ' +
              'dropped (#463)',
          );
        });

        // RECORD_1928 with its slot [5] set to 2, [19] recomputed: no real
        // record of slot 2 exists.
        it.each([
          ['with ble.qn_user_key', keyed],
          ['without it', makeAdapter],
        ] as const)('still drops a record of another user slot, %s', async (_label, make) => {
          const slot2 = derive(RECORD_1928, { 5: 2 });
          const { readings, infoLines } = await run1020(make(), [...SESSION_1020, slot2]);
          expect(readings).toEqual([]);
          expect(infoLines).toEqual([
            'QN: a stored weigh-in (72.6 kg at 2026-10-20T19:28:16.000Z) is not exported: the ' +
              'scale assigned it to its user slot 2, and ble-scale-sync sends the profile of ' +
              'slot 1 (#463)',
          ]);
        });
      });

      it('does not export a record of another user slot', async () => {
        // No real record of slot 2 exists; the 0x22 mask asks for slot 1 and
        // unassigned records only.
        const { readings, lines } = await session(
          keyed(),
          [...HANDSHAKE, RECORD_463_SLOT2],
          '2026-10-13T18:09:00Z',
        );
        expect(readings).toEqual([]);
        expect(lines).toContain(
          'QN: a stored weigh-in (71.55 kg at 2026-10-13T17:59:38.000Z) is not exported: the ' +
            'scale assigned it to its user slot 2, and ble-scale-sync sends the profile of ' +
            'slot 1 (#463)',
        );
      });

      describe('with ble.qn_user_slot (#501)', () => {
        const SLOT2_HANDSHAKE: Step[] = [INFO_463, READY_461, CONFIG_REQ_461, ACCEPTED_SLOT2, 1000];
        const slotted = (): QnScaleAdapter => {
          const adapter = makeAdapter();
          adapter.configure({ qnUserKey: 1000, qnUserSlot: 2 });
          return adapter;
        };

        it('reports a record of that slot as history', async () => {
          const { readings, lines } = await session(
            slotted(),
            [...SLOT2_HANDSHAKE, RECORD_463_SLOT2],
            '2026-10-13T18:09:00Z',
          );
          expect(readings).toEqual([STORED]);
          expect(lines).toContain(
            'QN: stored weigh-in 71.55 kg at 2026-10-13T17:59:38.000Z, user slot 2, record 1 ' +
              'of 1, reported as history (#463)',
          );
        });

        it('does not export a record of slot 1', async () => {
          const { readings, lines } = await session(
            slotted(),
            [...SLOT2_HANDSHAKE, RECORD_463],
            '2026-10-13T18:09:00Z',
          );
          expect(readings).toEqual([]);
          expect(lines).toContain(
            'QN: a stored weigh-in (71.55 kg at 2026-10-13T17:59:38.000Z) is not exported: the ' +
              'scale assigned it to its user slot 1, and ble-scale-sync sends the profile of ' +
              'slot 2 (#463)',
          );
        });

        it('does not hold a live weigh-in when the scale accepted another slot', async () => {
          const adapter = slotted();
          const { readings, lines } = await session(
            adapter,
            [INFO_463, READY_461, CONFIG_REQ_461, 350, VISIT_OK_463, 1000, MEASURING_463, LIVE_463],
            STARTED_463,
          );
          expect(readings).toHaveLength(1);
          expect(adapter.isFinal(readings[0])).toBe(true);
          expect(lines.some((l) => l.startsWith('QN: holding the weigh-in'))).toBe(false);
        });

        it('does not export it when the scale accepted another slot than the one sent', async () => {
          const { readings, lines } = await session(
            slotted(),
            [INFO_463, READY_461, CONFIG_REQ_461, VISIT_OK_463, 1000, RECORD_463_SLOT2],
            '2026-10-13T18:09:00Z',
          );
          expect(readings).toEqual([]);
          expect(lines).toContain(
            'QN: a stored weigh-in (71.55 kg at 2026-10-13T17:59:38.000Z) is not exported: the ' +
              'scale did not accept the profile for user slot 2 in this session, so it is not ' +
              'known whose it is (#463)',
          );
        });
      });

      it('does not export it when the scale refused the profile in this session', async () => {
        // Refused, `a1 06 02 01 00 aa`, from the #461 log, in place of the
        // accepted answer of the #463 session.
        const REFUSED = Buffer.from([0xa1, 0x06, 0x02, 0x01, 0x00, 0xaa]);
        const { readings, lines } = await session(
          keyed(),
          [INFO_463, READY_461, CONFIG_REQ_461, REFUSED, 1000, RECORD_463],
          '2026-10-13T18:09:00Z',
        );
        expect(readings).toEqual([]);
        expect(lines).toContain(
          'QN: a stored weigh-in (71.55 kg at 2026-10-13T17:59:38.000Z) is not exported: the ' +
            'scale did not accept the profile for user slot 1 in this session, so it is not ' +
            'known whose it is (#463)',
        );
      });

      it("does not export it when the scale accepted openScale's profile, not the first user's", async () => {
        // The #463 frames with the ready frame before the 0x12: the ready step
        // has already chosen openScale's frames, so the accepted visit is
        // openScale's constant (key 8), and slot 1 need not be users[0].
        const { readings, writes, lines } = await session(
          keyed(),
          [READY_461, INFO_463, CONFIG_REQ_461, VISIT_OK_463, 1000, RECORD_463],
          '2026-10-13T18:09:00Z',
        );
        const visit = writes.find((w) => w[0] === 0xa0 && w[1] === 0x0d && w[2] === 0x02);
        expect(visit).toEqual([
          0xa0, 0x0d, 0x02, 0x01, 0x00, 0x08, 0x00, 0x21, 0x06, 0xb8, 0x04, 0x02, 0x9d,
        ]);
        expect(readings).toEqual([]);
        expect(lines).toContain(
          'QN: a stored weigh-in (71.55 kg at 2026-10-13T17:59:38.000Z) is not exported: this ' +
            "session sent openScale's profile, not the first user with ble.qn_user_key (the " +
            '18-byte 0x12 came after the handshake), so it is not known whose it is (#463)',
        );
      });

      it("does not take a record stamped hours after its receipt as this session's weigh-in", async () => {
        // The session time is chosen: 13:00Z, five hours before the record's
        // stamp, as a scale whose clock a vendor app set with a UTC+8 base
        // would show a 09:59Z weigh-in (R-6). Read as fresh it ended the
        // session as a live 71.55 kg without a time, before the real weigh-in.
        const adapter = keyed();
        const { readings, lines } = await session(
          adapter,
          [INFO_463, RECORD_463],
          '2026-10-13T13:00:00Z',
        );
        expect(readings).toEqual([]);
        expect(lines).toContain(
          'QN: stored weigh-in 71.55 kg at 2026-10-13T17:59:38.000Z, user slot 1, is stamped ' +
            "17978 s ahead of this host's clock, so it is not the weigh-in of this session, not " +
            'read (#463)',
        );
      });

      // The record arrives 100 ms after the session's start time, so these two
      // put it exactly 60.000 s and 60.001 s ahead of the host's clock.
      it('still takes a record stamped up to a minute ahead as the weigh-in of this session', async () => {
        const { readings } = await session(
          keyed(),
          [INFO_463, RECORD_463],
          '2026-10-13T17:58:37.900Z',
        );
        expect(readings).toEqual([{ weight: 71.55, impedance: 497 }]);
      });

      it('does not take one stamped a millisecond more than a minute ahead', async () => {
        const { readings, lines } = await session(
          keyed(),
          [INFO_463, RECORD_463],
          '2026-10-13T17:58:37.899Z',
        );
        expect(readings).toEqual([]);
        expect(lines).toContain(
          'QN: stored weigh-in 71.55 kg at 2026-10-13T17:59:38.000Z, user slot 1, is stamped ' +
            "60 s ahead of this host's clock, so it is not the weigh-in of this session, not " +
            'read (#463)',
        );
      });

      it('keeps the re-query after a record stamped ahead', async () => {
        const { writes } = await session(
          keyed(),
          [INFO_463, RECORD_463, 3000],
          '2026-10-13T13:00:00Z',
        );
        expect(writes.filter((w) => w[0] === 0x22)).toHaveLength(1);
      });

      it('without ble.qn_user_key only logs it, once per session', async () => {
        const { readings, lines } = await session(
          makeAdapter(),
          [INFO_463, RECORD_463, 3000, RECORD_463],
          '2026-10-13T18:09:00Z',
        );
        expect(readings).toEqual([]);
        const line =
          'QN: a stored weigh-in (71.55 kg at 2026-10-13T17:59:38.000Z, user slot 1) is not ' +
          'exported: without ble.qn_user_key ble-scale-sync cannot tell whose it is (#463)';
        expect(lines.filter((l) => l === line)).toHaveLength(1);
      });

      // Real frames in a made-up order of events: the live result 10 s after
      // the record, and the record handed over again in the next session.
      it('drops a stored record that is the live weigh-in reported just before', async () => {
        const adapter = keyed();
        const first = await session(adapter, [INFO_463, LIVE_463B], '2026-10-13T17:59:48Z');
        expect(first.readings).toHaveLength(1);
        const { readings, lines } = await session(
          adapter,
          [...HANDSHAKE, RECORD_463],
          '2026-10-13T18:09:00Z',
        );
        expect(readings).toEqual([]);
        expect(lines.some((l) => l.includes('is the live result reported at'))).toBe(true);
      });

      it('drops a stored record it already reported as the weigh-in of an earlier session', async () => {
        // The record taken 42 s after it was stored, as this session's
        // weigh-in, and the scale handing it over again in the next session.
        const adapter = keyed();
        const first = await session(adapter, [INFO_463, RECORD_463], '2026-10-13T18:00:20Z');
        expect(first.readings).toEqual([{ weight: 71.55, impedance: 497 }]);
        const { readings, lines } = await session(
          adapter,
          [...HANDSHAKE, RECORD_463],
          '2026-10-13T18:09:00Z',
        );
        expect(readings).toEqual([]);
        expect(lines.some((l) => l.includes('is the live result reported at'))).toBe(true);
      });

      it('does not read a record from more than a year ago', async () => {
        const { readings, lines } = await session(
          keyed(),
          [...HANDSHAKE, RECORD_463],
          '2027-10-14T00:00:00Z',
        );
        expect(readings).toEqual([]);
        expect(lines).toContain(
          'QN: stored weigh-in 71.55 kg at 2026-10-13T17:59:38.000Z is not from the past year, ' +
            'dropped (#463)',
        );
      });

      it('keeps the re-query after a stored weigh-in', async () => {
        const { writes } = await session(
          keyed(),
          [INFO_463, RECORD_463, 3000],
          '2026-10-13T18:09:00Z',
        );
        expect(writes.filter((w) => w[0] === 0x22)).toHaveLength(1);
      });

      it('still ends the session on the live weigh-in after it, without a hold', async () => {
        const adapter = keyed();
        const { readings } = await session(
          adapter,
          [...HANDSHAKE, RECORD_463, LIVE_463],
          STARTED_463,
        );
        expect(readings).toEqual([STORED, { weight: 71.6, impedance: 507 }]);
        expect(adapter.isComplete(readings[1])).toBe(true);
        expect(adapter.isFinal(readings[1])).toBe(true);
        expect(adapter.completionHoldMs).toBeUndefined();
      });

      it('counts a stored weigh-in as complete whatever its impedance', async () => {
        // RECORD_463 with R50 and R500 overwritten to 150 Ohm (no real record
        // has one that low), read without the advertisement, so as sent.
        const lowR = Buffer.from(RECORD_463);
        lowR.writeUInt16BE(150, 12);
        lowR.writeUInt16BE(150, 14);
        const adapter = keyed();
        const { readings } = await session(
          adapter,
          [...HANDSHAKE, lowR],
          '2026-10-13T18:09:00Z',
          null,
        );
        expect(readings).toEqual([{ ...STORED, impedance: 150 }]);
        expect(adapter.isComplete(readings[0])).toBe(true);
        // A live reading with the same impedance still does not complete.
        expect(adapter.isComplete({ weight: 71.55, impedance: 150 })).toBe(false);
      });

      // #463, 2026-10-19 16:38: the scale accepted the profile and sent its
      // final live frame 49 ms later, before our 0x22 went out, and the session
      // ended on it (10-13 18:10 had the same 49 ms). INFO_1019, FINAL_1019
      // (no body fat in it) and ADVERT_1019 are byte for byte from that DEBUG
      // log; EMPTY_461, EMPTY_24_461 and EMPTY_25_461 are the "no stored
      // weigh-ins" answer from the #461 log, and EMPTY_24_461/EMPTY_25_461 are
      // also what the 0x24 and 0x25 of the 10-13 record are with their payload
      // zeroed. The answers with a record use the file's fat-zeroed copies of
      // real frames (RECORD_463, LIVE_463, LIVE_463B) in orders and at times no
      // log shows. No 18-byte log has a batch of more than one record, so the
      // batch of two (ofTwo) is derived from RECORD_463, and the incomplete
      // weigh-in (LOW_R_1019) from FINAL_1019.
      describe('a weigh-in that comes before the answer to the stored-record query', () => {
        /** onSessionStart in the log. */
        const STARTED_1019 = '2026-10-19T16:38:13.480Z';
        /**
         * Up to the final live frame. The profile frame goes out 200 ms after
         * the config request, so the 175 puts the acceptance 75 ms after it,
         * as in the log (14.624 -> 14.699).
         */
        const BEFORE_QUERY: Step[] = [
          INFO_1019,
          READY_461,
          CONFIG_REQ_461,
          175,
          VISIT_OK_463,
          FINAL_1019,
        ];
        /** 71.15 kg, R50 4315 unscrambled with the advertisement's flag. */
        const HELD: ScaleReading = { weight: 71.15, impedance: 499 };
        const QUERY = [0x22, 0x06, 0x00, 0x00, 0x03, 0x2b];
        const ACK = [0x1f, 0x05, 0x00, 0x10, 0x34];
        /**
         * RECORD_463 as record `index` of a batch of two, stamped `later`
         * seconds after its own time: [3], [4] and [6..9] changed, [19]
         * recomputed.
         */
        const ofTwo = (index: number, later: number): Buffer => {
          const stamp = RECORD_463.readUInt32LE(6) + later;
          return derive(RECORD_463, {
            3: 2,
            4: index,
            6: stamp & 0xff,
            7: (stamp >>> 8) & 0xff,
            8: (stamp >>> 16) & 0xff,
            9: stamp >>> 24,
          });
        };
        const STORED_2: ScaleReading = {
          ...STORED,
          timestamp: new Date('2026-10-13T18:00:38.000Z'),
        };
        /**
         * FINAL_1019 with R50 and R500 at 150 Ohm (read without the
         * advertisement, so as sent), which no live frame has: a stable weigh-in
         * that is not complete. [7..10] changed, [14] recomputed.
         */
        const LOW_R_1019 = derive(FINAL_1019, { 7: 0x00, 8: 0x96, 9: 0x00, 10: 0x96 });
        const same = (a: number[], b: number[]): boolean =>
          a.length === b.length && a.every((x, i) => x === b[i]);
        const count = (writes: number[][], frame: number[]): number =>
          writes.filter((w) => same(w, frame)).length;
        const isVisit = (w: number[]): boolean => w[0] === 0xa0 && w[1] === 0x0d && w[2] === 0x02;
        const ACCEPTED =
          'QN: the scale accepted the profile, asking it for its stored weigh-ins now, as the ' +
          'vendor app does (#463)';
        const holding = (kg: number): string =>
          `QN: holding the weigh-in (${kg} kg) for the scale's answer to the stored-record ` +
          'query, up to 3 s, longer while stored weigh-ins are still arriving (#463)';
        const ends = (why: string): string =>
          `QN: ${why}; the session ends on the weigh-in held for it (71.15 kg) (#463)`;
        const run = (adapter: QnScaleAdapter, steps: Step[], now = STARTED_1019) =>
          session(adapter, steps, now, ADVERT_1019);

        it('derives its frames only in the bytes they name', () => {
          for (const [frame, later] of [
            [ofTwo(1, 0), 0],
            [ofTwo(2, 60), 60],
          ] as const) {
            expect(hasValidSumChecksum(frame)).toBe(true);
            const changed = [...frame.keys()].filter((i) => frame[i] !== RECORD_463[i]);
            expect(changed.every((i) => [3, 4, 6, 7, 8, 9, 19].includes(i))).toBe(true);
            expect(frame.readUInt32LE(6) - RECORD_463.readUInt32LE(6)).toBe(later);
          }
          expect(hasValidSumChecksum(LOW_R_1019)).toBe(true);
          const changed = [...LOW_R_1019.keys()].filter((i) => LOW_R_1019[i] !== FINAL_1019[i]);
          expect(changed.every((i) => [7, 8, 9, 10, 14].includes(i))).toBe(true);
        });

        it('holds only a complete weigh-in', async () => {
          const adapter = keyed();
          const { readings } = await session(
            adapter,
            [...BEFORE_QUERY.slice(0, -1), LOW_R_1019, FINAL_1019, EMPTY_461],
            STARTED_1019,
            null,
          );
          // No advertisement: 150 is read as sent, 4315 unscrambled (D071).
          const full = { weight: 71.15, impedance: 499 };
          expect(readings).toEqual([{ weight: 71.15, impedance: 150 }, full, full]);
          expect(readings.map((r) => adapter.isFinal(r))).toEqual([true, false, true]);
        });

        it('asks for the stored weigh-ins as soon as the scale accepts the profile', async () => {
          const { writes, lines } = await run(keyed(), [
            ...BEFORE_QUERY.slice(0, -1),
            // 100 ms after the acceptance, still before the handshake's 0x22.
            (c) => expect(count(c.writes, QUERY)).toBe(1),
            FINAL_1019,
            1000,
          ]);
          expect(count(writes, QUERY)).toBe(1);
          const visit = writes.findIndex(isVisit);
          expect(writes.slice(visit + 1, visit + 3)).toEqual([QUERY, ACK]);
          expect(lines).toContain(ACCEPTED);
        });

        // An acceptance 250 ms after the profile frame (a slow link; the logs
        // have 75 and 84 ms) comes after the handshake's 0x22, which stays the
        // only one; the weigh-in is held for its answer all the same.
        it('asks once when the acceptance comes after the handshake has asked', async () => {
          const adapter = keyed();
          const { readings, writes } = await run(adapter, [
            INFO_1019,
            READY_461,
            CONFIG_REQ_461,
            350,
            (c) => expect(count(c.writes, QUERY)).toBe(1),
            VISIT_OK_463,
            FINAL_1019,
            EMPTY_461,
          ]);
          expect(count(writes, QUERY)).toBe(1);
          expect(readings).toEqual([HELD, HELD]);
          expect(readings.map((r) => adapter.isFinal(r))).toEqual([false, true]);
        });

        it('holds the weigh-in that came before the answer', async () => {
          const adapter = keyed();
          const { readings, writes, lines } = await run(adapter, BEFORE_QUERY);
          expect(readings).toEqual([HELD]);
          expect(adapter.isFinal(readings[0])).toBe(false);
          expect(adapter.completionHoldMs).toBe(3000);
          expect(count(writes, ACK)).toBe(1);
          expect(lines).toContain(holding(71.15));
        });

        it('ends the session on it once the scale says it holds no stored weigh-ins', async () => {
          const adapter = keyed();
          const { readings, lines } = await run(adapter, [...BEFORE_QUERY, EMPTY_461]);
          expect(readings).toEqual([HELD, HELD]);
          expect(readings[1]).not.toBe(readings[0]);
          expect(adapter.isFinal(readings[1])).toBe(true);
          expect(adapter.completionHoldMs).toBeUndefined();
          expect(lines).toContain(ends('the scale has answered the stored-record query'));
        });

        it("still holds it after a record's 0x24", async () => {
          const adapter = keyed();
          const { readings } = await run(adapter, [...BEFORE_QUERY, RECORD_463, EMPTY_24_461]);
          expect(readings).toEqual([HELD, STORED]);
          expect(adapter.completionHoldMs).toBe(3000);
        });

        it('ends it on the 0x25 of the last record, with the record as history, once', async () => {
          const adapter = keyed();
          const { readings, lines } = await run(adapter, [
            ...BEFORE_QUERY,
            RECORD_463,
            EMPTY_24_461,
            EMPTY_25_461,
            EMPTY_25_461,
            EMPTY_461,
          ]);
          expect(readings).toEqual([HELD, STORED, HELD]);
          expect(adapter.isFinal(readings[2])).toBe(true);
          expect(adapter.dedupMark()).toBe(845229578);
          expect(lines).toContain(
            'QN: stored weigh-in 71.55 kg at 2026-10-13T17:59:38.000Z, user slot 1, record 1 of ' +
              '1, reported as history (#463)',
          );
          expect(lines.filter((l) => l.includes('the session ends on the weigh-in held'))).toEqual([
            ends('the scale has answered the stored-record query'),
          ]);
        });

        // BEFORE_QUERY (2026-10-19 frames) with the 2026-10-20 19:28 record,
        // at the 19:39 session's time: real frames in an order and at a time
        // no log shows.
        it('ends it on the 0x25 of a last record kept for no user, with that record as history', async () => {
          const adapter = keyed();
          const { readings } = await run(
            adapter,
            [...BEFORE_QUERY, RECORD_1928, EMPTY_24_461, EMPTY_25_461],
            '2026-10-20T19:39:50.232Z',
          );
          expect(readings).toEqual([
            HELD,
            {
              weight: 72.6,
              impedance: 502,
              timestamp: new Date('2026-10-20T19:28:16.000Z'),
              fromMemory: true,
            },
            HELD,
          ]);
          expect(adapter.isFinal(readings[2])).toBe(true);
        });

        // The 19:39 final held, and the 17:58 record (32 s old at the chosen
        // time) coming during the hold: an order no log shows.
        it('names a record kept for no user as such when it comes during the hold', async () => {
          const { readings, infoLines } = await run(
            keyed(),
            [
              INFO_1020,
              READY_461,
              CONFIG_REQ_461,
              193,
              VISIT_OK_463,
              FINAL_1020,
              RECORD_1758,
              EMPTY_24_461,
              EMPTY_25_461,
            ],
            '2026-10-20T17:58:40Z',
          );
          expect(readings).toEqual([
            { weight: 72.55, impedance: 501 },
            { weight: 72.55, impedance: 501 },
          ]);
          expect(infoLines).toEqual([
            'QN: a stored weigh-in (71.1 kg at 2026-10-20T17:58:08.000Z, assigned to no user) is ' +
              'not exported: it came while this connection held its own weigh-in for the stored ' +
              'ones, and one from the last 90 seconds may be that weigh-in again (#463)',
          ]);
        });

        it('reports the hold as pending while records of a batch are still to come', async () => {
          const adapter = keyed();
          const { readings } = await run(adapter, [
            ...BEFORE_QUERY,
            (c) => expect(c.readings).toHaveLength(1),
            ofTwo(1, 0),
            () => expect(adapter.isCompositionPending()).toBe(true),
            EMPTY_24_461,
            EMPTY_25_461,
            (c) => expect(c.readings).toHaveLength(2),
            ofTwo(2, 60),
            () => expect(adapter.isCompositionPending()).toBe(false),
            EMPTY_24_461,
            EMPTY_25_461,
          ]);
          expect(readings).toEqual([HELD, STORED, STORED_2, HELD]);
        });

        it('says when the scale did not answer within the hold', async () => {
          const { lines } = await run(keyed(), [...BEFORE_QUERY, 3000]);
          expect(lines).toContain(
            ends('the scale did not answer the stored-record query within 3 s'),
          );
        });

        it('says when the scale did not finish its answer within the hold', async () => {
          const { lines } = await run(keyed(), [...BEFORE_QUERY, RECORD_463, 3000]);
          expect(lines).toContain(
            ends('the scale did not finish its answer to the stored-record query within 3 s'),
          );
        });

        // The session time is chosen: 42 s after the record's stamp, so the
        // record is from the last 90 seconds. It comes twice, as a re-query
        // can bring it again, and gets one line, in the normal log.
        it('does not export a record from the last 90 seconds that comes during the hold', async () => {
          const { readings, infoLines } = await run(
            keyed(),
            [...BEFORE_QUERY, RECORD_463, RECORD_463, EMPTY_24_461, EMPTY_25_461],
            '2026-10-13T18:00:20Z',
          );
          expect(readings).toEqual([HELD, HELD]);
          const line =
            'QN: a stored weigh-in (71.55 kg at 2026-10-13T17:59:38.000Z, user slot 1) is not ' +
            'exported: it came while this connection held its own weigh-in for the stored ' +
            'ones, and one from the last 90 seconds may be that weigh-in again (#463)';
          expect(infoLines.filter((l) => l === line)).toHaveLength(1);
        });

        // The 10-13 18:10 order (final 84 + 49 ms after the profile frame)
        // with the record being that very weigh-in, as the scale may hand it
        // over (R2): the session time is chosen 42 s after the record.
        it('drops a record during the hold that is the held weigh-in itself', async () => {
          const { readings, lines } = await run(
            keyed(),
            [
              INFO_1019,
              READY_461,
              CONFIG_REQ_461,
              184,
              VISIT_OK_463,
              LIVE_463B,
              RECORD_463,
              EMPTY_24_461,
              EMPTY_25_461,
            ],
            '2026-10-13T18:00:20Z',
          );
          expect(readings).toEqual([
            { weight: 71.55, impedance: 509 },
            { weight: 71.55, impedance: 509 },
          ]);
          expect(lines.some((l) => l.includes('is the live result reported at'))).toBe(true);
          expect(lines.some((l) => l.includes('is not exported'))).toBe(false);
        });

        it('ends the session on the held weigh-in when another one comes, and does not acknowledge that one', async () => {
          const adapter = keyed();
          const { readings, writes, lines } = await run(adapter, [...BEFORE_QUERY, LIVE_463]);
          expect(readings).toEqual([HELD, HELD]);
          expect(adapter.isFinal(readings[1])).toBe(true);
          expect(count(writes, ACK)).toBe(1);
          expect(lines).toContain(ends('another weigh-in (71.6 kg) came during the wait'));
        });

        it('acknowledges the same weigh-in again without handing it over twice', async () => {
          const adapter = keyed();
          const { readings, writes } = await run(adapter, [...BEFORE_QUERY, FINAL_1019, EMPTY_461]);
          expect(readings).toHaveLength(2);
          expect(readings.map((r) => adapter.isFinal(r))).toEqual([false, true]);
          expect(count(writes, ACK)).toBe(2);
        });

        // The 10-13 18:03 order, with the 0x22 on the acceptance: the answer
        // came before the final live frame, so nothing is held.
        it('does not hold a weigh-in that comes after the answer', async () => {
          const adapter = keyed();
          const { readings, writes } = await run(
            adapter,
            [
              INFO_463,
              READY_461,
              CONFIG_REQ_461,
              175,
              VISIT_OK_463,
              (c) => expect(count(c.writes, QUERY)).toBe(1),
              MEASURING_463,
              RECORD_463,
              EMPTY_24_461,
              EMPTY_25_461,
              LIVE_463,
            ],
            STARTED_463,
          );
          expect(readings).toEqual([STORED, { weight: 71.6, impedance: 507 }]);
          expect(adapter.isFinal(readings[1])).toBe(true);
          expect(count(writes, QUERY)).toBe(1);
        });

        it('does not hold it after a "no stored weigh-ins" answer', async () => {
          const adapter = keyed();
          const { readings } = await run(adapter, [
            ...BEFORE_QUERY.slice(0, -1),
            EMPTY_461,
            EMPTY_24_461,
            EMPTY_25_461,
            FINAL_1019,
          ]);
          expect(readings).toEqual([HELD]);
          expect(adapter.isFinal(readings[0])).toBe(true);
        });

        // The 19-byte scale answers the 0x22 only once it has measured (D037),
        // and nothing says it wants the 0x22 earlier. The Arboleaf 0x12 with
        // the #461 ready and config-request frames, a pairing no log shows.
        it('leaves the 0x22 of the 19-byte dialect after the profile frame where it was', async () => {
          const { writes } = await run(keyed(), [
            INFO_ARBOLEAF_331,
            READY_461,
            CONFIG_REQ_461,
            175,
            VISIT_OK_463,
            (c) => expect(c.writes.filter((w) => w[0] === 0x22)).toEqual([]),
            100,
          ]);
          expect(writes.filter((w) => w[0] === 0x22)).toEqual([
            [0x22, 0x06, 0xff, 0x00, 0x03, 0x2a],
          ]);
        });

        it.each([
          ['without ble.qn_user_key', makeAdapter, BEFORE_QUERY],
          [
            'when the scale refused the profile',
            keyed,
            [INFO_1019, READY_461, CONFIG_REQ_461, 175, REFUSED_461, FINAL_1019],
          ],
          [
            "after openScale's profile went out (the 0x12 after the ready frame)",
            keyed,
            [READY_461, INFO_1019, CONFIG_REQ_461, 175, VISIT_OK_463, FINAL_1019],
          ],
        ] as const)('does not hold it, nor ask early, %s', async (_label, make, steps) => {
          const adapter = make();
          const { readings, writes } = await run(adapter, [...steps, 1000]);
          expect(readings).toEqual([HELD]);
          expect(adapter.isFinal(readings[0])).toBe(true);
          expect(adapter.completionHoldMs).toBeUndefined();
          expect(writes.findIndex((w) => same(w, ACK))).toBeLessThan(
            writes.findIndex((w) => same(w, QUERY)),
          );
        });
      });
    });

    describe('the weigh-in ending the session before the stored-record answer', () => {
      const RACE =
        'QN: the weigh-in ends the session before the scale answered the stored-record query; ' +
        'a stored weigh-in it sends after this is not read (#463)';

      // Real frames of the #463 session. The order of these first two cases,
      // our 0x22 written and the final live frame before any 0x23, is in no
      // log: the 18-byte scale answered 0x22 within a second in every sample
      // we have, and the two weigh-ins that beat it came before our 0x22.
      it('says so when the final live frame comes first, without ble.qn_user_key', async () => {
        const { readings, writes, lines } = await session(
          makeAdapter(),
          [INFO_463, READY_461, CONFIG_REQ_461, VISIT_OK_463, 1000, MEASURING_463, LIVE_463],
          STARTED_463,
        );
        expect(writes.some((w) => w[0] === 0x22)).toBe(true);
        expect(readings).toEqual([{ weight: 71.6, impedance: 507 }]);
        expect(lines).toContain(RACE);
      });

      // With the option the weigh-in is held for the answer instead. Here the
      // acceptance comes 250 ms after our profile frame (a slow link, the
      // logs have 75 and 84 ms), after the handshake's 0x22, so that 0x22 is
      // the only one.
      it('holds the weigh-in instead with ble.qn_user_key, also after a slow acceptance', async () => {
        const adapter = makeAdapter();
        adapter.configure({ qnUserKey: 1000 });
        const { readings, writes, lines } = await session(
          adapter,
          [
            INFO_463,
            READY_461,
            CONFIG_REQ_461,
            350,
            (c) => expect(c.writes.filter((w) => w[0] === 0x22)).toHaveLength(1),
            VISIT_OK_463,
            1000,
            MEASURING_463,
            LIVE_463,
          ],
          STARTED_463,
        );
        expect(writes.filter((w) => w[0] === 0x22)).toHaveLength(1);
        expect(adapter.isFinal(readings[0])).toBe(false);
        expect(lines).not.toContain(RACE);
        expect(lines.some((l) => l.startsWith('QN: holding the weigh-in (71.6 kg)'))).toBe(true);
        expect(lines.some((l) => l.includes('asking it for its stored weigh-ins now'))).toBe(false);
      });

      it('says nothing when the scale answered first', async () => {
        const adapter = makeAdapter();
        adapter.configure({ qnUserKey: 1000 });
        const { lines } = await session(
          adapter,
          [
            INFO_463,
            READY_461,
            CONFIG_REQ_461,
            VISIT_OK_463,
            1000,
            MEASURING_463,
            RECORD_463,
            LIVE_463,
          ],
          STARTED_463,
        );
        expect(lines).not.toContain(RACE);
      });

      it('says nothing before our 0x22 went out', async () => {
        const { lines } = await session(makeAdapter(), [INFO_463, LIVE_463], STARTED_463);
        expect(lines).not.toContain(RACE);
      });

      it('says nothing on the classic dialect', async () => {
        // The maintainer's classic weigh-in (INFO_CLASSIC, STABLE_CLASSIC) at
        // the /100 bit 0 of its [10] names (D068). That log's ready and
        // config-request frames are not in hand, so #283's classic ones drive
        // the handshake to our 0x22, which the line needs.
        const { readings, writes, lines } = await session(
          makeAdapter(),
          [INFO_CLASSIC, READY_283, CONFIG_REQ_283, 1000, STABLE_CLASSIC],
          STARTED_463,
          null,
        );
        expect(lines).toContain('QN: scale info (17B, dialect=classic), factor=100, proto=0xff');
        expect(writes.some((w) => w[0] === 0x22)).toBe(true);
        expect(readings).toEqual([{ weight: 84.15, impedance: 510 }]);
        expect(lines).not.toContain(RACE);
      });
    });
  });
});

// #501: a classic unit sends its 0x12 on the first connection after it wakes
// and only idle 0x14 frames on later ones. Such a session opens on the byte
// the same classic scale's last 0x12 gave, not on 0x00 and 0xff.
describe('QN protocol byte remembered per scale (#501)', () => {
  const A1 = FAKE_ADDRESS;
  const A2 = '02:00:00:00:00:02';
  /** Address as the transports hand it over, so the key is the same for both spellings. */
  const A1_PLAIN = '020000000001';

  /** A trace of a session that opens with this 0x12 and nothing else. */
  const infoTrace = (frame: Buffer, address: string): Trace => ({
    provenance: 'characterization',
    source: 'one 0x12 frame; pins which byte the next session of the same scale opens on',
    advert: { localName: 'QN-Scale', address, serviceUuids: ['ffe0'] },
    steps: [{ atMs: 0, dir: 'rx', uuid: 'fff1', hex: frame.toString('hex') }],
  });
  const at = (trace: Trace, address: string): Trace => ({
    ...trace,
    advert: { localName: 'QN-Scale', address, serviceUuids: ['ffe0'] },
  });

  // #336, the same ES-CS20M whose 0x12 is INFO_1239's byte [2] 0x15: the idle
  // 0x14 of a session that never got a scale-info frame.
  const silent = noInfoSession.traces['336-no-info-silent'];
  const grace = graceSession.traces['213-weight-only-after-grace'];

  /**
   * The protocol byte of the time sync, the 0x13 config of the fallback and the
   * 0x22 start, in write order. The two unlock frames at connect are left out:
   * they carry the option or 0x00 whatever was remembered.
   */
  const protos = (writes: { atMs: number; uuid: string; hex: string }[]): [string, string][] =>
    writes
      .filter(
        (w) =>
          w.uuid === 'fff2' &&
          (w.hex.startsWith('2008') ||
            w.hex.startsWith('2206') ||
            (w.hex.startsWith('1309') && w.atMs >= 2000)),
      )
      .map((w): [string, string] => [w.hex.slice(0, 4), w.hex.slice(4, 6)]);
  const all = (byte: string): [string, string][] => [
    ['2008', byte],
    ['1309', byte],
    ['2206', byte],
  ];

  async function run(adapter: ReturnType<typeof freshAdapter>, trace: Trace, o = noInfoSession) {
    const lines: string[] = [];
    const debug = vi.spyOn(bleLog, 'debug').mockImplementation((m) => void lines.push(m));
    try {
      const r = await replaySession(adapter, trace, o);
      return { protos: protos(r.writes), lines };
    } finally {
      debug.mockRestore();
    }
  }
  const FALLBACK = 'QN: fallback: no 0x12 received, running handshake with ';

  it('carries a valid sum checksum on the 0x12 frames the tests use', () => {
    expect(hasValidSumChecksum(INFO_1239)).toBe(true);
    expect(hasValidSumChecksum(INFO_1239_PROTO_30)).toBe(true);
    // The 19- and 20-byte frames of the no-memory test: a failed checksum would
    // keep them out of the memory by itself and the test would prove nothing.
    expect(hasValidSumChecksum(INFO_ARBOLEAF_331)).toBe(true);
    expect(hasValidSumChecksum(INFO_530)).toBe(true);
    const first18 = Buffer.from(grace.steps.find((st) => st.dir === 'rx')!.hex, 'hex');
    expect(first18[0]).toBe(0x12);
    expect(first18.length).toBe(18);
    expect(hasValidSumChecksum(first18)).toBe(true);
  });

  it('opens a session without a 0x12 on the byte this scale last gave', async () => {
    const a = freshAdapter(noInfoSession);
    await run(a, infoTrace(INFO_1239, A1));
    const r = await run(a, silent);
    // Unfixed: the time sync goes out on 0x00 and the fallback on 0xff.
    expect(r.protos).toEqual(all('15'));
    expect(r.lines).toContain(`${FALLBACK}proto=0x15 (from this scale's last scale-info frame)`);
  });

  it('keeps the byte per scale: another address, another byte', async () => {
    const a = freshAdapter(noInfoSession);
    // Two classic scales with different bytes, then each one without a 0x12.
    // A single last-wins byte gives both sessions 0x30.
    await run(a, infoTrace(INFO_1239, A1));
    await run(a, infoTrace(INFO_1239_PROTO_30, A2));
    expect((await run(a, at(silent, A1))).protos).toEqual(all('15'));
    expect((await run(a, at(silent, A2))).protos).toEqual(all('30'));
  });

  it('gives a scale that never sent a 0x12 the defaults, whatever another one sent', async () => {
    const a = freshAdapter(noInfoSession);
    await run(a, infoTrace(INFO_1239, A1));
    const r = await run(a, at(silent, A2));
    expect(r.protos).toEqual([
      ['2008', '00'],
      ['1309', 'ff'],
      ['2206', 'ff'],
    ]);
  });

  // Only the classic dialect has a log of the pattern; the other dialects keep
  // their own defaults, so a 0x12 of theirs must leave nothing behind.
  const FALLBACK_DEFAULTS: [string, string][] = [
    ['2008', '00'],
    ['1309', 'ff'],
    ['2206', 'ff'],
  ];
  it.each([
    ['an 18-byte', () => at(grace, A1), graceSession],
    ['a 19-byte', () => infoTrace(INFO_ARBOLEAF_331, A1), noInfoSession],
    ['a 20-byte', () => infoTrace(INFO_530, A1), noInfoSession],
  ] as const)('remembers nothing from %s 0x12', async (_name, first, o) => {
    const a = freshAdapter(noInfoSession);
    await run(a, first(), o);
    const r = await run(a, silent);
    expect(r.protos).toEqual(FALLBACK_DEFAULTS);
    expect(r.lines).toContain(`${FALLBACK}proto=0xff (no byte remembered for this scale)`);
  });

  it('does not remember a 0x12 whose checksum fails', async () => {
    const a = freshAdapter(noInfoSession);
    const bad = Buffer.from(INFO_1239);
    bad[bad.length - 1] ^= 0xff;
    await run(a, infoTrace(bad, A1));
    const r = await run(a, silent);
    expect(r.protos).toEqual([
      ['2008', '00'],
      ['1309', 'ff'],
      ['2206', 'ff'],
    ]);
  });

  it('is not moved by sessions that hear nothing', async () => {
    const a = freshAdapter(noInfoSession);
    await run(a, infoTrace(INFO_1239, A1));
    expect((await run(a, silent)).protos).toEqual(all('15'));
    expect((await run(a, silent)).protos).toEqual(all('15'));
  });

  it('replaces the byte when a later 0x12 gives another one', async () => {
    const a = freshAdapter(noInfoSession);
    await run(a, infoTrace(INFO_1239, A1));
    await run(a, infoTrace(INFO_1239_PROTO_30, A1));
    expect((await run(a, silent)).protos).toEqual(all('30'));
  });

  it('lets ble.qn_protocol_byte win, and stores what the scale gave, not the option', async () => {
    const forced = { ...noInfoSession, config: { ...noInfoSession.config, qnProtocolByte: 0xff } };
    const a = freshAdapter(forced);
    await run(a, infoTrace(INFO_1239, A1), forced);
    const r = await run(a, silent, forced);
    expect(r.protos).toEqual(all('ff'));
    expect(r.lines).toContain(`${FALLBACK}proto=0xff (ble.qn_protocol_byte)`);
    // A reload without the option: the scale's own byte comes back.
    a.configure?.(noInfoSession.config!);
    expect((await run(a, silent)).protos).toEqual(all('15'));
  });

  describe('the key', () => {
    const startByte = (adapter: QnScaleAdapter): number =>
      (adapter as unknown as { s: { seenProtocolType: number } }).s.seenProtocolType;

    it('reads colon and plain spellings of one address as the same scale', () => {
      vi.useFakeTimers();
      try {
        const adapter = new QnScaleAdapter();
        adapter.onSessionStart(A1);
        adapter.parseNotification(INFO_1239);
        adapter.onSessionEnd?.();
        adapter.onSessionStart(A1_PLAIN);
        expect(startByte(adapter)).toBe(0x15);
        adapter.onSessionStart(A1_PLAIN.toLowerCase());
        expect(startByte(adapter)).toBe(0x15);
      } finally {
        vi.useRealTimers();
      }
    });

    it('neither reads nor writes without an address', () => {
      vi.useFakeTimers();
      try {
        const adapter = new QnScaleAdapter();
        adapter.onSessionStart(A1_PLAIN);
        adapter.parseNotification(INFO_1239);
        for (const none of [undefined, '']) {
          adapter.onSessionEnd?.();
          adapter.onSessionStart(none);
          // Not the remembered 0x15.
          expect(startByte(adapter)).toBe(0x00);
          // And a 0x12 here is not remembered for anyone.
          adapter.parseNotification(INFO_1239_PROTO_30);
          adapter.onSessionEnd?.();
        }
        adapter.onSessionStart(A1_PLAIN);
        expect(startByte(adapter)).toBe(0x15);
        // One scale remembered, none under a made-up key for the missing address.
        expect((adapter as unknown as { protoByUnit: Map<string, number> }).protoByUnit.size).toBe(
          1,
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
