import type {
  AckProtocol,
  BleDeviceInfo,
  BodyComposition,
  CharacteristicBinding,
  ConnectionContext,
  GattWiring,
  HoldForComposition,
  ScaleAdapterCore,
  ScaleReading,
  UserProfile,
} from '../interfaces/scale-adapter.js';
import {
  uuid16,
  buildPayload,
  WEIGHT_ONLY_HOLD_MS,
  type SegmentImpedance,
} from './body-comp-helpers.js';
import {
  nameClaimHits,
  ownAddressBytes,
  uuidClaimHits,
  type MatchDescriptor,
} from './match-descriptor.js';
import { bleLog } from '../ble/types.js';

/**
 * Company id the Aura Curve advertises. Not assigned by the Bluetooth SIG: it
 * is `AC 28` read as a little-endian u16, the pattern of the Lefu `0x02AC` and
 * the AC 27 `0x27AC`.
 */
const AURA_COMPANY_ID = 0x28ac;

const PACKET_LEN = 20;
/** Payload bytes per packet, `[3..18]`. */
const PART_BYTES = 16;

const TYPE_ACK = 0xa0;
const TYPE_INFO = 0xa1;
const TYPE_LIVE = 0xa2;
const TYPE_RESULT = 0xa3;
const TYPE_STORED = 0xa4;
/** What Fitdays acknowledges. The scale resends an unacknowledged A3 or A4 on the next connection. */
const ACKED_TYPES = new Set([TYPE_INFO, TYPE_RESULT, TYPE_STORED]);

const LIVE_SETTLED = 0x03;
const RESULT_LEN = 26;
const STORED_LEN = 30;

/**
 * Trailer bit 5. Both sides set it on every frame from the first B1 on, and
 * the checksum leaves it out, as the AC 27 family does with its upper bits.
 */
const FLAG_SYNCED = 0x20;

/**
 * An impedance this low means an electrode without contact. Fitdays keeps a
 * set only when every value is above 10 ohm; a foot in a sock reads 0.5, one
 * foot off the scale 1.5.
 */
const MIN_SEGMENT_OHM = 10;
/** A stored weigh-in stamped earlier than this has an unset clock, so its stamp is dropped. */
const MIN_TRUSTED_EPOCH_S = Date.UTC(2020, 0, 1) / 1000;

/** The B1 bytes around the profile, as Fitdays writes them; what they mean is not known. */
const B1_PREFIX = Buffer.from('81e001', 'hex');
const B1_SUFFIX = Buffer.from('138800', 'hex');
const B1_FLAGS_FIRST = 0x3f;
const B1_FLAGS = 0x2f;

/** `sum([3..18]) & 0x1F`, compared with the low five bits of `[19]`. */
export function auraChecksum(packet: Buffer): number {
  let sum = 0;
  for (let i = 3; i < 3 + PART_BYTES; i++) sum += packet[i];
  return sum & 0x1f;
}

/** Whether `d` is a whole packet: 20 bytes, a length, and the checksum. */
export function isAuraPacket(d: Buffer): boolean {
  return d.length === PACKET_LEN && d[1] > 0 && (d[19] & 0x1f) === auraChecksum(d);
}

/** A single-part packet of ours, `[seq][len][00][payload][00..][trailer]`. */
export function buildAuraPacket(seq: number, payload: Buffer, synced: boolean): Buffer {
  const f = Buffer.alloc(PACKET_LEN);
  f[0] = seq & 0xff;
  f[1] = payload.length;
  payload.copy(f, 3, 0, PART_BYTES);
  f[19] = auraChecksum(f) | (synced ? FLAG_SYNCED : 0);
  return f;
}

/**
 * The profile in B1 and B2: `[height cm][weight u16 BE, 0.01 kg][sex << 7 | age]`.
 * Fitdays' default profile reads `ac 17 70 98`: 172 cm, 60.00 kg, male, 24.
 */
export function auraProfileBytes(p: UserProfile): Buffer {
  const clamp = (v: number, max: number) => Math.min(max, Math.max(0, Math.round(v)));
  const b = Buffer.alloc(4);
  b[0] = clamp(p.height, 0xff);
  b.writeUInt16BE(clamp((p.lastKnownWeight ?? 0) * 100, 0xffff), 1);
  b[3] = (p.gender === 'male' ? 0x80 : 0) | clamp(p.age, 0x7f);
  return b;
}

/**
 * The ten segment impedances (#497) at `[off..off+19]`, u16 BE in 0.1 ohm, or
 * nothing when an electrode had no contact (`MIN_SEGMENT_OHM`).
 *
 * Five at 20 kHz, then five at 100 kHz: the second set is lower in every
 * capture, as tissue impedance falls with frequency. Each set is trunk, left
 * arm, right arm, right leg, left leg. The left arm is the one Fitdays gives the
 * tester less muscle, and it reads higher in every record. The legs come from
 * Fitdays' own segment figures for 18 records of the unit: its left-minus-right
 * muscle is linear in these slot differences, and only this order gives the
 * legs a negative 100 kHz term, as the arms have.
 */
export function auraSegments(p: Buffer, off: number): SegmentImpedance | undefined {
  const ohm: number[] = [];
  for (let i = 0; i < 10; i++) ohm.push(p.readUInt16BE(off + 2 * i) / 10);
  if (ohm.some((v) => v <= MIN_SEGMENT_OHM)) return undefined;
  const pair = (i: number) => ({ at20kHz: ohm[i], at100kHz: ohm[i + 5] });
  return {
    trunk: pair(0),
    leftArm: pair(1),
    rightArm: pair(2),
    leftLeg: pair(4),
    rightLeg: pair(3),
  };
}

/** One weigh-in's state, replaced whole in onSessionStart (#394, SCALES.md). */
class AuraSession {
  txSeq = 0;
  synced = false;
  /** A payload longer than one packet, until its last part arrives. */
  rx: { seq: number; len: number; parts: Buffer[] } | null = null;
  /** `liveSeen` when the last part 0 arrived: an A2 between parts must not revive a resent A3. */
  liveBeforeRx = false;
  /** The multi-part frame buildAck acknowledges once its last part arrives. */
  ackFor: { seq: number; type: number } | null = null;
  liveSeen = false;
  settled = false;
  resultSeen = false;
}

/**
 * Adapter for the Aura Curve (iComon FI2001B-E, Fitdays app), an eight-electrode
 * scale.
 *
 * Service 0xFFB0: write 0xFFB1, notify 0xFFB2 (live weight), indicate 0xFFB3
 * (the rest). Every packet is 20 bytes, `[seq][len][part][payload][trailer]`
 * (see `isAuraPacket`). A payload longer than 16 bytes continues in parts 01,
 * 02 under the same `seq`, and starts with its type:
 *
 *   A0  acknowledgement of one of our writes
 *   A1  device info, repeated until acknowledged
 *   A2  live weight: `[state][19][weight u24 BE g]`, state 03 once settled
 *   A3  result: `[19][weight u24 BE g][00][impedances]` (`auraSegments`)
 *   A4  stored weigh-in: `[unix time u32 BE][19][weight u24 BE g][00][impedances]`
 *
 * Evidence: a Fitdays HCI snoop and DEBUG logs of this adapter against one unit;
 * the A4 weights, stamps and impedances match what Fitdays decoded from them.
 *
 * Handshake (the Fitdays capture): B1 with the time and the profile, B2 for
 * user slot 1, B1 again. Every A1, A3 and A4 is acknowledged with `B0 <seq>`, as
 * Fitdays does; the scale then sends its next stored weigh-in, one per
 * acknowledgement.
 */
export class AuraCurveAdapter
  implements ScaleAdapterCore, GattWiring, HoldForComposition, AckProtocol
{
  readonly name = 'Aura Curve';
  /**
   * `custom` because `matches()` needs the company id AND (an echo of the
   * device's own MAC or the advertised FFB0 service), which a descriptor cannot
   * say. Priority 55 puts it above every other FFB0 claimant (Active Era 50,
   * Speediance 45, Robi S9 40, Hutbit 35, MGB 30), which `registry-check.ts`
   * pins; Robi S9 would otherwise claim it by FFB0 and FFB3.
   */
  readonly match: MatchDescriptor = {
    priority: 55,
    custom: true,
    names: { includes: ['aura curve'] },
    serviceUuids: ['ffb0'],
    manufacturerId: AURA_COMPANY_ID,
  };
  readonly charNotifyUuid = uuid16(0xffb3);
  readonly charWriteUuid = uuid16(0xffb1);
  readonly characteristics: CharacteristicBinding[] = [
    { uuid: uuid16(0xffb1), type: 'write' },
    { uuid: uuid16(0xffb3), type: 'notify' },
    { uuid: uuid16(0xffb2), type: 'notify' },
  ];
  /** FFB1 is Write only. */
  readonly ackWithResponse = true;
  readonly completionHoldMs = WEIGHT_ONLY_HOLD_MS;

  private s = new AuraSession();
  /** Settling weights, shown live but never a weigh-in. */
  private live = new WeakSet<ScaleReading>();
  /** Settled weights: complete, but the A3 may still follow. */
  private held = new WeakSet<ScaleReading>();

  /**
   * The name, or the advertisement: company id 0x28AC whose first six bytes are
   * the device's own MAC, reversed, or the company id with FFB0. The bare
   * company id is not enough on its own (D044).
   */
  matches(device: BleDeviceInfo): boolean {
    if (nameClaimHits(this.match, device.localName)) return true;
    const m = device.manufacturerData;
    if (m?.id !== AURA_COMPANY_ID) return false;
    const own = ownAddressBytes(device.address);
    if (own && m.data.length >= 6) {
      const echoed = Buffer.from(m.data.subarray(0, 6)).reverse().toString('hex').toUpperCase();
      if (echoed === own) return true;
    }
    return uuidClaimHits(['ffb0'], device.serviceUuids);
  }

  onSessionStart(): void {
    this.s = new AuraSession();
  }

  private packet(payload: Buffer): Buffer {
    return buildAuraPacket(this.s.txSeq++, payload, this.s.synced);
  }

  private timeAndProfile(profile: Buffer, flags: number): Buffer {
    this.s.synced = true;
    const now = Buffer.alloc(4);
    now.writeUInt32BE(Math.floor(Date.now() / 1000) >>> 0);
    return this.packet(
      Buffer.concat([
        Buffer.from([0xb1]),
        now,
        B1_PREFIX,
        profile,
        Buffer.from([flags]),
        B1_SUFFIX,
      ]),
    );
  }

  /**
   * B1, B2, B1 from the configured user. A write the scale refuses is logged and
   * the rest skipped, rather than failing the session.
   */
  async onConnected(ctx: ConnectionContext): Promise<void> {
    const profile = auraProfileBytes(ctx.profile);
    const frames = [
      () => this.timeAndProfile(profile, B1_FLAGS_FIRST),
      () => this.packet(Buffer.concat([Buffer.from([0xb2, 0x01]), profile])),
      () => this.timeAndProfile(profile, B1_FLAGS),
    ];
    for (const frame of frames) {
      try {
        await ctx.write(this.charWriteUuid, frame(), true);
      } catch (e: unknown) {
        bleLog.warn(
          `Aura Curve handshake write refused (${e instanceof Error ? e.message : String(e)}); ` +
            'continuing without it.',
        );
        return;
      }
    }
  }

  /** `B0 <seq>` once the last part of an A1, A3 or A4 has arrived. */
  buildAck(data: Buffer): Buffer | null {
    if (!isAuraPacket(data)) return null;
    let type: number;
    if (data[1] <= PART_BYTES) {
      if (data[2] !== 0) return null;
      type = data[3];
    } else {
      if (data[2] === 0) this.s.ackFor = { seq: data[0], type: data[3] };
      const want = this.s.ackFor;
      const lastPart = Math.ceil(data[1] / PART_BYTES) - 1;
      if (!want || want.seq !== data[0] || data[2] !== lastPart) return null;
      this.s.ackFor = null;
      type = want.type;
    }
    return ACKED_TYPES.has(type) ? this.packet(Buffer.from([0xb0, data[0], 0x00])) : null;
  }

  /**
   * The whole payload once its last part has arrived. A single-part frame (an A0
   * between two parts) does not interrupt a reassembly.
   */
  private reassemble(d: Buffer): Buffer | null {
    const body = Buffer.from(d.subarray(3, 3 + PART_BYTES));
    if (d[1] <= PART_BYTES) return d[2] === 0 ? body.subarray(0, d[1]) : null;
    if (d[2] === 0) {
      this.s.rx = { seq: d[0], len: d[1], parts: [body] };
      this.s.liveBeforeRx = this.s.liveSeen;
    } else {
      const rx = this.s.rx;
      if (!rx || rx.seq !== d[0] || d[2] !== rx.parts.length) {
        bleLog.debug(`Aura Curve part ${d[2]} of seq ${d[0]} without its start, dropped`);
        this.s.rx = null;
        return null;
      }
      rx.parts.push(body);
    }
    const rx = this.s.rx!;
    if (rx.parts.length * PART_BYTES < rx.len) return null;
    this.s.rx = null;
    return Buffer.concat(rx.parts).subarray(0, rx.len);
  }

  parseNotification(data: Buffer): ScaleReading | null {
    if (!isAuraPacket(data)) {
      bleLog.debug(`Aura Curve packet rejected (length or checksum): ${data.toString('hex')}`);
      return null;
    }
    const p = this.reassemble(data);
    if (!p) return null;
    switch (p[0]) {
      case TYPE_ACK:
        return null;
      case TYPE_INFO:
        bleLog.debug(`Aura Curve device info: ${p.subarray(1).toString('hex')}`);
        return null;
      case TYPE_LIVE:
        return p.length >= 6 ? this.onLive(p) : null;
      case TYPE_RESULT:
        return p.length >= RESULT_LEN ? this.onResult(p) : null;
      case TYPE_STORED:
        return p.length >= STORED_LEN ? this.onStored(p) : null;
      default:
        bleLog.debug(`Aura Curve frame type 0x${p[0].toString(16)} ignored`);
        return null;
    }
  }

  private onLive(p: Buffer): ScaleReading | null {
    const grams = p.readUIntBE(3, 3);
    if (grams <= 0) return null;
    this.s.liveSeen = true;
    const reading: ScaleReading = { weight: grams / 1000, impedance: 0 };
    if (p[1] === LIVE_SETTLED) {
      this.s.settled = true;
      this.held.add(reading);
    } else {
      this.live.add(reading);
    }
    return reading;
  }

  private onResult(p: Buffer): ScaleReading | null {
    const grams = p.readUIntBE(2, 3);
    if (grams <= 0) return null;
    // Before any A2 it is the last result, resent because its ack was lost: acked, not exported.
    if (!this.s.liveBeforeRx) {
      bleLog.debug(`Aura Curve A3 before any live weight (${grams / 1000} kg), a resend; skipped`);
      return null;
    }
    this.s.resultSeen = true;
    return { weight: grams / 1000, impedance: 0, scaleComposition: auraSegments(p, 6) };
  }

  private onStored(p: Buffer): ScaleReading | null {
    const grams = p.readUIntBE(6, 3);
    if (grams <= 0) return null;
    const stamp = p.readUInt32BE(1);
    return {
      weight: grams / 1000,
      impedance: 0,
      fromMemory: true,
      ...(stamp >= MIN_TRUSTED_EPOCH_S && { timestamp: new Date(stamp * 1000) }),
      scaleComposition: auraSegments(p, 10),
    };
  }

  isComplete(reading: ScaleReading): boolean {
    return reading.weight > 0 && !this.live.has(reading);
  }

  isFinal(reading: ScaleReading): boolean {
    return !this.held.has(reading);
  }

  /** Settled and no A3 yet. The Fitdays capture has its A3 14 s after the weight settled. */
  isCompositionPending(): boolean {
    return this.s.settled && !this.s.resultSeen;
  }

  /**
   * The BMI estimate, with the segment impedances. The vendor formula (iComon
   * algorithm 24) is not known, and the shared BIA equation needs a whole-body
   * impedance, which is not derived from segments (#497).
   */
  computeMetrics(reading: ScaleReading, profile: UserProfile): BodyComposition {
    const seg = reading.scaleComposition as SegmentImpedance | undefined;
    return buildPayload(
      reading.weight,
      reading.impedance,
      seg ? { segmentImpedance: seg } : {},
      profile,
    );
  }
}
