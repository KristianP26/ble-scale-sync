import type { SessionFixture } from '../../helpers/replay/session.js';
import { fromDebugLog } from '../../helpers/replay/trace.js';

/**
 * Renpho ES-WBE28 session of #569 with the adapter forced: the Notification
 * lines of the masked DEBUG log attached to issue comment 2026-12-15T16:33Z
 * (add-on 1.45.0, esphome-proxy), verbatim, and the Current Time (0x2A2B) the
 * same log shows was read, `ea070c0f103a00020000` = 2026-12-15 16:58:00.
 *
 * The scale clock ran half an hour off both UTC and local time: read at
 * 17:28:13.872 in Berlin (16:28:13.872Z), it said 16:58:00. The final frame
 * that followed is stamped 16:58:02 on that clock, so it is dated two seconds
 * after the read, 16:28:15.872Z, and is live.
 *
 * The replay answers the read when the session starts, so `now` is the time
 * the log shows it was answered, not the first notification's: the date a
 * stamp gets depends only on that instant. The notifications keep their
 * spacing from the log and start at the same instant.
 */

const COMMENT_2026_12_15 = `
2026-12-15 17:28:13.055+01:00 [BLE:debug] Notification 0000ffe100001000800000805f9b34fb: [20 03 01 24]
2026-12-15 17:28:13.255+01:00 [BLE:debug] Notification 00002a9f00001000800000805f9b34fb: [20 02 01]
2026-12-15 17:28:16.840+01:00 [BLE:debug] Notification 00002a9d00001000800000805f9b34fb: [2e 7f 06 ea 07 0c 0f 10 3a 02 aa f0 00 ba 00]
2026-12-15 17:28:16.841+01:00 [BLE:debug] Notification 00002a9c00001000800000805f9b34fb: [7e 53 c6 00 ea 07 0c 0f 10 3a 02 aa 12 07 06 02 f2 04 36 05]
2026-12-15 17:28:16.888+01:00 [BLE:debug] Notification 00002a9c00001000800000805f9b34fb: [43 02 f4 01 f6 01 42 00 07 b0 00 b7 00 3a 00 75 03 04 00]
`;

export const session: SessionFixture = {
  adapter: 'Renpho ES-WBE28',
  timeZone: 'Europe/Berlin',
  now: Date.UTC(2026, 11, 15, 16, 28, 13, 872),
  chars: [
    'ffe1',
    'ffe2',
    '2a2b',
    'fff1',
    'fff2',
    '2a8c',
    '2a80',
    '2a85',
    '2a8e',
    '2a99',
    '2a9f',
    '2aff',
    '2a9d',
    '2a9c',
  ],
  traces: {
    'wbe28-569-clock-skew': {
      provenance: 'captured',
      source:
        '#569 comment 2026-12-15T16:33Z, DEBUG log 2026-12-15 17:28:13 .. 17:28:28 +01:00, ' +
        'with the Current Time read it logs',
      // 17:28:28.924, "Disconnected after cache replay".
      disconnectAtMs: 15869,
      reads: { '2a2b': 'ea070c0f103a00020000' },
      steps: fromDebugLog(COMMENT_2026_12_15),
    },
  },
};
