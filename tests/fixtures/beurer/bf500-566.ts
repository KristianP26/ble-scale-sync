import type { SessionFixture } from '../../helpers/replay/session.js';

/**
 * Beurer BF500 with its own vendor layout (#566): service 0xFFFF with FFF1 as
 * the user list and FFF2 as the activity level, told apart by FFF7. The
 * characteristics are those the reporter's discovery log lists for the
 * declared services, User Data and 0xFFFF. Frames and timing come from the
 * same DEBUG log (#566 comment of 2026-12-13, add-on 1.44.0, node-ble). The
 * harness reads every characteristic as empty, so the write-back sends empty
 * values; what matters here is that it goes to FFF2, not FFF3, and that the
 * user-list query goes to FFF1 after its subscribe.
 *
 * `pin` 1234 is made up. Setup otherwise as in bf720.ts, including the
 * 0x2A9D Time Stamp year 2026 (ea 07) rewritten to 2000 (d0 07).
 */
const CHARS = [
  '2a9d',
  '2a9c',
  '2a9f',
  '2a99',
  '2a2b',
  '2a85',
  '2a8c',
  '2a8e',
  'fff0',
  'fff1',
  'fff2',
  'fff3',
  'fff4',
  'fff5',
  'fff7',
];

const at = (atMs: number, uuid: string, hex: string) => ({
  atMs,
  dir: 'rx' as const,
  uuid,
  hex,
});

const ISSUE_566 = '#566 DEBUG log of 2026-12-13';

export const session: SessionFixture = {
  adapter: 'Beurer BF720/BF105',
  chars: CHARS,
  now: new Date(2026, 0, 1, 12, 0, 0).getTime(),
  scaleAuth: { pin: 1234, userIndex: 3 },
  traces: {
    // Times from "consent sent" (10:07:59.587). The scale does not answer the
    // consent and sends its weigh-in at once: 101.20 kg, 44.5 % fat, 526 ohm.
    'bf500-566-weigh-in': {
      provenance: 'derived',
      source: `${ISSUE_566}, 10:07:59 session; stamp year 2026 -> 2000`,
      steps: [
        at(183, '2a9d', '0e104fd0070c0d0a0722035e01a406'),
        at(271, '2a9c', '9803bd01711c1301f028281e8c14'),
      ],
    },
    // Consent accepted, the profile goes back with the activity level on FFF2,
    // and no weigh-in follows; the session ended 20 s later.
    'bf500-566-consent-accepted-no-weigh-in': {
      provenance: 'derived',
      source: `${ISSUE_566}, 10:10:21 session; consent answer moved to 1 ms after the write`,
      steps: [at(1, '2a9f', '200201')],
      disconnectAtMs: 20000,
    },
  },
};
