/**
 * The AABB broadcast path, for QN units that never accept a GATT connection.
 *
 * Pure over the advertisement buffer, with no adapter state involved, which is
 * why it sits outside the class.
 */

import type { ScaleReading } from '../../interfaces/scale-adapter.js';

/**
 * Whether the manufacturer data (company ID bytes already stripped) is an AABB
 * frame: the 0xAABB magic header and the 19 bytes the weight sits in. Says
 * nothing about whether the frame holds a stable reading, only that the data is
 * in the broadcast format at all; `parseQnBroadcast` decides the rest.
 */
export function isQnBroadcastFrame(manufacturerData: Buffer): boolean {
  return (
    manufacturerData.length >= 19 && manufacturerData[0] === 0xaa && manufacturerData[1] === 0xbb
  );
}

/**
 * Parse AABB broadcast protocol (manufacturer data with company ID 0xFFFF).
 *
 * Layout (after company ID bytes):
 *   [0-1]   0xAABB magic header
 *   [2-7]   MAC address of the device
 *   [15]    status flags, bit 5 (0x20) = measurement stable
 *   [17-18] weight: little-endian uint16 / 100 = kg
 *
 * No impedance is available from the broadcast. Body composition is estimated
 * using the Deurenberg formula (BMI + age + gender).
 */
export function parseQnBroadcast(manufacturerData: Buffer): ScaleReading | null {
  if (!isQnBroadcastFrame(manufacturerData)) return null;

  // Only accept stable readings (bit 5 of byte 15 = "measurement settled")
  if ((manufacturerData[15] & 0x20) === 0) return null;

  const weight = manufacturerData.readUInt16LE(17) / 100;
  if (weight <= 0 || !Number.isFinite(weight)) return null;

  return { weight, impedance: 0 };
}
