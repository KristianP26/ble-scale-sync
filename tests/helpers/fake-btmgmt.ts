/**
 * A stand-in for the `btmgmt` binary behind a mocked node:child_process
 * execFile, modelled on bluez client/mgmt.c and the kernel's set_privacy:
 *
 * - `info` prints the supported and current settings lines, as the #417
 *   reporter's adapter did.
 * - `privacy on <irk>` is REJECTED while the adapter is powered, and the
 *   rejection is printed in ANSI red on stdout with exit status 0, because
 *   setting_rsp quits with EXIT_SUCCESS either way.
 *
 * - `debug-keys on|off` (set_debug_keys, #566) works on a powered-off adapter
 *   too, and a refusal is printed in red with exit status 0 like the others.
 *   `info` lists `debug-keys` in supported settings always (get_supported_settings)
 *   and in current settings only while the flag is on.
 *
 * Every call is recorded as its argv in `calls`. For the abort tests, `hold`
 * names commands (`info`, `debug-keys`) that stay pending until the test
 * releases them from `pending`, and a pending call ends with Node's
 * AbortError when the signal given to execFile fires; `signals` records the
 * signal every call was spawned with.
 */

export const RED = '\x1b[0;91m';
export const COLOR_OFF = '\x1b[0m';

export interface FakeController {
  index: number;
  address: string;
  powered: boolean;
  privacy: boolean;
  irk: string | undefined;
  supportsPrivacy: boolean;
  /**
   * `ll-privacy` in the current settings, independent of `privacy`: a token
   * that a substring match would mistake for privacy being on.
   */
  llPrivacy: boolean;
  /** `power off` prints an error and changes nothing (no CAP_NET_ADMIN, say). */
  powerOffFails: boolean;
  /** `power on` prints an error and changes nothing. */
  powerOnFails: boolean;
  /** `info` prints an error and no settings, whatever the adapter is doing. */
  infoFails: boolean;
  /** Make execFile itself fail the privacy command, the way Node reports it. */
  privacyExecError: boolean;
  /** Exit 0 with a red error line that repeats the key, which real btmgmt does not do. */
  privacyEchoesIrk: boolean;
  /** `debug-keys` in the current settings (HCI_KEEP_DEBUG_KEYS). */
  debugKeys: boolean;
  /** `debug-keys` in the supported settings; the kernel always lists it. */
  supportsDebugKeys: boolean;
  /** `debug-keys on` is refused in red with exit 0 (no CAP_NET_ADMIN). */
  debugKeysFails: boolean;
  /** Make execFile itself fail the debug-keys command, the way Node reports it. */
  debugKeysExecError: boolean;
  calls: string[][];
  /** Commands that stay pending until released (abort tests only). */
  hold: Set<string>;
  /** Held calls that are neither released nor aborted yet. */
  pending: Array<{ cmd: string; release: () => void }>;
  /** The `signal` option of every spawn, in order. */
  signals: Array<AbortSignal | undefined>;
}

export function makeController(overrides: Partial<FakeController> = {}): FakeController {
  return {
    index: 0,
    address: 'DC:A6:32:00:11:22',
    powered: true,
    privacy: false,
    irk: undefined,
    supportsPrivacy: true,
    llPrivacy: false,
    powerOffFails: false,
    powerOnFails: false,
    infoFails: false,
    privacyExecError: false,
    privacyEchoesIrk: false,
    debugKeys: false,
    supportsDebugKeys: true,
    debugKeysFails: false,
    debugKeysExecError: false,
    calls: [],
    hold: new Set(),
    pending: [],
    signals: [],
    ...overrides,
  };
}

function settings(c: FakeController): string {
  return [
    c.powered ? 'powered' : '',
    'ssp br/edr le secure-conn',
    c.privacy ? 'privacy' : '',
    c.llPrivacy ? 'll-privacy' : '',
    c.debugKeys ? 'debug-keys' : '',
  ]
    .filter(Boolean)
    .join(' ');
}

interface Result {
  err: Error | null;
  stdout: string;
}

export function runFakeBtmgmt(c: FakeController, args: string[]): Result {
  c.calls.push(args);
  const idx = args[1];
  const cmd = args[2];
  const ok = (stdout: string): Result => ({ err: null, stdout });
  if (cmd === 'info') {
    if (c.infoFails) {
      return ok(`${RED}Reading hci${idx} info failed with status 0x03 (Failed)${COLOR_OFF}\n`);
    }
    const supported = `powered connectable bondable ssp br/edr le advertising secure-conn${
      c.supportsPrivacy ? ' privacy' : ''
    }${c.supportsDebugKeys ? ' debug-keys' : ''} ll-privacy configuration static-addr`;
    return ok(
      `hci${idx}:\tPrimary controller\n` +
        `\taddr ${c.address} version 9 manufacturer 305 class 0x6c0000\n` +
        `\tsupported settings: ${supported} \n` +
        `\tcurrent settings: ${settings(c)} \n` +
        `\tname host\n\tshort name \n`,
    );
  }
  if (cmd === 'power') {
    if (args[3] === 'off' && c.powerOffFails) {
      return ok(
        `${RED}Set Powered for hci${idx} failed with status 0x14 (Permission Denied)${COLOR_OFF}\n`,
      );
    }
    if (args[3] === 'on' && c.powerOnFails) {
      return ok(`${RED}Set Powered for hci${idx} failed with status 0x03 (Failed)${COLOR_OFF}\n`);
    }
    c.powered = args[3] === 'on';
    return ok(`hci${idx} Set Powered complete, settings: ${settings(c)} \n`);
  }
  if (cmd === 'privacy') {
    const irk = args[4];
    if (c.privacyExecError) {
      // What Node hands back for a failing command: the whole argv, IRK
      // included, in .message and .cmd.
      const line = `btmgmt ${args.join(' ')}`;
      const err = Object.assign(new Error(`Command failed: ${line}\n`), { code: 1, cmd: line });
      return { err, stdout: `echo ${irk}\n` };
    }
    if (c.privacyEchoesIrk) {
      return ok(`${RED}Set Privacy for hci${idx} failed: key ${irk.toUpperCase()}${COLOR_OFF}\n`);
    }
    if (c.powered) {
      return ok(`${RED}Set Privacy for hci${idx} failed with status 0x0b (Rejected)${COLOR_OFF}\n`);
    }
    c.privacy = args[3] === 'on';
    c.irk = c.privacy ? irk : undefined;
    return ok(`hci${idx} Set Privacy complete, settings: ${settings(c)} \n`);
  }
  if (cmd === 'debug-keys') {
    if (c.debugKeysExecError) {
      const line = `btmgmt ${args.join(' ')}`;
      const err = Object.assign(new Error(`Command failed: ${line}\n`), { code: 1, cmd: line });
      return { err, stdout: '' };
    }
    if (c.debugKeysFails) {
      return ok(
        `${RED}Set Debug Keys for hci${idx} failed with status 0x14 (Permission Denied)${COLOR_OFF}\n`,
      );
    }
    c.debugKeys = args[3] === 'on';
    return ok(`hci${idx} Set Debug Keys complete, settings: ${settings(c)} \n`);
  }
  return ok('');
}

/**
 * An execFile replacement that answers from the fake controller on a microtask,
 * or, for a command in `hold`, when the test releases it. A held call whose
 * signal fires fails with what Node reports for an aborted execFile and never
 * reaches the controller, like a process killed before it ran.
 */
export function fakeExecFile(c: () => FakeController) {
  return (
    _file: string,
    args: string[],
    options: unknown,
    cb: (err: Error | null, stdout: string, stderr: string) => void,
  ): void => {
    const opts = options as { signal?: AbortSignal } | undefined;
    const ctl = c();
    ctl.signals.push(opts?.signal);
    const cmd = args[2] ?? '';
    if (!ctl.hold.has(cmd)) {
      const r = runFakeBtmgmt(ctl, args);
      queueMicrotask(() => cb(r.err, r.stdout, ''));
      return;
    }
    ctl.calls.push(args);
    let done = false;
    const entry = {
      cmd,
      release: () => {
        if (done) return;
        done = true;
        ctl.pending.splice(ctl.pending.indexOf(entry), 1);
        // Recorded at spawn time already; run it without recording it twice.
        const recorded = ctl.calls.length;
        const r = runFakeBtmgmt(ctl, args);
        ctl.calls.length = recorded;
        cb(r.err, r.stdout, '');
      },
    };
    ctl.pending.push(entry);
    opts?.signal?.addEventListener(
      'abort',
      () => {
        if (done) return;
        done = true;
        ctl.pending.splice(ctl.pending.indexOf(entry), 1);
        const aborted = Object.assign(new Error('The operation was aborted'), {
          name: 'AbortError',
          code: 'ABORT_ERR',
        });
        cb(aborted, '', '');
      },
      { once: true },
    );
  };
}
