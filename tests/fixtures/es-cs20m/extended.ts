import type { SessionFixture } from '../../helpers/replay/session.js';
import { FAKE_ADDRESS } from '../../helpers/replay/session.js';
import { fromSnoop, type Trace } from '../../helpers/replay/trace.js';

/**
 * ES-CS20M on an extended-flavor unit without the AE00 pair (#574): the
 * advertisement names model 0x0030, so nothing is written at connect and the
 * clock, the guest profile and the display unit go out after the power-on
 * frame, without the 0x91 the AE00 units get.
 *
 * The #574 trace is the reporter's public DEBUG log (v1.46.0, ESPHome proxy,
 * comment of 2026-12-16), with its timing. The log shortens the repeated
 * weight frames to one line ("same 0x14 frame repeated until 19:06:52"), so
 * only the logged frames are here. The address in the advertisement is the
 * fake one. No 0x18 of such a unit has been logged yet: the result trace
 * reuses the #436 frames (see ae00.ts for how they were rewritten). The
 * profile is made up.
 */

const ADVERT = {
  localName: '',
  address: FAKE_ADDRESS,
  serviceUuids: [],
  manufacturerData: {
    id: 0x1a10,
    data: Buffer.from('00040030' + FAKE_ADDRESS.replace(/:/g, '').toLowerCase() + '0109', 'hex'),
  },
};

const POWER_ON = '55aa11000a0101010000640000000081'; // kg on the display
const POWER_OFF = '55aa11000a0001010000640000000080';
const WEIGHT = '55aa14000700000024ea000028'; // 94.50 kg, settling, 0 ohm

const traces: Record<string, Trace> = {
  '574-session': {
    provenance: 'derived',
    source: '#574 log 2026-12-16 19:06, repeated weight frames left out; fake address',
    advert: ADVERT,
    steps: fromSnoop([
      ['19:06:35.023', 'rx', WEIGHT],
      ['19:06:35.025', 'rx', POWER_ON],
      ['19:06:35.197', 'rx', WEIGHT],
      ['19:06:52.194', 'rx', POWER_OFF],
    ]),
  },
  // No power-on frame at all: the sequence goes out 1.5 s after the first weight frame, in kg.
  '574-missed-power-on': {
    provenance: 'derived',
    source: '#574 frames without the power-on frame; spacing invented',
    advert: ADVERT,
    steps: [
      { atMs: 0, dir: 'rx', hex: WEIGHT },
      { atMs: 200, dir: 'rx', hex: WEIGHT },
      { atMs: 2000, dir: 'rx', hex: WEIGHT },
      { atMs: 5000, dir: 'rx', hex: POWER_OFF },
    ],
  },
  'extended-result': {
    provenance: 'derived',
    source: '#574 power-on frames around the #436 139.10 kg weight frame and 470 ohm result',
    advert: ADVERT,
    steps: [
      { atMs: 0, dir: 'rx', hex: POWER_ON },
      { atMs: 500, dir: 'rx', hex: '55aa14000700000036560000a6' },
      { atMs: 11000, dir: 'rx', hex: '55aa18000d0101090000365601d60000000092' },
      { atMs: 30000, dir: 'rx', hex: POWER_OFF },
    ],
  },
};

export const session: SessionFixture = {
  adapter: 'ES-CS20M',
  profile: {
    height: 180,
    age: 30,
    gender: 'male',
    isAthlete: false,
    birthDate: '1996-03-15',
    lastKnownWeight: 80,
  },
  // The #574 unit's characteristics, without the Device Information ones.
  chars: ['2a05', '2a19', 'fff1', 'fff2', 'fff3', '2a11', '2a10'],
  traces,
};
