import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeController, fakeExecFile, type FakeController } from '../../helpers/fake-btmgmt.js';

/**
 * `ble.adapter_debug_keys` (#566): `btmgmt debug-keys on` right before a
 * connect, read back with `info`, never a power-cycle, never a throw.
 */

let ctl: FakeController = makeController();
const execFileMock = vi.fn(fakeExecFile(() => ctl));
vi.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => (execFileMock as (...a: unknown[]) => void)(...args),
}));

const {
  ensureAdapterDebugKeys,
  DEBUG_KEYS_RETRY_INTERVAL_MS,
  _resetAdapterDebugKeysStateForTests,
} = await import('../../../src/ble/handler-node-ble/debug-keys.js');
const { runBtmgmt } = await import('../../../src/ble/handler-node-ble/btmgmt-run.js');
const { parseBtmgmtSettings } = await import('../../../src/ble/btmgmt.js');
const { bleLog } = await import('../../../src/ble/types.js');
type Adapter = Parameters<typeof ensureAdapterDebugKeys>[0];

const ORIG_PLATFORM = process.platform;
function setPlatform(p: string): void {
  Object.defineProperty(process, 'platform', { value: p, configurable: true });
}

function adapterFor(c: FakeController): Adapter {
  return { helper: { object: `/org/bluez/hci${c.index}` } } as unknown as Adapter;
}

const argv = (): string[] => ctl.calls.map((a) => a.join(' '));

/** Let the microtasks and real I/O callbacks of a pending call run. */
const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

interface Line {
  level: 'debug' | 'info' | 'warn' | 'error';
  msg: string;
}
let logged: Line[] = [];
const at = (level: Line['level']): string[] =>
  logged.filter((l) => l.level === level).map((l) => l.msg);

/** The reporter's `btmgmt --index 0 info` from #417, verbatim except the address. */
const REPORTER_INFO =
  'hci0:   Primary controller\n' +
  '        addr DC:A6:32:00:11:22 version 9 manufacturer 305 class 0x6c0000\n' +
  '        supported settings: powered connectable fast-connectable discoverable bondable link-security ssp br/edr le advertising secure-conn debug-keys privacy configuration static-addr phy-configuration\n' +
  '        current settings: powered ssp br/edr le secure-conn\n';

beforeEach(() => {
  setPlatform('linux');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  ctl = makeController({ index: 1 });
  // Some tests swap the implementation; start every test on the fake btmgmt.
  execFileMock.mockReset();
  execFileMock.mockImplementation(fakeExecFile(() => ctl));
  _resetAdapterDebugKeysStateForTests();
  logged = [];
  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    vi.spyOn(bleLog, level).mockImplementation((msg: string) => {
      logged.push({ level, msg });
    });
  }
});

afterEach(() => {
  setPlatform(ORIG_PLATFORM);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('parsing the settings for debug-keys', () => {
  it('reads the real adapter from #417 as supporting debug-keys with it off', () => {
    const s = parseBtmgmtSettings(REPORTER_INFO);
    expect(s?.supported).toContain('debug-keys');
    expect(s?.current).not.toContain('debug-keys');
  });

  it('finds the token in current settings when it is on', () => {
    // Constructed, not a capture: the reporter's `info` after the command is
    // described in #566 but not pasted. Same line format as the real one.
    const s = parseBtmgmtSettings(
      REPORTER_INFO.replace(
        'current settings: powered ssp br/edr le secure-conn',
        'current settings: powered ssp br/edr le secure-conn debug-keys',
      ),
    );
    expect(s?.current).toContain('debug-keys');
  });
});

describe('ensureAdapterDebugKeys', () => {
  it('turns the setting on and reads it back, with no power-cycle', async () => {
    const out = await ensureAdapterDebugKeys(adapterFor(ctl));
    expect(out).toBe(true);
    expect(argv()).toEqual(['--index 1 info', '--index 1 debug-keys on', '--index 1 info']);
    expect(ctl.debugKeys).toBe(true);
    expect(at('info')).toEqual([
      'Turning on debug keys on hci1 (btmgmt debug-keys on)...',
      "Debug keys are on for hci1: pairings made with Bluetooth's public debug key are kept for every device on this adapter. Anyone who records such a pairing can work out its key.",
    ]);
    expect(at('warn')).toEqual([]);
  });

  it('never sends a power command, and applies on a powered-off adapter too', async () => {
    ctl.powered = false;
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(true);
    expect(ctl.calls.some((a) => a[2] === 'power')).toBe(false);
    expect(ctl.powered).toBe(false);
  });

  it('only reads the settings when the flag is already on, and says the security note once', async () => {
    ctl.debugKeys = true;
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(true);
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(true);
    expect(argv()).toEqual(['--index 1 info', '--index 1 info']);
    expect(at('info').filter((l) => /^Debug keys are on for hci1: /.test(l))).toHaveLength(1);
    expect(at('info').some((l) => /Turning on/.test(l))).toBe(false);
  });

  it('applies again, and says the flag was off again, after bluetoothd restarted', async () => {
    await ensureAdapterDebugKeys(adapterFor(ctl));
    ctl.debugKeys = false;
    ctl.calls = [];
    logged = [];
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(true);
    expect(argv()).toEqual(['--index 1 info', '--index 1 debug-keys on', '--index 1 info']);
    expect(at('info')).toContain('Debug keys were off again on hci1; turned them on.');
    expect(at('info').some((l) => /^Debug keys are on for/.test(l))).toBe(false);
  });

  it('takes the index from the resolved adapter, not hci0', async () => {
    ctl = makeController({ index: 3 });
    await ensureAdapterDebugKeys(adapterFor(ctl));
    expect(argv().every((l) => l.startsWith('--index 3 '))).toBe(true);
  });

  it('turns a red refusal with exit status 0 into a warning once, and does not retry for ten minutes', async () => {
    ctl.debugKeysFails = true;
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(false);
    const warn = at('warn');
    expect(warn).toHaveLength(1);
    expect(warn[0]).toMatch(/^Could not turn on debug keys on hci1: /);
    expect(warn[0]).toMatch(/Set Debug Keys for hci1 failed .*Permission Denied/);
    expect(warn[0]).toContain('btmgmt needs root or CAP_NET_ADMIN.');
    expect(warn[0]).toContain('Next attempt in 10 min.');
    expect(warn[0]).not.toContain('\x1b');

    ctl.calls = [];
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(false);
    // info is read every time, since someone else may have turned the flag on.
    expect(argv()).toEqual(['--index 1 info']);
    expect(at('warn')).toHaveLength(1);

    vi.advanceTimersByTime(DEBUG_KEYS_RETRY_INTERVAL_MS);
    ctl.calls = [];
    await ensureAdapterDebugKeys(adapterFor(ctl));
    expect(argv()).toContain('--index 1 debug-keys on');
    // The second failure is not a second warning.
    expect(at('warn')).toHaveLength(1);
  });

  it('applies at once when a failure was followed by someone else turning the flag on and off again', async () => {
    ctl.debugKeysFails = true;
    await ensureAdapterDebugKeys(adapterFor(ctl));

    ctl.debugKeysFails = false;
    ctl.debugKeys = true;
    ctl.calls = [];
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(true);
    expect(argv()).toEqual(['--index 1 info']);

    vi.advanceTimersByTime(60_000);
    ctl.debugKeys = false;
    ctl.calls = [];
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(true);
    expect(argv()).toContain('--index 1 debug-keys on');
  });

  it('applies at once when the flag goes off again after a retry that worked', async () => {
    ctl.debugKeysFails = true;
    await ensureAdapterDebugKeys(adapterFor(ctl));
    vi.advanceTimersByTime(11 * 60_000);
    ctl.debugKeysFails = false;
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(true);

    vi.advanceTimersByTime(60_000);
    ctl.debugKeys = false;
    ctl.calls = [];
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(true);
    expect(argv()).toContain('--index 1 debug-keys on');
  });

  it('warns once and applies nothing when info cannot be read', async () => {
    ctl.infoFails = true;
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(false);
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(false);
    expect(ctl.calls.some((a) => a[2] === 'debug-keys')).toBe(false);
    const warn = at('warn');
    expect(warn).toHaveLength(1);
    expect(warn[0]).toMatch(/^ble\.adapter_debug_keys: btmgmt could not read hci1/);
    expect(warn[0]).toContain('The connect goes on without them.');
  });

  it('warns once and applies nothing when btmgmt is not installed', async () => {
    const enoent = ((
      _file: string,
      _args: string[],
      _opts: unknown,
      cb: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      const err = Object.assign(new Error('spawn btmgmt ENOENT'), { code: 'ENOENT' });
      queueMicrotask(() => cb(err, '', ''));
    }) as never;
    execFileMock.mockImplementation(enoent);
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(false);
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(false);
    expect(at('warn')).toHaveLength(1);
    expect(at('warn')[0]).toMatch(/^ble\.adapter_debug_keys: /);
    expect(ctl.calls).toEqual([]);
  });

  it('never applies on an adapter that does not list debug-keys, and says so once', async () => {
    ctl.supportsDebugKeys = false;
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(false);
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(false);
    expect(ctl.calls.some((a) => a[2] === 'debug-keys')).toBe(false);
    expect(at('warn')).toHaveLength(1);
    expect(at('warn')[0]).toMatch(/^ble\.adapter_debug_keys: hci1 does not list debug-keys/);
  });

  it('warns once when it cannot tell which hciN the adapter is', async () => {
    const out = await ensureAdapterDebugKeys({} as unknown as Adapter);
    expect(out).toBe(false);
    expect(execFileMock).not.toHaveBeenCalled();
    expect(at('warn')).toHaveLength(1);
    expect(at('warn')[0]).toMatch(/^ble\.adapter_debug_keys: could not tell which hciN/);
  });

  it('runs nothing off Linux', async () => {
    setPlatform('win32');
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(false);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('does not throw when execFile itself throws, and keeps the command line out of the log', async () => {
    execFileMock.mockImplementation((() => {
      throw new Error('spawn exploded: btmgmt --index 1 info');
    }) as never);
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(false);
    expect(logged.some((l) => l.msg.includes('spawn exploded'))).toBe(false);
  });

  it('keeps the error message and command line of a failed apply out of the log', async () => {
    ctl.debugKeysExecError = true;
    expect(await ensureAdapterDebugKeys(adapterFor(ctl))).toBe(false);
    expect(ctl.calls.some((a) => a[2] === 'debug-keys')).toBe(true);
    expect(at('warn')[0]).toContain('btmgmt exited with 1');
    expect(logged.some((l) => l.msg.includes('Command failed'))).toBe(false);
    expect(logged.some((l) => l.msg.includes('btmgmt --index'))).toBe(false);
  });
});

describe('runBtmgmt with an abort signal', () => {
  it('starts no process with a signal that is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const res = await runBtmgmt(['--index', '1', 'info'], undefined, ac.signal);
    expect(res).toEqual({ out: '', failure: 'btmgmt aborted', aborted: true });
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('reports a killed process as aborted, not as a timeout', async () => {
    const ac = new AbortController();
    execFileMock.mockImplementation(((
      _file: string,
      _args: string[],
      _opts: unknown,
      cb: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      // Node kills the process on abort, so `killed` is set as it is for a timeout.
      const err = Object.assign(new Error('The operation was aborted'), {
        name: 'AbortError',
        code: 'ABORT_ERR',
        killed: true,
      });
      queueMicrotask(() => {
        ac.abort();
        cb(err, '', '');
      });
    }) as never);
    const res = await runBtmgmt(['--index', '1', 'info'], undefined, ac.signal);
    expect(res.aborted).toBe(true);
    expect(res.failure).toBe('btmgmt aborted');
  });

  it('still maps a timeout to a timeout while the signal is quiet', async () => {
    const ac = new AbortController();
    execFileMock.mockImplementation(((
      _file: string,
      _args: string[],
      _opts: unknown,
      cb: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      const err = Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' });
      queueMicrotask(() => cb(err, '', ''));
    }) as never);
    const res = await runBtmgmt(['--index', '1', 'info'], undefined, ac.signal);
    expect(res.failure).toBe('btmgmt timed out');
    expect(res.aborted).toBeUndefined();
  });
});

describe('ensureAdapterDebugKeys and a shutdown (abort signal)', () => {
  it('starts nothing with a signal that is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    expect(await ensureAdapterDebugKeys(adapterFor(ctl), ac.signal)).toBe(false);
    expect(execFileMock).not.toHaveBeenCalled();
    expect(logged).toEqual([]);
  });

  it('hands the signal to every btmgmt process it starts', async () => {
    const ac = new AbortController();
    expect(await ensureAdapterDebugKeys(adapterFor(ctl), ac.signal)).toBe(true);
    expect(ctl.signals).toHaveLength(3);
    expect(ctl.signals.every((s) => s === ac.signal)).toBe(true);
  });

  it('returns at once when aborted during info, without a second process or a warning', async () => {
    ctl.hold.add('info');
    const ac = new AbortController();
    const p = ensureAdapterDebugKeys(adapterFor(ctl), ac.signal);
    await flush();
    expect(ctl.pending).toHaveLength(1);
    ac.abort();
    expect(await p).toBe(false);
    expect(ctl.calls).toHaveLength(1);
    expect(at('warn')).toEqual([]);
    expect(logged.some((l) => /timed out|had no settings/.test(l.msg))).toBe(false);
  });

  it('does not read back after an abort during debug-keys on, and warns about nothing', async () => {
    ctl.hold.add('debug-keys');
    const ac = new AbortController();
    const p = ensureAdapterDebugKeys(adapterFor(ctl), ac.signal);
    await flush();
    expect(ctl.pending.map((x) => x.cmd)).toEqual(['debug-keys']);
    ac.abort();
    expect(await p).toBe(false);
    expect(argv()).toEqual(['--index 1 info', '--index 1 debug-keys on']);
    expect(at('warn')).toEqual([]);

    // An abort is not a failure: the next cycle applies at once.
    ctl.hold.clear();
    ctl.calls = [];
    expect(await ensureAdapterDebugKeys(adapterFor(ctl), new AbortController().signal)).toBe(true);
    expect(argv()).toContain('--index 1 debug-keys on');
  });

  it('says nothing about a failure when aborted during the read-back', async () => {
    ctl.hold.add('debug-keys');
    const ac = new AbortController();
    const p = ensureAdapterDebugKeys(adapterFor(ctl), ac.signal);
    await flush();
    ctl.hold.clear();
    ctl.hold.add('info');
    ctl.pending[0].release();
    await flush();
    expect(ctl.pending.map((x) => x.cmd)).toEqual(['info']);
    ac.abort();
    expect(await p).toBe(false);
    expect(at('warn')).toEqual([]);
    expect(logged.some((l) => /Could not turn on/.test(l.msg))).toBe(false);

    // Not written down as a failed apply either.
    ctl.hold.clear();
    ctl.debugKeys = false;
    ctl.calls = [];
    expect(await ensureAdapterDebugKeys(adapterFor(ctl), new AbortController().signal)).toBe(true);
    expect(argv()).toContain('--index 1 debug-keys on');
  });
});
