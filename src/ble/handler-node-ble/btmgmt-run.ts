// Shared btmgmt runner for the node-ble transport (adapter privacy, debug keys).
//
// Node's execFile errors carry the whole command line in `.message` and `.cmd`,
// and a caller may pass a secret in argv (the privacy IRK). So an error is never
// read here, let alone rethrown: only a short reason built from `.code`,
// `.killed` and `.signal` leaves this module.

import { execFile } from 'node:child_process';
import { bleLog } from '../types.js';
import { stripAnsi, parseBtmgmtSettings, btmgmtErrorLine, type BtmgmtSettings } from '../btmgmt.js';
import { helperOf, type Adapter } from './dbus.js';

export const BTMGMT_TIMEOUT_MS = 5_000;

export interface BtmgmtRun {
  /** stdout + stderr, ANSI stripped, secret redacted. */
  out: string;
  /** Why the process itself failed (spawn error, non-zero exit, timeout), never its argv. */
  failure?: string;
  /** The signal fired before or during the run: not a failure of btmgmt itself. */
  aborted?: boolean;
}

function redact(s: string, irk: string | undefined): string {
  if (!irk) return s;
  return s.split(irk).join('<irk>').split(irk.toUpperCase()).join('<irk>');
}

/**
 * Run btmgmt and never throw. The exit status means little: btmgmt exits 0 when
 * the kernel rejects a setting (setting_rsp in bluez client/mgmt.c), so callers
 * check the result with a separate `info`.
 *
 * With a `signal`, an abort kills the process and resolves `aborted`, so a
 * shutdown does not wait out BTMGMT_TIMEOUT_MS. An already aborted signal
 * starts nothing.
 */
export function runBtmgmt(args: string[], irk?: string, signal?: AbortSignal): Promise<BtmgmtRun> {
  if (signal?.aborted) {
    return Promise.resolve({ out: '', failure: 'btmgmt aborted', aborted: true });
  }
  return new Promise((resolve) => {
    try {
      execFile(
        'btmgmt',
        args,
        { timeout: BTMGMT_TIMEOUT_MS, encoding: 'utf8', signal },
        (err, stdout, stderr) => {
          const out = redact(stripAnsi(`${stdout ?? ''}${stderr ?? ''}`), irk);
          if (!err) {
            resolve({ out });
            return;
          }
          // Before the `killed` mapping: an abort kills the process too, and
          // must not be reported as a timeout.
          if (signal?.aborted) {
            resolve({ out, failure: 'btmgmt aborted', aborted: true });
            return;
          }
          // NOT err.message or err.cmd: both carry the whole command line.
          const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
          const failure =
            e.code === 'ENOENT'
              ? 'btmgmt not found'
              : e.killed
                ? 'btmgmt timed out'
                : `btmgmt exited with ${String(e.code ?? e.signal ?? 'an error')}`;
          resolve({ out, failure });
        },
      );
    } catch {
      resolve({ out: '', failure: 'btmgmt could not be started' });
    }
  });
}

export async function readBtmgmtSettings(
  index: number,
  signal?: AbortSignal,
): Promise<BtmgmtSettings | undefined> {
  const res = await runBtmgmt(['--index', String(index), 'info'], undefined, signal);
  const settings = parseBtmgmtSettings(res.out);
  if (!settings && !res.aborted) {
    bleLog.debug(
      `btmgmt info for hci${index} had no settings: ${res.failure ?? btmgmtErrorLine(res.out) ?? 'empty output'}`,
    );
  }
  return settings;
}

/**
 * Controller index of a resolved node-ble adapter ('/org/bluez/hci1' -> 1).
 *
 * Taken from the adapter BlueZ actually handed back, not from `ble.adapter`:
 * with that unset node-ble picks the first adapter under /org/bluez, which is
 * not necessarily hci0.
 */
export function adapterIndexOf(adapter: Adapter): number | undefined {
  let path: unknown;
  try {
    path = helperOf(adapter)?.object;
  } catch {
    return undefined;
  }
  if (typeof path !== 'string') return undefined;
  const m = /\/hci(\d+)$/.exec(path);
  return m ? Number(m[1]) : undefined;
}
