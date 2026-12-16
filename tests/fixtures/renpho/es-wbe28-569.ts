import type { SessionFixture } from '../../helpers/replay/session.js';
import { fromDebugLog } from '../../helpers/replay/trace.js';

/**
 * Renpho ES-WBE28 session of #569: the Notification lines of the masked DEBUG
 * log attached to issue comment 2026-12-13T17:59Z (add-on 1.44.0, esphome-proxy,
 * session of 2026-12-12), verbatim. The scale advertised no name and matched
 * on its A-R003 shaped advertisement. That advertisement now matches QN (the
 * scale has the QN pair), so the trace pins the adapter as a forced
 * `Renpho ES-WBE28`; qn/elis-569.ts is the same scale read over QN.
 *
 * The weigh-in finished before the connection: after the consent the scale sent
 * one final 0x2E and its two 0x2A9C packets, and no 0x4E or 0 kg frame. Its
 * stamp, 18:38:22, read as UTC is a second before the first advertisement
 * (19:38:23.664 in Berlin). No frame places the clock, so the stamp is read as
 * local time and the reading is an hour old. The log has no Current Time
 * (0x2A2B) read, so the replay answers it with nothing.
 *
 * The derived trace answers that read with the clock the stamps point to: on
 * UTC, 2026-12-12 18:38:24 (Saturday) at the connection. Made up, to pin the
 * clock placed from it, not proof of what this scale's 0x2A2B returns.
 */

const COMMENT_2026_12_13 = `
2026-12-12 19:38:24.567+01:00 [BLE:debug] Notification 0000ffe100001000800000805f9b34fb: [20 03 01 24]
2026-12-12 19:38:24.777+01:00 [BLE:debug] Notification 00002a9f00001000800000805f9b34fb: [20 02 01]
2026-12-12 19:38:30.045+01:00 [BLE:debug] Notification 00002a9d00001000800000805f9b34fb: [2e 9e 06 ea 07 0c 0c 12 26 16 aa f5 00 ba 00]
2026-12-12 19:38:30.096+01:00 [BLE:debug] Notification 00002a9c00001000800000805f9b34fb: [7e 53 cd 00 ea 07 0c 0c 12 26 16 aa 20 07 01 02 00 05 42 05]
2026-12-12 19:38:30.102+01:00 [BLE:debug] Notification 00002a9c00001000800000805f9b34fb: [3e 02 fa 01 fa 01 44 00 07 b7 00 b5 00 3b 00 60 03 04 00]
`;

export const session: SessionFixture = {
  adapter: 'Renpho ES-WBE28',
  timeZone: 'Europe/Berlin',
  now: Date.UTC(2026, 11, 12, 18, 38, 24, 567),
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
    'wbe28-569-finished-before-connect': {
      provenance: 'captured',
      source: '#569 comment 2026-12-13T17:59Z, DEBUG log 2026-12-12 19:38:24 .. 19:38:42 +01:00',
      // 19:38:42.183, "Disconnected after cache replay".
      disconnectAtMs: 17616,
      steps: fromDebugLog(COMMENT_2026_12_13),
    },
    'wbe28-569-current-time-utc': {
      provenance: 'derived',
      source: 'the captured trace above, plus a made-up 0x2A2B answer on UTC',
      disconnectAtMs: 17616,
      reads: { '2a2b': 'ea070c0c122618060000' },
      steps: fromDebugLog(COMMENT_2026_12_13),
    },
  },
};
