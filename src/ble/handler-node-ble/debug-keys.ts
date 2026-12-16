// Keep pairings made with Bluetooth's public debug key (`ble.adapter_debug_keys`, #566).
//
// A Beurer BF500 pairs with the SMP debug key pair, which is public. When such a
// pairing ends, the kernel drops its long term key (smp_chan_destroy, key type
// SMP_LTK_P256_DEBUG) unless the adapter has the mgmt setting `debug-keys`
// (HCI_KEEP_DEBUG_KEYS). BlueZ still stores the key it was handed and reports
// `Device already bonded`, so the scale asks for a new pairing on every
// connection. `btmgmt debug-keys on` sends Set Debug Keys 0x01: keep debug keys.
// The value 0x02 would also make the host generate them, which is not wanted.
//
// What the setting does and does not survive, from the kernel and BlueZ sources:
// - The flag survives a power-cycle (btmgmt, D-Bus Powered, rfkill) and the
//   privacy apply, so no reset path has to set it again.
// - bluetoothd clears it when it starts on an adapter with BR/EDR (Load Link
//   Keys with main.conf DebugKeys, default off), and a reboot or a USB reset
//   clears it. So it is checked before every connect, not once.
// - The debug long term key itself lives only in kernel memory and is never
//   reloaded (Load Long Term Keys skips it). After a reboot or a restart of
//   bluetoothd the scale needs one new confirmation whatever this module does.
//
// The setting applies to every device on the adapter: every key of debug type is
// kept, not only the scale's. Normal pairings are not affected. A debug key pair
// is public, so anyone who records such a pairing can work out its key; that is
// why the option is off by default.
//
// Unlike adapter privacy this never blocks a connect: without the setting the
// scale just asks for a pairing again, which is today's behaviour. And it needs
// no power-cycle: the flag is set on a powered adapter and sends no HCI command
// for the 0x00 <-> 0x01 change.
//
// btmgmt exits 0 when the kernel refuses (no CAP_NET_ADMIN prints a red
// "Permission Denied"), so the result is read back with `info`.
//
// Every btmgmt process gets the cycle's abort signal, and none starts after an
// abort: a shutdown during `ensure` must not outlive the force-exit grace.

import { bleLog } from '../types.js';
import { btmgmtErrorLine } from '../btmgmt.js';
import type { Adapter } from './dbus.js';
import { adapterIndexOf, readBtmgmtSettings, runBtmgmt } from './btmgmt-run.js';
import { onceLog } from './once-log.js';

/** A failed apply is not repeated on every connect. */
export const DEBUG_KEYS_RETRY_INTERVAL_MS = 10 * 60_000;

const SETTING = 'debug-keys';

const unsupportedIndexes = new Set<number>();
const lastApplyFailureAt = new Map<number, number>();
/** Indexes where this process has already seen the setting on. */
const announced = new Set<number>();
const said = onceLog();

/** Test seam: the module keeps per-process state on purpose. */
export function _resetAdapterDebugKeysStateForTests(): void {
  unsupportedIndexes.clear();
  lastApplyFailureAt.clear();
  announced.clear();
  said.reset();
}

function securityNote(index: number): string {
  return (
    `Debug keys are on for hci${index}: pairings made with Bluetooth's public debug key are ` +
    'kept for every device on this adapter. Anyone who records such a pairing can work out its key.'
  );
}

/**
 * Make sure the adapter keeps debug-key pairings, right before a connect.
 * Resolves true when the setting is on afterwards. Never throws and never
 * blocks the connect: on any failure it logs why and returns false.
 */
export async function ensureAdapterDebugKeys(
  adapter: Adapter,
  abortSignal?: AbortSignal,
): Promise<boolean> {
  if (abortSignal?.aborted) return false;
  if (process.platform !== 'linux') return false;
  const index = adapterIndexOf(adapter);
  if (index === undefined) {
    said(
      'no-index',
      'warn',
      'ble.adapter_debug_keys: could not tell which hciN the BlueZ adapter is, so debug keys ' +
        'are not turned on. The connect goes on without them.',
    );
    return false;
  }
  if (unsupportedIndexes.has(index)) return false;

  const settings = await readBtmgmtSettings(index, abortSignal);
  if (!settings) {
    if (abortSignal?.aborted) return false;
    said(
      `no-info:${index}`,
      'warn',
      `ble.adapter_debug_keys: btmgmt could not read hci${index}, so debug keys are not turned ` +
        'on. The connect goes on without them. Is btmgmt installed, and does the process have ' +
        'CAP_NET_ADMIN?',
    );
    return false;
  }
  if (!settings.supported.includes(SETTING)) {
    unsupportedIndexes.add(index);
    said(
      `unsupported:${index}`,
      'warn',
      `ble.adapter_debug_keys: hci${index} does not list ${SETTING} among its settings, so it ` +
        'is not turned on. The connect goes on without it.',
    );
    return false;
  }
  if (settings.current.includes(SETTING)) {
    lastApplyFailureAt.delete(index);
    if (!announced.has(index)) {
      announced.add(index);
      bleLog.info(securityNote(index));
    }
    return true;
  }

  if (abortSignal?.aborted) return false;
  const failedAt = lastApplyFailureAt.get(index);
  if (failedAt !== undefined && Date.now() - failedAt < DEBUG_KEYS_RETRY_INTERVAL_MS) {
    bleLog.debug(`Turning on debug keys on hci${index} failed recently; not retrying yet`);
    return false;
  }

  bleLog.info(`Turning on debug keys on hci${index} (btmgmt debug-keys on)...`);
  const applied = await runBtmgmt(
    ['--index', String(index), SETTING, 'on'],
    undefined,
    abortSignal,
  );
  if (applied.aborted) return false;

  const after = await readBtmgmtSettings(index, abortSignal);
  if (abortSignal?.aborted) return false;
  if (after?.current.includes(SETTING)) {
    lastApplyFailureAt.delete(index);
    if (announced.has(index)) {
      bleLog.info(`Debug keys were off again on hci${index}; turned them on.`);
    } else {
      announced.add(index);
      bleLog.info(securityNote(index));
    }
    return true;
  }

  const why =
    applied.failure ?? btmgmtErrorLine(applied.out) ?? `${SETTING} is not in the settings`;
  lastApplyFailureAt.set(index, Date.now());
  said(
    `apply-failed:${index}`,
    'warn',
    `Could not turn on debug keys on hci${index}: ${why}. btmgmt needs root or CAP_NET_ADMIN. ` +
      'A scale that pairs with the debug key asks for a new pairing on every connection. ' +
      `Next attempt in ${DEBUG_KEYS_RETRY_INTERVAL_MS / 60_000} min.`,
  );
  return false;
}
