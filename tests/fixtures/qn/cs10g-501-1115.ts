import type { UserProfile } from '../../../src/interfaces/scale-adapter.js';
import type { SessionFixture } from '../../helpers/replay/session.js';
import type { SnoopLine } from '../../helpers/replay/trace.js';
import { AE00_CHARS, qnSteps } from './frames.js';
import { BURSTS_501, LIVE_FINAL_1115_501 } from './cs10g-501-parts.js';

/**
 * #501, an Arboleaf CS10G on the 20-byte extended dialect with the JieLi AE00
 * gate, v1.41.0 over the ESP32 proxy: the DEBUG log of comment 6901604824
 * (2026-11-15, reporter's consent of 2026-11-12), every `Notification` line of
 * the two sessions whose 0xB1 came whole in three parts, timed by the log, with
 * the full frame of the `QN RAW` line where the log cut a 45-byte one.
 * Rewritten: the MAC (frames.ts), in the 0x12. Neither session had an
 * advertisement. The 0xB1 parts are the ones of cs10g-501-parts.ts
 * (BURSTS_501), the 0x10 is LIVE_FINAL_1115_501.
 *
 * The reporter's visit went out to user slot 2 with key 1000 and no
 * `ble.qn_algorithm`; the scale accepted it (`a1 06 02 02 01 ac`). At 20:46 it
 * streamed one stable live 0x10 after that and then the three-part 0xB1 13.7 s
 * later; at 21:00 it streamed no live frame at all before the three parts.
 * Every other session of the log (reconnects 20 s after a reading, an older
 * stored-weight session without a B1) is not here.
 *
 * Not as the reporter ran it: the config sets `qnAlgorithm: 4` (the default
 * algorithm byte, which the reporter's frame carried too) so the session shows
 * what the scale's own composition is judged on, and the profile is the
 * fixture's own. Its height is whole centimetres plus 0.4, which the BMI of the
 * record fits: the vendor app sends whole centimetres, and the fraction is
 * there so a builder that sends the millimetres as configured (1774) differs
 * from one that sends whole centimetres (1770). Only the time sync of the 21:00
 * trace differs from the log's, because a fixture has one clock: both are
 * timed from their first line, and the clock starts at that of 20:46.
 */
const LIVE_1115: SnoopLine = ['20:46:28.960', 'rx', LIVE_FINAL_1115_501.frame.toString('hex')];

const hex = (b: Buffer): string => b.toString('hex');
const clock = (dateTime: string): string => dateTime.slice(11);

const [BURST_2046, BURST_2100] = BURSTS_501;

/** Parts of a burst, with the times the log gave them. */
const b1Lines = (b: (typeof BURSTS_501)[number]): SnoopLine[] => [
  [clock(b.at1), 'rx', hex(b.p1)],
  [b.at2, 'rx', hex(b.p2)],
  [b.at3, 'rx', hex(b.p3)],
];

const INFO_1115 = '12 14 ff 01 00 00 00 00 02 0e 0f 4a 00 08 05 03 e2 6f 3b 2b';
const STORED_NONE = '23 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 23';

/** 20:46: the visit is accepted, one stable live frame, the 0xB1 in three parts. */
export const SESSION_1115_2046: readonly SnoopLine[] = [
  ['20:46:27.526', 'rx', INFO_1115],
  ['20:46:27.799', 'rx', INFO_1115],
  ['20:46:28.009', 'rx', INFO_1115],
  ['20:46:28.098', 'rx', '14 0c ff 01 00 01 0a 02 35 00 fd 5f'],
  ['20:46:28.414', 'rx', '21 07 ff 01 5f 2b b2'],
  ['20:46:28.455', 'rx', '00 09 e1 f4 eb 4d 58 e0 41 06 f9 80 06 30 c8 07 34'],
  ['20:46:28.723', 'rx', '02 70 61 73 73'],
  ['20:46:28.815', 'rx', 'a1 06 02 02 01 ac'],
  LIVE_1115,
  ['20:46:29.163', 'rx', 'a3 04 01 a8'],
  ['20:46:29.232', 'rx', 'a3 04 01 a8'],
  ['20:46:42.373', 'rx', STORED_NONE],
  ...b1Lines(BURST_2046),
];

/** 21:00: the visit is accepted, no live frame, the 0xB1 in three parts. */
export const SESSION_1115_2100: readonly SnoopLine[] = [
  ['20:59:57.358', 'rx', INFO_1115],
  ['20:59:57.571', 'rx', INFO_1115],
  ['20:59:57.776', 'rx', INFO_1115],
  ['20:59:57.989', 'rx', '14 0c ff 01 00 01 0a 02 35 00 fd 5f'],
  ['20:59:58.387', 'rx', '00 40 39 6e 62 4d e2 a4 73 b1 34 64 90 54 d3 25 90'],
  ['20:59:58.389', 'rx', '21 07 ff 01 5f 2c b3'],
  ['20:59:58.594', 'rx', '02 70 61 73 73'],
  ['20:59:58.902', 'rx', 'a1 06 02 02 01 ac'],
  ['20:59:59.515', 'rx', 'a3 04 01 a8'],
  ['20:59:59.556', 'rx', 'a3 04 01 a8'],
  ['21:00:11.704', 'rx', STORED_NONE],
  ...b1Lines(BURST_2100),
];

/** The first two parts of a session's burst, cut off after the second. */
const upToPart2 = (lines: readonly SnoopLine[]): readonly SnoopLine[] => lines.slice(0, -1);

/** The fixture's own profile: 177.4 cm, whole-cm part 177, which the record's BMI fits. */
export const P177_1115: UserProfile = {
  height: 177.4,
  age: 40,
  gender: 'male',
  isAthlete: false,
  lastKnownWeight: 78,
};

const msOf = (t: string): number => {
  const [h, m, s] = t.split(':');
  return Math.round(((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 1000);
};
const sinceFirst = (lines: readonly SnoopLine[], t: string): number => msOf(t) - msOf(lines[0][0]);

export const session: SessionFixture = {
  adapter: 'QN Scale',
  config: { qnUserKey: 1000, qnUserSlot: 2, qnAlgorithm: 4 },
  profile: P177_1115,
  chars: AE00_CHARS,
  now: Date.parse('2026-11-15T20:46:27.526Z'),
  traces: {
    '501-cs10g-1115-live-then-b1': {
      provenance: 'captured',
      source: '#501 comment 6901604824, DEBUG log 2026-11-15 20:46:27',
      steps: qnSteps(SESSION_1115_2046),
    },
    '501-cs10g-1115-b1-without-live': {
      provenance: 'captured',
      source: '#501 comment 6901604824, DEBUG log 2026-11-15 20:59:57',
      steps: qnSteps(SESSION_1115_2100),
    },
    '501-cs10g-1115-parts-1-2-then-silence': {
      provenance: 'derived',
      source:
        '#501 comment 6901604824, DEBUG log 2026-11-15 20:46:27, cut after the second part of ' +
        'the 0xB1: the third never comes and the hold runs out',
      steps: qnSteps(upToPart2(SESSION_1115_2046)),
    },
    '501-cs10g-1115-parts-1-2-then-link-drop': {
      provenance: 'derived',
      source:
        '#501 comment 6901604824, DEBUG log 2026-11-15 20:46:27, cut after the second part of ' +
        'the 0xB1: the link drops 1 s later',
      steps: qnSteps(upToPart2(SESSION_1115_2046)),
      disconnectAtMs: sinceFirst(SESSION_1115_2046, BURST_2046.at2) + 1000,
    },
  },
};
