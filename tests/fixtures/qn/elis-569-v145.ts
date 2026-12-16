import type { SessionFixture } from '../../helpers/replay/session.js';
import { fromDebugLog } from '../../helpers/replay/trace.js';
import { AR003_CHARS, ADVERT_569 } from '../../helpers/renpho-a-r003.js';

/**
 * The QN session of the Renpho scale of #569 of 2026-12-14 (ESPHome proxy,
 * add-on 1.45.0): the Notification lines of the first session of that DEBUG
 * log, verbatim, from the scale's first notification on, 83.45 kg and 508
 * Ohm. Same advertisement, characteristics and session shape as elis-569.ts;
 * the time-sync write carries the host's clock at 2026-12-14T18:30:12Z
 * (`20 08 00 34 f2 b2 32 32`, as logged). Its own module for its own clock.
 */
const LOG_2026_12_14 = `
2026-12-14 19:30:12.186+01:00 [BLE:debug] Notification 0000fff100001000800000805f9b34fb: [14 05 ff 01 19]
2026-12-14 19:30:12.853+01:00 [BLE:debug] Notification 0000fff100001000800000805f9b34fb: [21 05 ff 01 26]
2026-12-14 19:30:13.981+01:00 [BLE:debug] Notification 0000fff100001000800000805f9b34fb: [10 0b ff 20 99 01 01 fc 01 f4 c6]
`;

export const session: SessionFixture = {
  adapter: 'QN Scale',
  chars: AR003_CHARS,
  now: Date.parse('2026-12-14T18:30:12.186Z'),
  traces: {
    '569-nameless-renpho-qn-weigh-in-v145': {
      provenance: 'captured',
      source: '#569 comment 2026-12-14, DEBUG log 2026-12-14 19:30:12 +01:00 (add-on 1.45.0)',
      advert: { ...ADVERT_569, localName: 'QN-Scale' },
      steps: fromDebugLog(LOG_2026_12_14),
    },
  },
};
