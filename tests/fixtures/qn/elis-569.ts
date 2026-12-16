import type { SessionFixture } from '../../helpers/replay/session.js';
import { fromDebugLog } from '../../helpers/replay/trace.js';
import { AR003_CHARS, ADVERT_569 } from '../../helpers/renpho-a-r003.js';

/**
 * The QN session of the Renpho scale of #569 (ESPHome proxy, add-on 1.44.0):
 * the Notification lines of the DEBUG log of 2026-12-13, verbatim, from the
 * scale's first notification on. The scale advertises `QN-Scale` here, 0x181D
 * and 17 bytes of manufacturer data, the same advertisement it sends without
 * the name; it has the 27 characteristics of the A-R003
 * (tests/helpers/renpho-a-r003.ts).
 *
 * A short session: the ready frame (0x14), the config request (0x21) and the
 * live frame (0x10) with the weight and the resistance, 82.85 kg and 502 Ohm.
 * No 0x12 comes, so the divisor and the protocol byte are not told and the
 * fallback runs the handshake with 0xff about a second after the config
 * request (the log's "QN: fallback: no 0x12 received"). The time-sync write (0x20) carries
 * the clock of the host at the first notification, 2026-12-13T17:44:48Z, as the
 * log wrote it (`20 08 00 10 96 b1 32 b1`). Profile and options are the
 * fixture's, not the reporter's; the log's address and advertisement echo are
 * the fake address (ADVERT_569).
 *
 * Its own module for its own clock; the 2026-12-14 session is elis-569-v145.ts.
 */
const LOG_2026_12_13 = `
2026-12-13 18:44:48.301+01:00 [BLE:debug] Notification 0000fff100001000800000805f9b34fb: [14 05 ff 01 19]
2026-12-13 18:44:49.074+01:00 [BLE:debug] Notification 0000fff100001000800000805f9b34fb: [21 05 ff 01 26]
2026-12-13 18:44:50.199+01:00 [BLE:debug] Notification 0000fff100001000800000805f9b34fb: [10 0b ff 20 5d 01 01 f6 01 fa 8a]
`;

export const session: SessionFixture = {
  adapter: 'QN Scale',
  chars: AR003_CHARS,
  now: Date.parse('2026-12-13T17:44:48.301Z'),
  traces: {
    '569-nameless-renpho-qn-weigh-in': {
      provenance: 'captured',
      source: '#569 comment 2026-12-13, DEBUG log 2026-12-13 18:44:48 +01:00 (add-on 1.44.0)',
      advert: { ...ADVERT_569, localName: 'QN-Scale' },
      steps: fromDebugLog(LOG_2026_12_13),
    },
  },
};
