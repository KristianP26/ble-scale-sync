import { describe, it, expect } from 'vitest';
import { adapters } from '../../src/scales/index.js';
import { resolveAdapter, resolveAfterDiscovery } from '../../src/scales/resolve.js';
import type { GattDiscovery } from '../../src/scales/resolve.js';
import { descriptorNameTokens, matchesDescriptor } from '../../src/scales/match-descriptor.js';
import { uuid16 } from '../../src/scales/body-comp-helpers.js';
import type { BleDeviceInfo } from '../../src/interfaces/scale-adapter.js';
import { M1690_ADVERT, M1690_FE95_PID_018E } from '../helpers/yunmai-m1690.js';
import {
  ADVERT_569,
  AR003_ADVERT,
  AR003_ADVERT_NODE_BLE,
  AR003_ADDRESS,
  AR003_CHARS,
  AR003_SERVICES,
  ar003CharsWithout,
} from '../helpers/renpho-a-r003.js';
import { CH100_PADDED_NAME } from '../helpers/huawei-ch100.js';
import { AURA_CURVE_MSD } from '../helpers/aura-curve-captures.js';
import { FAKE_ADDRESS } from '../helpers/replay/session.js';
import { ADVERT_501 } from '../fixtures/qn/cs10g-501.js';
import { selectSessionAdapter } from '../../src/ble/session/runner.js';

/**
 * Registry collision guard for #182.
 *
 * Production resolves a scale with `resolveAdapter()` (src/scales/resolve.ts),
 * which orders the registry by `match.priority`, highest first, and returns
 * the first adapter whose `matches()` accepts the device; array position only
 * breaks priority ties (#245). Precedence is what stops a broad `matches()`
 * from shadowing a more specific adapter, the root cause of #168 (BF720 vs Mi
 * Scale 2), #177 (T9146 vs Inlife) and #135 (Lefu).
 *
 * The winner is taken from `resolveAdapter()`, i.e. in priority order exactly
 * as production picks, not from the first match in registry array order.
 *
 * This test pins one representative advertisement per registered adapter and
 * asserts the FIRST matching adapter is the
 * intended one. It fails the moment a new or widened `matches()` shadows an
 * existing adapter, and names every colliding adapter so the offender is
 * obvious. Each fixture mirrors that adapter's own per-adapter test (incl.
 * post-discovery `characteristicUuids` for the 0xFFF0 / 0x181B families).
 *
 * NOTE: strict mutual exclusion is intentionally NOT asserted —
 * `StandardGattScaleAdapter` is a deliberately broad BCS/WSS fallback that
 * overlaps many specific adapters by design; precedence (priority 0, and last
 * in the array) is the mechanism. First-match correctness is the real
 * invariant.
 */

/** One representative BleDeviceInfo per registered adapter, keyed by name. */
const FIXTURES: Record<string, BleDeviceInfo> = {
  'Eufy Smart Scale P2/P2 Pro': { localName: 'eufy T9149', serviceUuids: [] },
  // Broadcast, the name only in the scan response. The real locked 100.10 kg
  // frame of a C20, BC:0F:B7:00:9C:9D, from the Home Assistant log woodsb02
  // posted in bdr99/eufylife-ble-client#5 (comment 2564606224, line 19), here
  // without its name: claimed by the address echo in the company id 0xBC64 and
  // [0..4].
  'Eufy Smart Scale C20/P3': {
    localName: '',
    address: 'BC:0F:B7:00:9C:9D',
    serviceUuids: [],
    manufacturerData: {
      id: 0xbc64,
      data: Buffer.from('0fb7009c9d00c5c9706705001a2700000000', 'hex'),
    },
  },
  'Senssun Fat Scale': { localName: 'senssun fat', serviceUuids: [] },
  // As the IF_B2 advertises (DEBUG logs, address rewritten, also in its
  // manufacturer data echo); claimed on the exact name only.
  'Senssun IF_B2': {
    localName: 'IF_B2',
    address: '02:00:00:00:00:01',
    serviceUuids: [uuid16(0xffc0)],
    manufacturerData: { id: 0x0100, data: Buffer.from('010301020000000001', 'hex') },
  },
  'QN Scale': { localName: 'QN-Scale', serviceUuids: ['fff0'] },
  // #191: a real ES-WBE28 advertises SIG WSS/BCS (0x181D/0x181B) and no QN
  // vendor service, so QN now defers and it resolves to RenphoScaleAdapter.
  'Renpho ES-WBE28': { localName: 'Renpho Body Scale', serviceUuids: ['181b', '181d'] },
  'Renpho ES-26BB': { localName: 'es-26bb-b', serviceUuids: [] },
  // #385: the advertised name is the only thing separating this from the Inlife
  // and 1byone families on the shared FFF0 service.
  'Etekcity ESF-551': {
    localName: 'Etekcity Smart Fitness Scale',
    serviceUuids: ['fff0'],
  },
  'Beurer BF720/BF105': { localName: 'BF720', serviceUuids: [] },
  'Xiaomi Mi Smart Scale 2 (XMTZC04HM)': {
    localName: '',
    serviceUuids: ['181d'],
    manufacturerData: { id: 0x0157, data: Buffer.from('70879eede5e7', 'hex') },
    serviceData: [{ uuid: '181d', data: Buffer.from('238e4eea070818103913', 'hex') }],
  },
  // Broadcast-only, non-connectable. Claims on the invented company id 0xA0AC
  // plus the exact 12-byte payload and its checksum; the name "108" is ignored.
  'Silvergear Smart Scale 108': {
    localName: '108',
    serviceUuids: ['ffb0'],
    manufacturerData: { id: 0xa0ac, data: Buffer.from('4fe9916185a0202d07600da1', 'hex') },
  },
  // Broadcast-only, non-connectable. The real #423 advertisement: company id
  // 0x0100, the 17-byte frame, and the device's own MAC echoed at [3..8].
  'Senssun IF_B7': {
    localName: 'IF_B7',
    address: '64:FB:01:2D:92:50',
    serviceUuids: [],
    manufacturerData: {
      id: 0x0100,
      data: Buffer.from('02031164fb012d925001221a00000190ce', 'hex'),
    },
  },
  // Broadcast-only, nameless. The real stable 147.00 kg advert from openScale
  // #1191 (NIX Home, btsnoop record #439): a C0 frame under the rotating
  // company id 0x10C0, with the device's own MAC echoed at [7..12].
  'OKOK (Chipsea broadcast)': {
    localName: '',
    address: '08:B8:D0:DE:B5:3A',
    serviceUuids: [],
    manufacturerData: {
      id: 0x10c0,
      data: Buffer.from('396c17700a012508b8d0deb53a', 'hex'),
    },
  },
  // Broadcast-only, nameless. The real first stable frame (72.27 kg) from
  // oliexdev/openScale#1472, scale-capture-72.25kg-filtered.pcapng #27: company
  // id 0x06D0, which other VeSync devices share, the 20-byte frame carrying the
  // device's own MAC reversed at [1..6], and service 0xFFD0.
  'Etekcity Fit 8S': {
    localName: '',
    address: 'A8:89:57:8C:A1:CE',
    serviceUuids: ['ffd0'],
    manufacturerData: {
      id: 0x06d0,
      data: Buffer.from('01cea18c5789a8c0a8014e1a010e020100020300', 'hex'),
    },
  },
  // Broadcast-only, claimed by its exact name. The real 82.00 kg advert from the
  // nRF Connect log the owner attached to oliexdev/openScale#1512 (comment
  // 5552649285, line 252, 2026-09-05 19:44:32.834): company id 0x49D0, which is
  // the first two bytes of the unit's own address, then the rest of it at [0..3].
  'PICOOC Mini Lite': {
    localName: 'PICOOC-L',
    address: 'D0:49:00:4B:4F:1E',
    serviceUuids: [],
    manufacturerData: { id: 0x49d0, data: Buffer.from('004b4f1e391f066813b08710000e', 'hex') },
  },
  // The ADV_IND and scan response of the public capture attached to
  // oliexdev/openScale#1505 (2026-08-22 06:42:34.698/.699 UTC), merged as
  // noble and the proxies deliver them: the name, the address and 0x181D.
  'A&D UC-352BLE': {
    localName: 'A&D_UC-352BLE_01166D',
    address: '5C:31:3E:01:16:6D',
    serviceUuids: ['181d'],
  },
  // #503: no CH100 advertisement is on record; its GATT (openScale#547) has
  // 0x181B, which Mi Scale 2 claims, so the fixture carries it to pin the order.
  'Huawei CH100/AH100': { localName: 'CH100', serviceUuids: ['181b'] },
  'Xiaomi Mi Scale 2': { localName: 'MIBFS', serviceUuids: [] },
  'Xiaomi Mijia Scale S800': { localName: 'Mijia Scale S800 A1AB', serviceUuids: [] },
  // Same FE95 service as the S800; the product id (0x3bd5 here) tells them apart.
  'Xiaomi Body Composition Scale S400': {
    localName: '',
    serviceUuids: [],
    serviceData: [{ uuid: 'fe95', data: Buffer.from('305ad53b00530870acea1c08', 'hex') }],
  },
  Yunmai: { localName: 'Yunmai', serviceUuids: [] },
  'Beurer / Sanitas': { localName: 'Beurer BF700', serviceUuids: [] },
  'Sanitas SBF72/73': { localName: 'SBF72', serviceUuids: [] },
  'Soehnle Shape/Style': { localName: 'Shape200', serviceUuids: [] },
  'Medisana BS44x': { localName: '013197', serviceUuids: [] },
  Trisa: { localName: '01257B1234', serviceUuids: [] },
  'ES-CS20M': { localName: 'es-cs20m', serviceUuids: [] },
  // #117/#265: routes by exact name; outranks ES-CS20M (priority 235 > 130) even
  // though a real unit also advertises service 0x1A10 (not claimed here).
  'Renpho R-MSC04': { localName: 'R-MSC04', serviceUuids: [] },
  'Exingtech Y1': { localName: 'vscale', serviceUuids: [] },
  'Excelvan CF369': { localName: 'electronic scale', serviceUuids: [] },
  Hesley: { localName: 'yunchen', serviceUuids: [] },
  // #270: a Koogeek advertises the bare 0xFFF0 service, so its name must beat
  // Inlife's pre-connect service fallback.
  'Koogeek-S1': { localName: 'Koogeek-S1', serviceUuids: [uuid16(0xfff0)] },
  // #177: real Inlife resolves by its exact known name.
  Inlife: { localName: '000fatscale01', serviceUuids: [uuid16(0xfff0)] },
  Digoo: { localName: 'mengii', serviceUuids: [] },
  // #177: a nameless/named T9146 must reach 1byone, not Inlife. Post-discovery
  // chars (0xFFF1 + 0xFFF4, no 0xFFF2) are what disambiguates the shared 0xFFF0.
  '1byone (Eufy)': {
    localName: 'eufy T9146',
    serviceUuids: [uuid16(0xfff0)],
    characteristicUuids: [uuid16(0xfff1), uuid16(0xfff4)],
  },
  '1byone Scale (new)': { localName: '1byone scale', serviceUuids: [] },
  'Active Era BS-06': { localName: 'AE BS-06', serviceUuids: [] },
  'Aura Curve': { localName: 'Aura Curve', serviceUuids: ['ffb0', '1530'] },
  'Robi S9': { localName: 'Robi S9', serviceUuids: [] },
  Speediance: { localName: 'SPEED_S_E60EJE', serviceUuids: ['ffb0'] },
  Hutbit: { localName: 'Hutbit Scale', serviceUuids: ['ffb0'] },
  'MGB (Swan/Icomon/YG)': { localName: 'icomon', serviceUuids: [] },
  'Hoffen BS-8107': { localName: 'hoffen bs-8107', serviceUuids: [] },
  // Real advertisement from a SALTER-SA00656-BK: the advertised service UUID is
  // the byte-swapped form (0xCCFF) of the 0xFFCC service the device exposes
  // over GATT.
  Salter: { localName: 'SALTER-SA00656-BK', serviceUuids: ['ccff'] },
  // Generic fallback: a non-excluded name + bare Weight Scale Service (0x181D).
  'Standard GATT (BCS/WSS)': { localName: 'GenericScale', serviceUuids: ['181d'] },
};

/**
 * Adapters that are KNOWN to be shadowed by an earlier adapter under the
 * current registry order — a pre-existing condition, not a regression this
 * test should fail on. Maps shadowed adapter -> the adapter that legitimately
 * wins. Tracked separately on GitHub. The test still pins the *observed*
 * resolution, so if the shadowing relationship itself changes, it surfaces.
 *
 * Currently empty: the Renpho ES-WBE28 ↔ QN shadow (#191) was fixed by
 * tightening QnScaleAdapter.matches(). The mechanism is kept for any future
 * shadow that cannot be fixed immediately.
 */
const KNOWN_SHADOWS: Record<string, string> = {};

describe('registry collision guard (#182)', () => {
  it.each(adapters.map((a) => ({ name: a.name })))(
    'first-match for "$name" fixture resolves to the intended adapter',
    ({ name }) => {
      const info = FIXTURES[name];
      expect(
        info,
        `No fixture for registered adapter "${name}". Every adapter in ` +
          `src/scales/index.ts must have a representative BleDeviceInfo here.`,
      ).toBeDefined();

      const expected = KNOWN_SHADOWS[name] ?? name;
      // Every collider, in priority order, so the failure message can name them.
      const matched = [...adapters]
        .sort((a, b) => (b.match?.priority ?? 0) - (a.match?.priority ?? 0))
        .filter((a) => a.matches(info));
      const first = resolveAdapter(info, adapters)?.name;

      expect(
        first,
        `Fixture for "${name}" resolved to "${first ?? '(none)'}", expected ` +
          `"${expected}". Colliding adapters (in priority order): ` +
          `[${matched.map((m) => m.name).join(', ')}]. A matches() change ` +
          `likely shadowed an adapter — fix precedence or tighten matches().`,
      ).toBe(expected);
    },
  );

  // #503: names are compared without trailing padding, lowercase, so a token
  // with an edge space or an upper-case letter could never match.
  it('every name token is lowercase, trimmed and free of NUL', () => {
    for (const a of adapters) {
      if (!a.match) continue;
      for (const t of descriptorNameTokens(a.match)) {
        expect(t === t.trim().toLowerCase() && !t.includes('\0'), `${a.name}: "${t}"`).toBe(true);
      }
    }
  });

  // #503: a name field padded to a fixed width must pick the adapter the clean
  // name picks. Leading padding and a name that is only padding are NOT
  // stripped: they resolve as the unchanged advertisement does.
  describe('padded names', () => {
    const named = Object.entries(FIXTURES).filter(([, info]) => info.localName.trim() !== '');
    const byPriority = [...adapters].sort(
      (a, b) => (b.match?.priority ?? 0) - (a.match?.priority ?? 0),
    );
    const viaMatches = (info: BleDeviceInfo): string | undefined =>
      byPriority.find((a) => a.matches(info))?.name;

    it('has named fixtures to pad', () => {
      expect(named.length).toBeGreaterThan(30);
    });

    it.each([
      ['15 spaces', (n: string) => n + ' '.repeat(15)],
      ['NUL', (n: string) => n + '\0\0\0\0'],
      ['mixed whitespace', (n: string) => n + ' \0\t\r\n'],
    ])('a name padded with %s resolves as the clean name does', (_label, pad) => {
      for (const [fixture, info] of named) {
        const padded = { ...info, localName: pad(info.localName) };
        expect(resolveAdapter(padded, adapters)?.name, `padded fixture "${fixture}"`).toBe(
          resolveAdapter(info, adapters)?.name,
        );
      }
    });

    it('the padded CH100 of #503 resolves to Huawei CH100/AH100', () => {
      const info = { localName: CH100_PADDED_NAME, serviceUuids: ['181b'] };
      expect(resolveAdapter(info, adapters)?.name).toBe('Huawei CH100/AH100');
    });

    it('the resolver gives leading-padded and padding-only names the same pick as matches() on the raw name', () => {
      for (const [fixture, info] of named) {
        for (const localName of [' ' + info.localName, ' '.repeat(20)]) {
          const raw = { ...info, localName };
          expect(resolveAdapter(raw, adapters)?.name, `raw "${fixture}"`).toBe(viaMatches(raw));
        }
      }
    });
  });

  // #408: claimed by its exact name only, so it must not reach any other
  // adapter's fixture, including those of adapters that outrank it.
  it('PICOOC Mini Lite claims no fixture but its own', () => {
    const picooc = adapters.find((a) => a.name === 'PICOOC Mini Lite');
    expect(picooc).toBeDefined();
    const claimed = Object.entries(FIXTURES)
      .filter(([, info]) => picooc!.matches(info))
      .map(([name]) => name);
    expect(claimed).toEqual(['PICOOC Mini Lite']);
  });

  // #408: claimed by its name prefix only, never by the WSS service.
  it('A&D UC-352BLE claims no fixture but its own', () => {
    const and = adapters.find((a) => a.name === 'A&D UC-352BLE');
    expect(and).toBeDefined();
    const claimed = Object.entries(FIXTURES)
      .filter(([, info]) => and!.matches(info))
      .map(([name]) => name);
    expect(claimed).toEqual(['A&D UC-352BLE']);
  });

  it('Senssun IF_B2 claims no fixture but its own', () => {
    const ifB2 = adapters.find((a) => a.name === 'Senssun IF_B2');
    expect(ifB2).toBeDefined();
    const claimed = Object.entries(FIXTURES)
      .filter(([, info]) => ifB2!.matches(info))
      .map(([name]) => name);
    expect(claimed).toEqual(['Senssun IF_B2']);
  });

  // #503: claimed by its exact name only; the FAA0 vendor service it shares
  // with other Chipsea scales (Beurer BF950) is never claimed.
  it('Huawei CH100/AH100 claims no fixture but its own', () => {
    const huawei = adapters.find((a) => a.name === 'Huawei CH100/AH100');
    expect(huawei).toBeDefined();
    const claimed = Object.entries(FIXTURES)
      .filter(([, info]) => huawei!.matches(info))
      .map(([name]) => name);
    expect(claimed).toEqual(['Huawei CH100/AH100']);
  });

  it('has no fixture for an adapter that is not registered', () => {
    const registered = new Set(adapters.map((a) => a.name));
    const stale = Object.keys(FIXTURES).filter((n) => !registered.has(n));
    expect(stale, `Stale fixtures (adapter removed/renamed): ${stale.join(', ')}`).toEqual([]);
  });

  // K-07: registry-check reasons about a non-custom adapter from its
  // descriptor alone, which holds only while matches() claims nothing the
  // descriptor does not. ES-CS20M does: it claims the anonymous ESCS20MB2 by
  // the address echoed in its payload (#376, the reporter's capture) without
  // being marked custom. Marking it changes the pinned descriptor, so it is
  // listed here until that is decided.
  it('a non-custom matches() claims no advertisement its descriptor does not', () => {
    const escs20mb2: BleDeviceInfo = {
      localName: '',
      address: 'CF:EA:02:07:2C:87',
      serviceUuids: [],
      manufacturerData: { id: 0x1a10, data: Buffer.from('00040031cfea02072c870109', 'hex') },
    };
    const corpus = [
      ...Object.values(FIXTURES),
      ...AC27_ADVERTS.map((c) => c.info),
      ...AURA_ADVERTS.map((c) => c.info),
      escs20mb2,
    ];
    const beyond = adapters
      .filter((a) => a.match && !a.match.custom)
      .flatMap((a) =>
        corpus
          .filter((info) => a.matches(info) && !matchesDescriptor(info, a.match!))
          .map((info) => `${a.name}: ${info.localName || info.address}`),
      );
    expect(beyond).toEqual(['ES-CS20M: CF:EA:02:07:2C:87']);
  });
});

/**
 * AC 27 family (#458, #462, #466): Active Era must win the FFB0 advertisement
 * when it carries the 0x27AC company id, ahead of MGB's bare FFB0 claim.
 *
 * The bytes are the ALPHA Smart Scale PRO 3 advertisement from openScale PR
 * #1534 (hci_snoop20260920232857_btsnoop.log, sha256 3e512091..., capture 1
 * 23:30:30.015): ADV_IND `0201060303b0ff10ffac273891018ed3e001010030000001`
 * from E0:D3:8E:01:91:38, scan response name `MY_SCALE`. The Runstar
 * FG2431WB (#466) reports the same company id and FFB0, but its payload is
 * not public, so no fixture pretends to know it: where a case needs a payload
 * WITHOUT the MAC echo, it is the ALPHA payload heard from another address
 * (a made-up one), and the entry says so.
 */
const ALPHA_MAC = 'E0:D3:8E:01:91:38';
const ALPHA_MSD = { id: 0x27ac, data: Buffer.from('3891018ed3e001010030000001', 'hex') };
const OTHER_MAC = '02:00:00:00:27:AC'; // made up: any address but the ALPHA's
const AE = 'Active Era BS-06';

const AC27_ADVERTS: Array<{ label: string; info: BleDeviceInfo; expected: string | undefined }> = [
  {
    label: 'ALPHA, ADV_IND + scan response (noble, proxies)',
    info: {
      localName: 'MY_SCALE',
      address: ALPHA_MAC,
      serviceUuids: ['ffb0'],
      manufacturerData: ALPHA_MSD,
    },
    expected: AE,
  },
  {
    label: 'ALPHA, ADV_IND only (ESPHome proxy, no name)',
    info: {
      localName: '',
      address: ALPHA_MAC,
      serviceUuids: ['ffb0'],
      manufacturerData: ALPHA_MSD,
    },
    expected: AE,
  },
  {
    label: 'ALPHA, node-ble before connecting (MAC echo, no services)',
    info: {
      localName: 'MY_SCALE',
      address: ALPHA_MAC,
      serviceUuids: [],
      manufacturerData: ALPHA_MSD,
    },
    expected: AE,
  },
  // T2: the "0x27AC + FFB0, no echo" branch, the shape noble on macOS hands over
  {
    label: 'ALPHA, noble on macOS (no address)',
    info: { localName: 'MY_SCALE', serviceUuids: ['ffb0'], manufacturerData: ALPHA_MSD },
    expected: AE,
  },
  {
    label: 'ALPHA, scan response only (a generic name, nothing else)',
    info: { localName: 'MY_SCALE', address: ALPHA_MAC, serviceUuids: [] },
    expected: undefined,
  },
  {
    label: 'ALPHA payload from another address, no FFB0 (no echo, nothing vouches)',
    info: { localName: '', address: OTHER_MAC, serviceUuids: [], manufacturerData: ALPHA_MSD },
    expected: undefined,
  },
  // Accepted and pinned (plan review F8): no captured Robi, Hutbit, Speediance or
  // MGB advertisement carries 0x27AC, and a 0x27AC unit speaks AC 27. If a named
  // neighbour ever shows up with it, the fix is a bow-out on its name.
  {
    label: 'named "Robi S9" with the ALPHA company id and FFB0',
    info: { localName: 'Robi S9', serviceUuids: ['ffb0'], manufacturerData: ALPHA_MSD },
    expected: AE,
  },
  {
    label: 'named "icomon" with the ALPHA company id and FFB0',
    info: { localName: 'icomon', serviceUuids: ['ffb0'], manufacturerData: ALPHA_MSD },
    expected: AE,
  },
  // The neighbours that must not move.
  {
    label: 'Lefu SWAN 0x02AC + FFB0 (#278) stays Hutbit',
    info: {
      localName: 'SWAN',
      serviceUuids: ['ffb0', 'd618'],
      manufacturerData: { id: 0x02ac, data: Buffer.from('7eb893ecb30301', 'hex') },
    },
    expected: 'Hutbit',
  },
  {
    label: 'Silvergear 108 0xA0AC + FFB0 stays Silvergear',
    info: FIXTURES['Silvergear Smart Scale 108'],
    expected: 'Silvergear Smart Scale 108',
  },
  // openScale #1341 (foryond.log record #74): a Foryond FG263LB named AAA002,
  // settled 68.75 kg. openScale loses these AAA0xx units to MGB through FFB0.
  {
    label: 'AAA002 0xA0AC + FFB0 (openScale #1341) stays Silvergear',
    info: {
      localName: 'AAA002',
      address: 'A0:91:61:03:98:31',
      serviceUuids: ['ffb0'],
      manufacturerData: { id: 0xa0ac, data: Buffer.from('3198036191a0202dac2e0db4', 'hex') },
    },
    expected: 'Silvergear Smart Scale 108',
  },
  {
    label: 'bare FFB0, no company id, stays MGB',
    info: { localName: '', serviceUuids: ['ffb0'] },
    expected: 'MGB (Swan/Icomon/YG)',
  },
];

describe('AC 27 advertisements (#458, #462, #466)', () => {
  it.each(AC27_ADVERTS)('$label', ({ info, expected }) => {
    expect(resolveAdapter(info, adapters)?.name).toBe(expected);
  });
});

/**
 * Aura Curve: its 0x28AC company id must win the FFB0 advertisement, ahead of
 * MGB's bare FFB0 claim. `AURA_CURVE_MSD` is the unit's manufacturer data with
 * its reversed MAC replaced by FAKE_ADDRESS reversed
 * (tests/helpers/aura-curve-captures.ts); the unit also advertises 0x1530.
 */
const AURA = 'Aura Curve';
const AURA_OTHER_MAC = '02:00:00:00:28:AC'; // made up: any address but FAKE_ADDRESS

const AURA_ADVERTS: Array<{ label: string; info: BleDeviceInfo; expected: string | undefined }> = [
  {
    label: 'Aura Curve, ADV_IND + scan response (noble, proxies)',
    info: {
      localName: 'Aura Curve',
      address: FAKE_ADDRESS,
      serviceUuids: ['ffb0', '1530'],
      manufacturerData: AURA_CURVE_MSD,
    },
    expected: AURA,
  },
  {
    label: 'Aura Curve, ADV_IND only (ESPHome proxy, no name)',
    info: {
      localName: '',
      address: FAKE_ADDRESS,
      serviceUuids: ['ffb0', '1530'],
      manufacturerData: AURA_CURVE_MSD,
    },
    expected: AURA,
  },
  {
    label: 'Aura Curve, node-ble before connecting (MAC echo, no services)',
    info: {
      localName: '',
      address: FAKE_ADDRESS,
      serviceUuids: [],
      manufacturerData: AURA_CURVE_MSD,
    },
    expected: AURA,
  },
  {
    label: 'Aura Curve, noble on macOS (no address)',
    info: { localName: '', serviceUuids: ['ffb0'], manufacturerData: AURA_CURVE_MSD },
    expected: AURA,
  },
  {
    label: 'Aura Curve payload from another address, no FFB0 (no echo, nothing vouches)',
    info: {
      localName: '',
      address: AURA_OTHER_MAC,
      serviceUuids: [],
      manufacturerData: AURA_CURVE_MSD,
    },
    expected: undefined,
  },
];

describe('Aura Curve advertisements', () => {
  it.each(AURA_ADVERTS)('$label', ({ info, expected }) => {
    expect(resolveAdapter(info, adapters)?.name).toBe(expected);
  });
});

// Renpho A-R003 (#507) and the scale of #569: no name, 0x181D, and 17 bytes
// under company 0xFFFF with the scale's address little-endian at [9..14]
// (tests/helpers/renpho-a-r003.ts). The paths that pick before connecting and
// never re-resolve (the ESPHome single-shot scan, noble auto-discovery) keep
// this pick, and it is QN's: the scale of #569 answers the QN handshake.
const RENPHO = 'Renpho ES-WBE28';
const QN = 'QN Scale';
const AR003_ADVERTS: Array<{ label: string; info: BleDeviceInfo; expected: string | undefined }> = [
  {
    label: 'A-R003 with its advertised 0x181D (proxies, noble on Linux and Windows)',
    info: AR003_ADVERT,
    expected: QN,
  },
  {
    label: 'A-R003 on node-ble with scale_mac (no advertised services)',
    info: AR003_ADVERT_NODE_BLE,
    expected: QN,
  },
  {
    label: 'the nameless scale of #569 with its advertised 0x181D',
    info: ADVERT_569,
    expected: QN,
  },
  {
    label: 'the scale of #569 as it advertises the name',
    info: { ...ADVERT_569, localName: 'QN-Scale' },
    expected: QN,
  },
  // CoreBluetooth hides the address, so nothing checks the echo there.
  {
    label: 'A-R003 on macOS (no address) stays Standard GATT',
    info: { ...AR003_ADVERT, address: undefined },
    expected: 'Standard GATT (BCS/WSS)',
  },
  // #501: the QN CS10G also sends 17 bytes under 0xFFFF, its address at [5..10].
  {
    label: 'nameless 17-byte CS10G (#501), no services, claims nothing',
    info: { ...ADVERT_501, localName: '', serviceUuids: [] },
    expected: undefined,
  },
  {
    label: 'nameless 17-byte CS10G (#501) with 0xFFE0 stays QN',
    info: { ...ADVERT_501, localName: '' },
    expected: 'QN Scale',
  },
  {
    label: 'nameless 17-byte CS10G (#501) with 0x181D stays Standard GATT',
    info: { ...ADVERT_501, localName: '', serviceUuids: ['181d'] },
    expected: 'Standard GATT (BCS/WSS)',
  },
  {
    label: 'named 17-byte CS10G (#501) stays QN',
    info: ADVERT_501,
    expected: 'QN Scale',
  },
];

describe('nameless Renpho A-R003 advertisements (#507)', () => {
  it.each(AR003_ADVERTS)('$label', ({ info, expected }) => {
    expect(resolveAdapter(info, adapters)?.name).toBe(expected);
  });

  it('is claimed by QN and the generic fallback only', () => {
    expect(adapters.filter((a) => a.matches(AR003_ADVERT)).map((a) => a.name)).toEqual([
      QN,
      'Standard GATT (BCS/WSS)',
    ]);
    expect(adapters.filter((a) => a.matches(ADVERT_569)).map((a) => a.name)).toEqual([
      QN,
      'Standard GATT (BCS/WSS)',
    ]);
  });
});

/**
 * Post-discovery collision guard.
 *
 * The table above is advertisements only. On the connect paths the resolver
 * runs again once GATT discovery is done, with the device's services and
 * characteristics, and that is where Digoo fell to Inlife, Hoffen to MGB and
 * the Renpho ES-WBE28 to QN Scale: none of those collisions exists in an
 * advertisement, so the table above could never see them.
 *
 * Each case is the record a transport hands `resolveAfterDiscovery()`:
 * `noble` and the proxies know the advertised service list, `node-ble` does
 * not (`advertisedServicesKnown: false`). Provenance of every GATT shape is
 * noted per entry. Where no capture exists the shape is the one the adapter
 * itself declares and drives (its `charNotifyUuid` / `charWriteUuid`, ported
 * from openScale), read from the registry rather than retyped, so a fixture
 * cannot drift from what the adapter would subscribe to.
 */
const byName = (name: string) => {
  const a = adapters.find((x) => x.name === name);
  if (!a) throw new Error(`adapter "${name}" not registered`);
  const { charNotifyUuid, charWriteUuid } = a;
  if (!charNotifyUuid || !charWriteUuid) throw new Error(`adapter "${name}" has no GATT wiring`);
  return { charNotifyUuid, charWriteUuid };
};
const digoo = byName('Digoo');
const hoffen = byName('Hoffen BS-8107');

interface PostDiscoveryCase {
  label: string;
  advertised: BleDeviceInfo;
  gatt: GattDiscovery;
  expected: string | undefined;
}

// PICOOC Mini (#408): the real ADV_IND from oliexdev/openScale#401 (artsight,
// btsnoop_hci.log, 2019-02-16 14:53:44.187): flags 0x06, service 0xFFF0, name
// PICOOC-CQ, manufacturer data 0x000A + the unit's own address, from the public
// address D0:49:00:30:0F:5D, an empty scan response. GATT in the same capture:
// 0x2A00 to 0x2A05 on 0x1800 / 0x1801, 0xFFF1 (read + indicate) and 0xFFF2
// (write with response) on 0xFFF0. No adapter reads this scale, so nothing may
// claim it.
const PICOOC_CQ: BleDeviceInfo = {
  localName: 'PICOOC-CQ',
  address: 'D0:49:00:30:0F:5D',
  serviceUuids: ['fff0'],
  manufacturerData: { id: 0x000a, data: Buffer.from('d04900300f5d', 'hex') },
};
const PICOOC_CQ_GATT = {
  serviceUuids: [0x1800, 0x1801, 0xfff0].map(uuid16),
  characteristicUuids: [0x2a00, 0x2a01, 0x2a02, 0x2a03, 0x2a04, 0x2a05, 0xfff1, 0xfff2].map(uuid16),
};

describe('PICOOC connection-based scales (#408)', () => {
  it('claims nothing from the advertisement, with or without its services', () => {
    expect(resolveAdapter(PICOOC_CQ, adapters)?.name).toBeUndefined();
    expect(resolveAdapter({ ...PICOOC_CQ, serviceUuids: [] }, adapters)?.name).toBeUndefined();
  });
});

// Yunmai Mini 2 M1690 (#474): no name, only the 0xFE95 service data with the
// MiBeacon product id 0x018D (tests/helpers/yunmai-m1690.ts).
describe('nameless Yunmai Mini 2 by its MiBeacon product id (#474)', () => {
  it('resolves to Yunmai, and only Yunmai claims it', () => {
    expect(resolveAdapter(M1690_ADVERT, adapters)?.name).toBe('Yunmai');
    expect(adapters.filter((a) => a.matches(M1690_ADVERT)).map((a) => a.name)).toEqual(['Yunmai']);
  });

  // Holds on the code before #474 too: only 0x018D is claimed.
  it('claims nothing for another product id in the same frame', () => {
    const other = { ...M1690_ADVERT, serviceData: [{ uuid: 'fe95', data: M1690_FE95_PID_018E }] };
    expect(adapters.filter((a) => a.matches(other)).map((a) => a.name)).toEqual([]);
  });
});

// Characteristics: the 16 the #474 log lists after discovery. Services: the log
// lists none; FFE0 hosting FFE4 and FFE5 hosting FFE9 is what openScale's
// YunmaiHandler and the Yunmai notes say, FE95 hosting the Mi chars is a guess
// (hypothesis). FFE0 is what QN's nameless fallback claims.
const M1690_GATT = {
  serviceUuids: [0x1800, 0x1801, 0xfe95, 0xffe0, 0xffe5].map(uuid16),
  characteristicUuids: [
    0x0001, 0x0002, 0x0004, 0x0007, 0x0010, 0x0013, 0x0014, 0x2a00, 0x2a01, 0x2a02, 0x2a03, 0x2a04,
    0x2a05, 0xffe4, 0xffe9, 0xffea,
  ].map(uuid16),
};

// Renpho ES-WBE28 (#267): the advertisement is the one renpho.test.ts matches
// on; the characteristics are that test's ALL_CHARS from the btsnoop capture.
// 0xFFE0 is the GATT service hosting the vendor 0xFFE1/0xFFE2 pair and 0x181C
// hosts the User Data chars (0x2A8C, 0x2A8E, 0x2A85, 0x2A80).
const WBE28_ADVERT: BleDeviceInfo = { localName: 'Renpho-Scale', serviceUuids: ['181b', '181d'] };
const WBE28_GATT_SERVICES = [0x181b, 0x181d, 0x181c, 0xffe0].map(uuid16);
const WBE28_CHARS = [
  0x2a9d, 0x2a9c, 0x2a9f, 0xffe1, 0xffe2, 0x2a8c, 0x2a8e, 0x2a85, 0x2a80, 0x2aff,
].map(uuid16);

// The A-R003 characteristics without the 0x181C User Data service's (the
// service split is the helper's hypothesis).
const AR003_CHARS_WITHOUT_USER_DATA = ar003CharsWithout(
  0x2a8c,
  0x2a80,
  0x2a85,
  0x2a8e,
  0x2a99,
  0x2a9f,
  0x2aff,
);

// A&D UC-352BLE (#408): the GATT discovery dump in HEADS-project/ThingML-BLE,
// another unit; every handle the capture in oliexdev/openScale#1505 touches
// matches it.
const AND_GATT = {
  serviceUuids: [
    ...[0x1800, 0x1801, 0x181d, 0x180a, 0x180f].map(uuid16),
    '233bf0005a341b6d975c000d5690abe4',
  ],
  characteristicUuids: [
    ...[
      0x2a00, 0x2a01, 0x2a02, 0x2a03, 0x2a04, 0x2a05, 0x2a9d, 0x2a9e, 0x2a08, 0x2a29, 0x2a24,
      0x2a25, 0x2a27, 0x2a26, 0x2a28, 0x2a23, 0x2a2a, 0x2a19,
    ].map(uuid16),
    '233bf0015a341b6d975c000d5690abe4',
  ],
};

// Senssun IF_B2: the GATT tree of the DEBUG logs.
const IF_B2_GATT = {
  serviceUuids: [
    uuid16(0x1800),
    uuid16(0xfff0),
    '000102030405060708090a0b0c0d1912',
    uuid16(0x180a),
  ],
  characteristicUuids: [
    ...[0x2a00, 0x2a01, 0x2a04, 0xfff1, 0xfff2].map(uuid16),
    '000102030405060708090a0b0c0d2b12',
    ...[0x2a29, 0x2a27, 0x2a26, 0x2a28].map(uuid16),
  ],
};

const POST_DISCOVERY: PostDiscoveryCase[] = [
  {
    label: 'Senssun IF_B2 on node-ble (services unknown)',
    advertised: { localName: 'IF_B2', serviceUuids: [] },
    gatt: { ...IF_B2_GATT, advertisedServicesKnown: false },
    expected: 'Senssun IF_B2',
  },
  {
    label: 'Senssun IF_B2 on noble / proxy (advertised services known)',
    advertised: { localName: 'IF_B2', serviceUuids: [uuid16(0xffc0)] },
    gatt: IF_B2_GATT,
    expected: 'Senssun IF_B2',
  },
  // Without its name the IF_B2 has nothing of its own; QN or Inlife take it
  // after discovery whatever its priority. Pinned, not endorsed.
  {
    label: 'nameless IF_B2 GATT with its services',
    advertised: { localName: '', serviceUuids: [uuid16(0xffc0)] },
    gatt: IF_B2_GATT,
    expected: 'QN Scale',
  },
  {
    label: 'nameless IF_B2 GATT with no services discovered',
    advertised: { localName: '', serviceUuids: [uuid16(0xffc0)] },
    gatt: { characteristicUuids: IF_B2_GATT.characteristicUuids },
    expected: 'Inlife',
  },
  {
    label: 'A&D UC-352BLE on node-ble with scale_mac (services unknown)',
    advertised: {
      localName: 'A&D_UC-352BLE_01166D',
      address: '5C:31:3E:01:16:6D',
      serviceUuids: [],
    },
    gatt: { ...AND_GATT, advertisedServicesKnown: false },
    expected: 'A&D UC-352BLE',
  },
  {
    label: 'A&D UC-352BLE on noble / proxy (advertised services known)',
    advertised: {
      localName: 'A&D_UC-352BLE_01166D',
      address: '5C:31:3E:01:16:6D',
      serviceUuids: ['181d'],
    },
    gatt: AND_GATT,
    expected: 'A&D UC-352BLE',
  },
  // The ADV_IND alone carries no name; the generic adapter keeps such a scale.
  {
    label: 'nameless 0x181D scale with the A&D GATT layout',
    advertised: { localName: '', serviceUuids: ['181d'] },
    gatt: AND_GATT,
    expected: 'Standard GATT (BCS/WSS)',
  },
  // Service 0xFFF0 with notify 0xFFF1 / write 0xFFF2 (adapter declaration).
  ...[true, false].map((known) => ({
    label: `Digoo "Mengii" (advertised services ${known ? 'known' : 'unknown'})`,
    advertised: { localName: 'Mengii', serviceUuids: [] },
    gatt: {
      serviceUuids: [uuid16(0xfff0)],
      characteristicUuids: [digoo.charNotifyUuid, digoo.charWriteUuid],
      advertisedServicesKnown: known,
    },
    expected: 'Digoo',
  })),
  // Service 0xFFB0 with the single notify+write char 0xFFB2 (adapter declaration).
  ...['Hoffen BS-8107', 'PC-PW 3008 BT'].flatMap((name) =>
    [true, false].map((known) => ({
      label: `${name} (advertised services ${known ? 'known' : 'unknown'})`,
      advertised: { localName: name, serviceUuids: [] },
      gatt: {
        serviceUuids: [uuid16(0xffb0)],
        characteristicUuids: [hoffen.charNotifyUuid],
        advertisedServicesKnown: known,
      },
      expected: 'Hoffen BS-8107',
    })),
  ),
  {
    label: 'Renpho ES-WBE28 on noble / proxy (advertised services known)',
    advertised: WBE28_ADVERT,
    gatt: { serviceUuids: WBE28_GATT_SERVICES, characteristicUuids: WBE28_CHARS },
    expected: 'Renpho ES-WBE28',
  },
  // node-ble cannot see advertised service UUIDs, so the pre-connect record
  // carries only the "renpho" name, which QN Scale (250) claims ahead of the
  // ES-WBE28 (240). It used to stay there after discovery too (review D-04);
  // both matchers now split on the characteristics: QN needs fff1/ffe1 plus
  // fff2/ffe3, and the ES-WBE28 has the SIG consent pair and neither write.
  {
    label: 'Renpho ES-WBE28 on node-ble (advertised services unknown)',
    advertised: { localName: 'Renpho-Scale', serviceUuids: [] },
    gatt: {
      serviceUuids: WBE28_GATT_SERVICES,
      characteristicUuids: WBE28_CHARS,
      advertisedServicesKnown: false,
    },
    expected: 'Renpho ES-WBE28',
  },
  // Already pinned elsewhere, kept here so the rule cannot regress them:
  // #177 / #251 the char-aware demotion of Inlife, #278 the SWAN-branded Hutbit
  // on node-ble, and a nameless Robi S9 refined from MGB by its FFB3 char.
  {
    label: '#177 eufy T9146 (fff1 + fff4 on fff0)',
    advertised: { localName: 'eufy T9146', serviceUuids: [uuid16(0xfff0)] },
    gatt: { serviceUuids: [uuid16(0xfff0)], characteristicUuids: [0xfff1, 0xfff4].map(uuid16) },
    expected: '1byone (Eufy)',
  },
  {
    label: '#278 SWAN-branded Hutbit on node-ble',
    advertised: {
      localName: 'SWAN',
      serviceUuids: [],
      manufacturerData: { id: 0x02ac, data: Buffer.from('7eb893ecb30301', 'hex') },
    },
    gatt: {
      serviceUuids: [0xffb0, 0x1800, 0x180a].map(uuid16),
      characteristicUuids: [0xffb1, 0xffb2, 0xffb3].map(uuid16),
      advertisedServicesKnown: false,
    },
    expected: 'Hutbit',
  },
  // AC 27 family (#458, #462, #466), ALPHA bytes from openScale PR #1534 (see
  // AC27_ADVERTS above). GATT: FFB0 hosting FFB2 notify and FFB1 write, the
  // handles 0x0e/0x11 of the ALPHA capture and of the #466 log.
  {
    label: 'ALPHA on node-ble with scale_mac (target MAC, services unknown)',
    advertised: {
      localName: 'MY_SCALE',
      address: ALPHA_MAC,
      serviceUuids: [],
      manufacturerData: ALPHA_MSD,
    },
    gatt: {
      serviceUuids: [0xffb0, 0x1800, 0x1801].map(uuid16),
      characteristicUuids: [0xffb1, 0xffb2].map(uuid16),
      advertisedServicesKnown: false,
    },
    expected: AE,
  },
  {
    label: 'AC 27 over the ESPHome proxy, payload without the echo (#466 shape)',
    advertised: {
      localName: '',
      address: OTHER_MAC,
      serviceUuids: ['ffb0'],
      manufacturerData: ALPHA_MSD,
    },
    gatt: { serviceUuids: [uuid16(0xffb0)], characteristicUuids: [0xffb1, 0xffb2].map(uuid16) },
    expected: AE,
  },
  {
    label: 'AC 27 named "icomon" on node-ble (MGB name, 0x27AC company id)',
    advertised: { localName: 'icomon', serviceUuids: [], manufacturerData: ALPHA_MSD },
    gatt: {
      serviceUuids: [uuid16(0xffb0)],
      characteristicUuids: [0xffb1, 0xffb2].map(uuid16),
      advertisedServicesKnown: false,
    },
    expected: AE,
  },
  // Aura Curve (see AURA_ADVERTS above): FFB0 hosts FFB3, which Robi S9 claims
  // a nameless FFB0 device by.
  {
    label: 'Aura Curve on node-ble with scale_mac (target MAC, services unknown)',
    advertised: {
      localName: '',
      address: FAKE_ADDRESS,
      serviceUuids: [],
      manufacturerData: AURA_CURVE_MSD,
    },
    gatt: {
      serviceUuids: [0xffb0, 0x1800, 0x1801, 0x180a].map(uuid16),
      characteristicUuids: [0xffb1, 0xffb2, 0xffb3].map(uuid16),
      advertisedServicesKnown: false,
    },
    expected: AURA,
  },
  {
    label: 'Aura Curve over the ESPHome proxy, payload without the echo',
    advertised: {
      localName: '',
      address: AURA_OTHER_MAC,
      serviceUuids: ['ffb0'],
      manufacturerData: AURA_CURVE_MSD,
    },
    gatt: {
      serviceUuids: [uuid16(0xffb0)],
      characteristicUuids: [0xffb1, 0xffb2, 0xffb3].map(uuid16),
    },
    expected: AURA,
  },
  {
    label: 'nameless Robi S9 (ffb0 advertised, ffb3 discovered)',
    advertised: { localName: '', serviceUuids: [uuid16(0xffb0)] },
    gatt: {
      serviceUuids: [uuid16(0xffb0)],
      characteristicUuids: [0xffb1, 0xffb2, 0xffb3].map(uuid16),
    },
    expected: 'Robi S9',
  },
  // #540: pins the existing matching (passes without the decoder fix). The JEETIF2421 is
  // found by its FFB0 service and resolves to Robi S9 once FFB3 is discovered; there is no
  // name claim on purpose.
  {
    label: 'named JEETIF2421 (ffb0 advertised, ffb3 discovered, #540)',
    advertised: { localName: 'JEETIF2421', serviceUuids: [uuid16(0xffb0)] },
    gatt: {
      serviceUuids: [uuid16(0xffb0)],
      characteristicUuids: [0xffb1, 0xffb2, 0xffb3].map(uuid16),
    },
    expected: 'Robi S9',
  },
  // #474: the Yunmai Mini 2 without a name. Before the product id claim the
  // proxies (characteristics only) found nothing, and noble and node-ble with
  // scale_mac, which pass the discovered services, gave it to QN's nameless
  // 0xFFE0 fallback.
  {
    label: 'nameless Yunmai Mini 2 over a proxy (characteristics only)',
    advertised: M1690_ADVERT,
    gatt: { characteristicUuids: M1690_GATT.characteristicUuids },
    expected: 'Yunmai',
  },
  {
    label: 'nameless Yunmai Mini 2 on noble with scale_mac (services known)',
    advertised: M1690_ADVERT,
    gatt: M1690_GATT,
    expected: 'Yunmai',
  },
  {
    label: 'nameless Yunmai Mini 2 on node-ble with scale_mac (services unknown)',
    advertised: M1690_ADVERT,
    gatt: { ...M1690_GATT, advertisedServicesKnown: false },
    expected: 'Yunmai',
  },
  // Renpho A-R003 (#507), characteristics from the log, services a hypothesis
  // (tests/helpers/renpho-a-r003.ts). The scale of #569 has the same 27
  // characteristics. Inlife claims its 0xFFF2 without 0xFFF4, and QN's nameless
  // fallback its discovered 0xFFE0 / 0xFFF0; with all six of the family's
  // characteristics and the QN pair QN claims it, on every transport.
  {
    label: 'A-R003 over the ESPHome proxy or mqtt-proxy host-initiated (characteristics only)',
    advertised: AR003_ADVERT,
    gatt: { characteristicUuids: AR003_CHARS },
    expected: QN,
  },
  {
    label: 'the scale of #569 over the ESPHome proxy, nameless (characteristics only)',
    advertised: ADVERT_569,
    gatt: { characteristicUuids: AR003_CHARS },
    expected: QN,
  },
  {
    label: 'A-R003 mqtt-proxy autonomous connect, no cached advertisement',
    advertised: { localName: '', address: AR003_ADDRESS, serviceUuids: [] },
    gatt: { characteristicUuids: AR003_CHARS },
    expected: QN,
  },
  {
    label: 'A-R003 on noble with scale_mac (services known)',
    advertised: AR003_ADVERT,
    gatt: { serviceUuids: AR003_SERVICES, characteristicUuids: AR003_CHARS },
    expected: QN,
  },
  {
    label: 'A-R003 on noble with scale_mac on macOS (no address)',
    advertised: { ...AR003_ADVERT, address: undefined },
    gatt: { serviceUuids: AR003_SERVICES, characteristicUuids: AR003_CHARS },
    expected: QN,
  },
  {
    label: 'A-R003 on node-ble with scale_mac (services unknown)',
    advertised: AR003_ADVERT_NODE_BLE,
    gatt: {
      serviceUuids: AR003_SERVICES,
      characteristicUuids: AR003_CHARS,
      advertisedServicesKnown: false,
    },
    expected: QN,
  },
  // The scale of #569 as it advertises the name: QN before and after discovery.
  {
    label: 'the scale of #569 with the name QN-Scale over the ESPHome proxy',
    advertised: { ...ADVERT_569, localName: 'QN-Scale' },
    gatt: { characteristicUuids: AR003_CHARS },
    expected: QN,
  },
  // The nameless ES-WBE28 of #267 has the six characteristics without the QN
  // pair, so it stays with Renpho, on a proxy and on noble.
  {
    label: 'nameless ES-WBE28 (#267 characteristics) over a proxy stays Renpho',
    advertised: { localName: '', serviceUuids: ['181b', '181d'] },
    gatt: { characteristicUuids: WBE28_CHARS },
    expected: RENPHO,
  },
  {
    label: 'nameless ES-WBE28 (#267 characteristics) on noble stays Renpho',
    advertised: { localName: '', serviceUuids: ['181b', '181d'] },
    gatt: { serviceUuids: WBE28_GATT_SERVICES, characteristicUuids: WBE28_CHARS },
    expected: RENPHO,
  },
  // A partial discovery misses the set, and the scale falls to the adapter
  // that claims what is left: QN where the transport passes the discovered
  // services (no consent pair to stop its fallback), Inlife otherwise. On
  // node-ble the 0x181C User Data service can be exported late (bluez#1489).
  {
    label: 'A-R003 on node-ble before 0x181C is exported goes to QN',
    advertised: AR003_ADVERT_NODE_BLE,
    gatt: {
      serviceUuids: AR003_SERVICES.filter((u) => u !== uuid16(0x181c)),
      characteristicUuids: AR003_CHARS_WITHOUT_USER_DATA,
      advertisedServicesKnown: false,
    },
    expected: 'QN Scale',
  },
  {
    label: 'A-R003 on node-ble without 0x2AFF goes to Inlife',
    advertised: AR003_ADVERT_NODE_BLE,
    gatt: {
      serviceUuids: AR003_SERVICES,
      characteristicUuids: ar003CharsWithout(0x2aff),
      advertisedServicesKnown: false,
    },
    expected: 'Inlife',
  },
  {
    label: 'A-R003 on noble before 0x181C is discovered goes to QN',
    advertised: AR003_ADVERT,
    gatt: {
      serviceUuids: AR003_SERVICES.filter((u) => u !== uuid16(0x181c)),
      characteristicUuids: AR003_CHARS_WITHOUT_USER_DATA,
    },
    expected: 'QN Scale',
  },
  {
    label: 'A-R003 over a proxy without 0x2A9F goes to Inlife',
    advertised: AR003_ADVERT,
    gatt: { characteristicUuids: ar003CharsWithout(0x2a9f) },
    expected: 'Inlife',
  },
  {
    label: 'A-R003 over a proxy without 0x2AFF goes to Inlife',
    advertised: AR003_ADVERT,
    gatt: { characteristicUuids: ar003CharsWithout(0x2aff) },
    expected: 'Inlife',
  },
  // A "renpho" name with these characteristics keeps the name rule, which
  // declines the QN pair 0xFFF1 / 0xFFF2: QN takes it where the name reaches
  // it with QN's services, Inlife over a proxy where the advertised 0x181D
  // makes QN defer.
  {
    label: '"Renpho-Scale" with the A-R003 characteristics over a proxy goes to Inlife',
    advertised: { ...AR003_ADVERT, localName: 'Renpho-Scale' },
    gatt: { characteristicUuids: AR003_CHARS },
    expected: 'Inlife',
  },
  {
    label: '"Renpho-Scale" with the A-R003 characteristics on noble goes to QN',
    advertised: { ...AR003_ADVERT, localName: 'Renpho-Scale' },
    gatt: { serviceUuids: AR003_SERVICES, characteristicUuids: AR003_CHARS },
    expected: 'QN Scale',
  },
  {
    label: '"Renpho-Scale" with the A-R003 characteristics on node-ble goes to QN',
    advertised: { ...AR003_ADVERT_NODE_BLE, localName: 'Renpho-Scale' },
    gatt: {
      serviceUuids: AR003_SERVICES,
      characteristicUuids: AR003_CHARS,
      advertisedServicesKnown: false,
    },
    expected: 'QN Scale',
  },
  // #408: Inlife used to claim it on the bare 0xFFF0 and then on 0xFFF2 without
  // 0xFFF4, and hold the connection while the scale kept asking for the time.
  ...[true, false].map((known) => ({
    label: `PICOOC-CQ (advertised services ${known ? 'known' : 'unknown'})`,
    advertised: known ? PICOOC_CQ : { ...PICOOC_CQ, serviceUuids: [] },
    gatt: { ...PICOOC_CQ_GATT, advertisedServicesKnown: known },
    expected: undefined,
  })),
];

// The mqtt-proxy autonomous connect, with no advert to resolve, takes the
// highest-priority adapter whose notify characteristic the device has; the
// ESP32 sends UUIDs without dashes (_norm_uuid). The IF_B2 must not become
// that fallback for unclassified FFF1 devices.
describe('notify-char fallback with Senssun IF_B2 registered', () => {
  const nameless = { localName: '', serviceUuids: [] };
  it.each([
    [['fff1'], 'Senssun Fat Scale'],
    [['fff1', 'fff2', 'fff4'], 'Eufy Smart Scale P2/P2 Pro'],
  ])('%j resolves to %s', (chars, expected) => {
    const picked = selectSessionAdapter(nameless, { characteristicUuids: chars }, adapters, {
      byNotifyChar: true,
    });
    expect(picked?.name).toBe(expected);
  });
});

describe('post-discovery collision guard', () => {
  it.each(POST_DISCOVERY)('$label resolves to $expected', ({ advertised, gatt, expected }) => {
    expect(resolveAfterDiscovery(advertised, gatt, adapters)?.name).toBe(expected);
  });
});

// Senssun IF_B7, frame variant 01 03 28 (second Grifema GA2001 unit): the
// registry fixture above is the 02 03 11 frame, so pin this one separately.
describe('Senssun IF_B7 frame variant 01 03 28', () => {
  const ADVERT: BleDeviceInfo = {
    localName: 'IF_B7',
    address: '64:FB:01:45:98:B6',
    serviceUuids: [],
    manufacturerData: {
      id: 0x0100,
      data: Buffer.from('01032864fb014598b621043b043b810545', 'hex'),
    },
  };

  it('resolves to Senssun IF_B7, and only Senssun IF_B7 claims it', () => {
    expect(resolveAdapter(ADVERT, adapters)?.name).toBe('Senssun IF_B7');
    expect(adapters.filter((a) => a.matches(ADVERT)).map((a) => a.name)).toEqual(['Senssun IF_B7']);
  });
});
