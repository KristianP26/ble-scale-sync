import type { SessionFixture } from '../../helpers/replay/session.js';
import { FAKE_ADDRESS } from '../../helpers/replay/session.js';
import type { TraceStep } from '../../helpers/replay/trace.js';
import {
  AURA_CURVE_MSD,
  BSS_AURA_RESENT_A3,
  BSS_AURA_UNACKED_A3,
  BSS_ROBI_BAREFOOT,
  BSS_ROBI_RESENT_A3,
  FITDAYS_HISTORY_SYNC,
  FITDAYS_LIVE_WEIGH_IN,
  type AuraLine,
} from '../../helpers/aura-curve-captures.js';

/**
 * Aura Curve (iComon FI2001B-E, FFB0 family). Frames and redactions are
 * documented in tests/helpers/aura-curve-captures.ts. The profile is Fitdays'
 * default one that the redacted B1/B2 writes carry.
 */
const ms = (t: string): number => {
  const [h, m, s] = t.split(':').map(Number);
  return Math.round(((h * 60 + m) * 60 + s) * 1000);
};

const steps = (lines: readonly AuraLine[]): TraceStep[] => {
  const t0 = ms(lines[0][0]);
  return lines.map(([t, dir, uuid, hex]) => ({
    atMs: ms(t) - t0,
    dir,
    ...(dir === 'rx' ? { uuid } : {}),
    hex,
  }));
};

const advert = {
  localName: 'Aura Curve',
  address: FAKE_ADDRESS,
  serviceUuids: ['ffb0', '1530'],
  manufacturerData: AURA_CURVE_MSD,
};

export const session: SessionFixture = {
  adapter: 'Aura Curve',
  profile: { height: 172, age: 24, gender: 'male', isAthlete: false, lastKnownWeight: 60 },
  now: 0x6b22e083 * 1000,
  traces: {
    'aura-fitdays-history-sync': {
      provenance: 'captured',
      source: 'Fitdays 2.0.5 HCI snoop 2026-12-16, connection 1 (A1 + three A4 records)',
      advert,
      steps: steps(FITDAYS_HISTORY_SYNC),
    },
    'aura-fitdays-live-weigh-in': {
      provenance: 'captured',
      source: 'Fitdays 2.0.5 HCI snoop 2026-12-16, connection 2 (A2 live, two-part A3)',
      advert,
      steps: steps(FITDAYS_LIVE_WEIGH_IN),
    },
    'aura-bss-robi-barefoot': {
      provenance: 'captured',
      source: 'ble-scale-sync 1.46.0 DEBUG log 2026-12-16 10:56, forced Robi S9',
      advert,
      steps: steps(BSS_ROBI_BAREFOOT),
    },
    'aura-bss-robi-resent-a3': {
      provenance: 'captured',
      source: 'ble-scale-sync 1.46.0 DEBUG log 2026-12-16 10:57, forced Robi S9',
      advert,
      steps: steps(BSS_ROBI_RESENT_A3),
    },
    'aura-bss-unacked-a3': {
      provenance: 'captured',
      source: 'ble-scale-sync DEBUG log 2026-12-17 09:09, this adapter with the A3 ack skipped',
      advert,
      steps: steps(BSS_AURA_UNACKED_A3),
    },
    'aura-bss-resent-a3': {
      provenance: 'captured',
      source: 'ble-scale-sync DEBUG log 2026-12-17 09:10, next connection: whole A3 resent',
      advert,
      steps: steps(BSS_AURA_RESENT_A3),
    },
  },
};
