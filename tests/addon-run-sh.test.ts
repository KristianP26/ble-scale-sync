import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { BLOCKED_ENV_REFS, resolveEnvReferences } from '../src/config/env-refs.js';
import { isSupervisorUrl } from '../src/ble/handler-ha-bluetooth/supervisor.js';
import { UserSchema } from '../src/config/schema.js';
import { isValidScaleId } from '../src/ble/scale-id.js';

/**
 * Guards for the Home Assistant add-on wiring. Nothing executes run.sh as a
 * whole in CI (it needs /data, the Supervisor and a Debian base), so the
 * add-on manifest and the script are read as text, the config helper
 * (addon-config.mjs) is run on its own, and a few self-contained parts of
 * run.sh are run in a shell with their paths pointed at a temp directory.
 *
 * Line endings are normalized: Windows checkouts have core.autocrlf on.
 */
const lf = (s: string): string => s.replace(/\r\n/g, '\n');

const ADDON_CONFIG = resolve('ble-scale-sync-addon/addon-config.mjs');
const ADDON_DOCKERFILE = lf(readFileSync('ble-scale-sync-addon/Dockerfile', 'utf8'));

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'addon-run-sh-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const RUN_SH = lf(readFileSync('ble-scale-sync-addon/run.sh', 'utf8'));
const MANIFEST = parse(lf(readFileSync('ble-scale-sync-addon/config.yaml', 'utf8'))) as {
  services?: string[];
  options: Record<string, unknown>;
};

/**
 * Parts of run.sh run here under dash when it is installed (the add-on's
 * /bin/sh), else under sh.
 */
const SHELL = ['dash', 'sh'].find(
  (bin) => spawnSync(bin, ['-c', 'exit 0'], { encoding: 'utf8' }).status === 0,
);

/** The Supervisor's own validator for this key (supervisor/apps/validate.py, RE_SERVICE). */
const RE_SERVICE = /^(?<service>mqtt|mysql):(?<rights>provide|want|need)$/;

/** The custom_config branch of run.sh, up to the `else` that starts option generation. */
function customConfigBranch(): string {
  const start = RUN_SH.indexOf('if [ "$CUSTOM_CONFIG" = "true" ]; then');
  const end = RUN_SH.indexOf('\nelse\n', start);
  expect(start, 'custom_config branch not found in run.sh').toBeGreaterThan(-1);
  expect(end, 'end of the custom_config branch not found in run.sh').toBeGreaterThan(start);
  return RUN_SH.slice(start, end);
}

describe('add-on manifest: Supervisor services', () => {
  it('declares every service run.sh reads from the Supervisor API', () => {
    // The Supervisor answers 403 to GET /services/<name> unless the add-on
    // declares <name> under `services:`. The declaration was missing, so MQTT
    // auto-detection failed on every install.
    const used = [...RUN_SH.matchAll(/http:\/\/supervisor\/services\/(\w+)/g)].map((m) => m[1]);
    expect(used).toContain('mqtt');
    const declared = new Map(
      (MANIFEST.services ?? []).map((entry) => {
        const m = RE_SERVICE.exec(entry);
        expect(
          m,
          `services entry '${entry}' does not match the Supervisor's format`,
        ).not.toBeNull();
        return [m!.groups!.service, m!.groups!.rights] as const;
      }),
    );
    for (const service of used) {
      expect(declared.has(service), `config.yaml must declare services: ${service}:want`).toBe(
        true,
      );
    }
  });

  it('asks for MQTT as optional, since a Garmin-only install has no broker', () => {
    expect(MANIFEST.services).toContain('mqtt:want');
  });

  it('may use the Home Assistant API proxy that run.sh points ha-bluetooth at', () => {
    // The Supervisor refuses ws://supervisor/core/websocket to an add-on
    // without homeassistant_api, so ble_transport ha-bluetooth could never log in.
    expect(RUN_SH).toMatch(/supervisor\/core/);
    expect((MANIFEST as { homeassistant_api?: unknown }).homeassistant_api).toBe(true);
  });

  it('tells a Supervisor refusal apart from a missing broker', () => {
    // Without the status code a 403 and "Mosquitto not installed" produced the
    // same log line, which is how the missing declaration went unnoticed.
    expect(RUN_SH).toMatch(
      /curl -s -w '\\n%\{http_code\}'(?:[^\n]*\\\n)*[^\n]*http:\/\/supervisor\/services\/mqtt/,
    );
    expect(RUN_SH).toMatch(/^\s*403\)/m);
  });
});

/**
 * Shell commands in run.sh, comments dropped and backslash continuations
 * joined, so a command split over several lines is one string.
 */
function shellCommands(): string[] {
  return RUN_SH.replace(/\\\n/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

describe('run.sh external calls are bounded', () => {
  // Everything here runs before `exec node`, so before the app writes its
  // health heartbeat: a call that never returns holds the add-on forever.
  it('runs every btmgmt call under timeout', () => {
    const calls = shellCommands()
      .flatMap((cmd) => [...cmd.matchAll(/(\S+\s+\S+\s+)?btmgmt --index/g)])
      .map((m) => m[0]);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call, call).toMatch(/^timeout \d+ btmgmt/);
  });

  it('gives every curl call a time limit', () => {
    const calls = shellCommands().filter((cmd) => /\bcurl\s/.test(cmd));
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call, call).toMatch(/--max-time \d+/);
  });
});

const TRANSLATIONS = parse(
  lf(readFileSync('ble-scale-sync-addon/translations/en.yaml', 'utf8')),
) as { configuration: Record<string, unknown> };

const JQ = spawnSync('jq', ['--version'], { encoding: 'utf8' }).status === 0;

describe('add-on options that default to true', () => {
  const defaultTrue = Object.entries(MANIFEST.options)
    .filter(([, value]) => value === true)
    .map(([key]) => key);

  it('are read with opt_bool_default_true, never as opt_bool or opt', () => {
    // opt_bool reads a missing key as false, so for these options a missing
    // key turned a default of true into false.
    expect(defaultTrue.length).toBeGreaterThan(0);
    for (const key of defaultTrue) {
      expect(RUN_SH, key).toMatch(new RegExp(`opt_bool_default_true ${key}\\)`));
      expect(RUN_SH, key).not.toMatch(new RegExp(`\\$\\((opt|opt_bool) ${key}\\)`));
    }
  });

  describe.skipIf(!SHELL || !JQ)('opt_bool_default_true', () => {
    function read(options: unknown, key: string): string {
      return withTempDir((dir) => {
        const file = join(dir, 'options.json').replace(/\\/g, '/');
        writeFileSync(file, JSON.stringify(options));
        const m = /# >>> option readers\n([\s\S]*?)# <<< option readers/.exec(RUN_SH);
        expect(m, 'option readers block not found in run.sh').not.toBeNull();
        const res = spawnSync(
          SHELL!,
          ['-c', `OPTIONS='${file}'\n${m![1]}\nopt_bool_default_true ${key}`],
          { encoding: 'utf8' },
        );
        expect(res.stderr).toBe('');
        return res.stdout.trim();
      });
    }

    it('keeps the default for a missing or null key', () => {
      expect(read({}, 'mqtt_enabled')).toBe('true');
      expect(read({ mqtt_enabled: null }, 'mqtt_enabled')).toBe('true');
    });

    it('switches off only on an explicit false', () => {
      expect(read({ mqtt_enabled: false }, 'mqtt_enabled')).toBe('false');
      expect(read({ mqtt_enabled: true }, 'mqtt_enabled')).toBe('true');
    });

    it('answers exactly true or false, since the value is written unquoted', () => {
      expect(read({ mqtt_ha_discovery: 'no: [' }, 'mqtt_ha_discovery')).toBe('true');
    });
  });
});

describe('add-on option update_check', () => {
  it('is an add-on option, on by default', () => {
    expect(MANIFEST.options).toHaveProperty('update_check', true);
    expect(TRANSLATIONS.configuration).toHaveProperty('update_check');
  });

  it('is written from the option rather than hardcoded', () => {
    expect(RUN_SH).toMatch(/^update_check: \$UPDATE_CHECK$/m);
    expect(RUN_SH).not.toMatch(/^update_check: true$/m);
  });

  it('is named as ignored in custom config mode when it is turned off', () => {
    expect(customConfigBranch()).toMatch(/opt_bool_default_true update_check/);
  });
});

describe('add-on option user_estimate_body_composition (#497)', () => {
  it('is an add-on option, on by default, with a translation', () => {
    expect(MANIFEST.options).toHaveProperty('user_estimate_body_composition', true);
    expect(TRANSLATIONS.configuration).toHaveProperty('user_estimate_body_composition');
  });

  // A plain opt_bool would turn a missing key into false, and jq's // would
  // turn an explicit false into true.
  it('is read as an option that defaults to true', () => {
    expect(RUN_SH).toMatch(
      /^ {2}USER_ESTIMATE_BODY_COMPOSITION=\$\(opt_bool_default_true user_estimate_body_composition\)$/m,
    );
  });

  it('is named as ignored in custom config mode when it is turned off', () => {
    expect(customConfigBranch()).toMatch(/opt_bool_default_true user_estimate_body_composition/);
  });
});

describe('add-on option adapter_privacy (#417)', () => {
  const SCHEMA = (
    parse(lf(readFileSync('ble-scale-sync-addon/config.yaml', 'utf8'))) as {
      schema: Record<string, unknown>;
    }
  ).schema;

  it('is an add-on option, off by default, validated as a boolean', () => {
    expect(MANIFEST.options).toHaveProperty('adapter_privacy', false);
    expect(SCHEMA).toHaveProperty('adapter_privacy', 'bool?');
    expect(TRANSLATIONS.configuration).toHaveProperty('adapter_privacy');
  });

  it('is read with opt_bool and written into the ble block only when true', () => {
    expect(RUN_SH).toMatch(/^ {2}ADAPTER_PRIVACY=\$\(opt_bool adapter_privacy\)$/m);
    expect(RUN_SH).toContain(
      '[ "$ADAPTER_PRIVACY" = "true" ] && echo "  adapter_privacy: true" >> "$FRESH"',
    );
  });

  it('is named as ignored in custom config mode', () => {
    expect(customConfigBranch()).toMatch(/for _qn in [^;]*\badapter_privacy\b[^;]*; do/);
  });
});

describe('add-on option adapter_debug_keys (#566)', () => {
  const SCHEMA = (
    parse(lf(readFileSync('ble-scale-sync-addon/config.yaml', 'utf8'))) as {
      schema: Record<string, unknown>;
    }
  ).schema;

  it('is an add-on option, off by default, validated as a boolean', () => {
    expect(MANIFEST.options).toHaveProperty('adapter_debug_keys', false);
    expect(SCHEMA).toHaveProperty('adapter_debug_keys', 'bool?');
    expect(TRANSLATIONS.configuration).toHaveProperty('adapter_debug_keys');
  });

  it('is read with opt_bool and written into the ble block only when true', () => {
    expect(RUN_SH).toMatch(/^ {2}ADAPTER_DEBUG_KEYS=\$\(opt_bool adapter_debug_keys\)$/m);
    expect(RUN_SH).toContain(
      '[ "$ADAPTER_DEBUG_KEYS" = "true" ] && echo "  adapter_debug_keys: true" >> "$FRESH"',
    );
  });

  it('is named as ignored in custom config mode', () => {
    expect(customConfigBranch()).toMatch(/for _qn in [^;]*\badapter_debug_keys\b[^;]*; do/);
  });

  it('is reset for a proxy transport and named in the note', () => {
    expect(RUN_SH).toContain('ADAPTER_DEBUG_KEYS=false');
    expect(RUN_SH).toContain('}adapter_debug_keys"');
  });
});

describe('add-on option pairing_retry_max_min (#471)', () => {
  const SCHEMA = (
    parse(lf(readFileSync('ble-scale-sync-addon/config.yaml', 'utf8'))) as {
      schema: Record<string, unknown>;
    }
  ).schema;

  it('is an add-on option, 60 by default, validated as a whole number from 0 to 1440', () => {
    expect(MANIFEST.options).toHaveProperty('pairing_retry_max_min', 60);
    expect(SCHEMA).toHaveProperty('pairing_retry_max_min', 'int(0,1440)?');
    expect(TRANSLATIONS.configuration).toHaveProperty('pairing_retry_max_min');
  });

  it('is read with opt_int and written into the ble block only when it is not 60', () => {
    expect(RUN_SH).toMatch(/^ {2}PAIRING_RETRY_MAX_MIN=\$\(opt_int pairing_retry_max_min 60\)$/m);
    expect(RUN_SH).toContain(
      '[ "$PAIRING_RETRY_MAX_MIN" != "60" ] && echo "  pairing_retry_max_min: $PAIRING_RETRY_MAX_MIN" >> "$FRESH"',
    );
  });

  it('is named as ignored in custom config mode by its own check, not the loop', () => {
    // opt() answers "60" for the default, so in the loop every start with
    // custom_config would warn about an option nobody set.
    expect(customConfigBranch()).toMatch(
      /if \[ "\$\(opt_int pairing_retry_max_min 60\)" != "60" \]; then/,
    );
    expect(customConfigBranch()).not.toMatch(/for _qn in [^;]*\bpairing_retry_max_min\b/);
  });
});

describe('add-on option no_reading_rescan_delay (#475)', () => {
  const SCHEMA = (
    parse(lf(readFileSync('ble-scale-sync-addon/config.yaml', 'utf8'))) as {
      schema: Record<string, unknown>;
    }
  ).schema;

  it('is an add-on option, 0 by default, validated as int(0,3600)?', () => {
    expect(MANIFEST.options).toHaveProperty('no_reading_rescan_delay', 0);
    expect(SCHEMA).toHaveProperty('no_reading_rescan_delay', 'int(0,3600)?');
    expect(TRANSLATIONS.configuration).toHaveProperty('no_reading_rescan_delay');
  });

  it('is read with opt_int and a default of 0 and written into the runtime block', () => {
    expect(RUN_SH).toMatch(
      /^ {2}NO_READING_RESCAN_DELAY=\$\(opt_int no_reading_rescan_delay 0\)$/m,
    );
    // Always written, like idle_rescan_delay: 0 is the app's own default, so
    // the line changes nothing until somebody sets the option.
    expect(RUN_SH).toMatch(
      /^ {2}idle_rescan_delay: \$IDLE_RESCAN_DELAY\n {2}no_reading_rescan_delay: \$NO_READING_RESCAN_DELAY$/m,
    );
  });
});

// A text option like qn_user_key, so that unset stays unset (#501).
describe('add-on option qn_user_slot', () => {
  it('is an add-on option, unset by default, validated as text', () => {
    const { schema } = parse(lf(readFileSync('ble-scale-sync-addon/config.yaml', 'utf8'))) as {
      schema: Record<string, unknown>;
    };
    expect(MANIFEST.options).toHaveProperty('qn_user_slot', '');
    expect(schema).toHaveProperty('qn_user_slot', 'str?');
    expect(TRANSLATIONS.configuration).toHaveProperty('qn_user_slot');
  });

  it('is named as ignored in custom config mode', () => {
    expect(customConfigBranch()).toMatch(/for _qn in [^;]*\bqn_user_slot\b[^;]*; do/);
  });

  it('opens the ble block on its own', () => {
    expect(RUN_SH).toMatch(/\[ -n "\$QN_USER_SLOT" \] \|\|/);
  });
});

// The algorithm byte of the QN profile frame (#331): text, validated 0 to 255
// like qn_protocol_byte, and it opens the ble block on its own.
describe('add-on option qn_algorithm', () => {
  it('is an add-on option, unset by default, validated as text', () => {
    const { schema } = parse(lf(readFileSync('ble-scale-sync-addon/config.yaml', 'utf8'))) as {
      schema: Record<string, unknown>;
    };
    expect(MANIFEST.options).toHaveProperty('qn_algorithm', '');
    expect(schema).toHaveProperty('qn_algorithm', 'str?');
    expect(TRANSLATIONS.configuration).toHaveProperty('qn_algorithm');
  });

  it('is named as ignored in custom config mode', () => {
    expect(customConfigBranch()).toMatch(/for _qn in [^;]*\bqn_algorithm\b[^;]*; do/);
  });

  it('is validated as one byte with the protocol and report bytes', () => {
    expect(RUN_SH).toMatch(/for _qn in QN_PROTOCOL_BYTE QN_REPORT_BYTE QN_ALGORITHM; do/);
  });

  it('opens the ble block on its own', () => {
    expect(RUN_SH).toMatch(/\[ -n "\$QN_ALGORITHM" \] \|\|/);
  });
});

// A text option like the other QN switches, so that unset stays unset (#331).
describe('add-on option qn_result_ack', () => {
  it('is an add-on option, unset by default, validated as text', () => {
    const { schema } = parse(lf(readFileSync('ble-scale-sync-addon/config.yaml', 'utf8'))) as {
      schema: Record<string, unknown>;
    };
    expect(MANIFEST.options).toHaveProperty('qn_result_ack', '');
    expect(schema).toHaveProperty('qn_result_ack', 'str?');
    expect(TRANSLATIONS.configuration).toHaveProperty('qn_result_ack');
  });

  it('is named as ignored in custom config mode', () => {
    expect(customConfigBranch()).toMatch(/for _qn in [^;]*\bqn_result_ack\b[^;]*; do/);
  });
});

// One byte of the user's own Renpho app profile (#434, D079): personal, so a
// warning about it never repeats the value, and quoted so 99 stays a string.
describe('add-on option rmsc04_profile_byte', () => {
  it('is an add-on option, unset by default, validated as text', () => {
    const { schema } = parse(lf(readFileSync('ble-scale-sync-addon/config.yaml', 'utf8'))) as {
      schema: Record<string, unknown>;
    };
    expect(MANIFEST.options).toHaveProperty('rmsc04_profile_byte', '');
    expect(schema).toHaveProperty('rmsc04_profile_byte', 'str?');
    expect(TRANSLATIONS.configuration).toHaveProperty('rmsc04_profile_byte');
  });

  it('is named as ignored in custom config mode', () => {
    expect(customConfigBranch()).toMatch(/for _qn in [^;]*\brmsc04_profile_byte\b[^;]*; do/);
  });

  it('is written in quotes', () => {
    expect(RUN_SH).toMatch(
      /^ {4}\[ -n "\$RMSC04_PROFILE_BYTE" \] && echo " {2}rmsc04_profile_byte: \\"\$RMSC04_PROFILE_BYTE\\"" >> "\$FRESH"$/m,
    );
  });

  it('never puts the value into a warning', () => {
    const warnings = RUN_SH.split('\n').filter(
      (l) => l.includes('WARNING') && l.includes('rmsc04_profile_byte'),
    );
    expect(warnings.length).toBeGreaterThan(0);
    for (const l of warnings) expect(l).not.toContain('$');
  });
});

describe('generated config: ble block', () => {
  it('is opened by every option it writes', () => {
    // An option written inside the block but missing from its condition is
    // dropped without a word whenever it is the only BLE option set, which is
    // what happened to qn_a4_prelude.
    const open = RUN_SH.indexOf('    echo "ble:" >> "$FRESH"');
    expect(open, 'ble block not found in run.sh').toBeGreaterThan(-1);
    const condStart = RUN_SH.lastIndexOf('  if [', open);
    const condition = RUN_SH.slice(condStart, open);
    const body = RUN_SH.slice(open, RUN_SH.indexOf('\n  fi\n', open));
    // printf as well as echo: a guard that only knew echo stopped checking every
    // line that moved to printf, without failing. emit_* writes whole sections.
    // Digits too: without them RMSC04_PROFILE_BYTE was never checked.
    const written = [
      ...body.matchAll(/\[ [^\]]*"\$([A-Z0-9_]+)"[^\]]*\] && (?:echo|printf|emit_[a-z_]+)/g),
    ].map((m) => m[1]);
    expect(written).toContain('ADAPTER_PRIVACY');
    expect(written).toContain('PAIRING_RETRY_MAX_MIN');
    expect(written).toContain('QN_RESULT_ACK');
    expect(written).toContain('RMSC04_PROFILE_BYTE');
    expect(written).toContain('SCALE_MAC');
    expect(written).toContain('BLE_TRANSPORT');
    for (const v of written) expect(condition, v).toContain(`"$${v}"`);
  });
});

describe('add-on translations', () => {
  it('describe every option', () => {
    for (const key of Object.keys(MANIFEST.options)) {
      expect(TRANSLATIONS.configuration, key).toHaveProperty(key);
    }
  });
});

describe('add-on option proxy_liveness_timeout_min', () => {
  it('is an add-on option', () => {
    expect(MANIFEST.options).toHaveProperty('proxy_liveness_timeout_min', 30);
  });

  it('is read in custom_config mode too, where only the file picks the transport', () => {
    // The liveness check only runs on the proxy transports. Read only in the
    // generated branch, the option would do nothing for a proxy set up in a
    // custom config.
    expect(customConfigBranch()).toMatch(/opt_int proxy_liveness_timeout_min 30/);
  });

  it('is applied through addon-config.mjs, not through a YAML 1.1 round trip', () => {
    expect(customConfigBranch()).toMatch(
      /node "\$ADDON_CONFIG" proxy-liveness "\$FRESH" "\$PROXY_LIVENESS_MIN"/,
    );
  });

  describe('addon-config.mjs proxy-liveness', () => {
    function run(fileContent: string, value: string): { status: number | null; out: unknown } {
      return withTempDir((dir) => {
        const file = join(dir, 'config.yaml');
        writeFileSync(file, fileContent);
        const res = spawnSync(process.execPath, [ADDON_CONFIG, 'proxy-liveness', file, value], {
          encoding: 'utf8',
        });
        return { status: res.status, out: parse(readFileSync(file, 'utf8')) };
      });
    }

    it('adds the option when the file does not set it', () => {
      const r = run('version: 1\nble:\n  handler: esphome-proxy\n', '0');
      expect(r.status).toBe(0);
      expect(r.out).toMatchObject({
        ble: { handler: 'esphome-proxy', proxy_liveness_timeout_min: 0 },
      });
    });

    it('creates the ble section when there is none', () => {
      expect(run('version: 1\nble: null\n', '90')).toMatchObject({
        status: 0,
        out: { ble: { proxy_liveness_timeout_min: 90 } },
      });
      expect(run('version: 1\n', '90')).toMatchObject({
        status: 0,
        out: { ble: { proxy_liveness_timeout_min: 90 } },
      });
    });

    it('leaves a value set in the file alone', () => {
      const r = run('version: 1\nble:\n  proxy_liveness_timeout_min: 45\n', '0');
      expect(r.status).toBe(3);
      expect(r.out).toMatchObject({ ble: { proxy_liveness_timeout_min: 45 } });
    });

    it('rejects a value outside the schema range', () => {
      const r = run('version: 1\n', '5000');
      expect(r.status).toBe(4);
      expect(r.out).toEqual({ version: 1 });
    });

    it('does not change the type of any other value in the file', () => {
      const r = run(TYPE_TRAPS, '90');
      expect(r.status).toBe(0);
      expect(r.out).toEqual({
        ...(parse(TYPE_TRAPS) as Record<string, unknown>),
        ble: { scale_mac: '12:34:56:12:34:56', proxy_liveness_timeout_min: 90 },
      });
    });
  });
});

/**
 * Values a YAML 1.1 reader (PyYAML) and the app's YAML 1.2 reader disagree
 * on. A PyYAML load and dump of this file made the app read `scale_mac` as
 * 9783981296, `slug` as false, `beurer_pin` as 83 and `password` as 100000.
 */
const TYPE_TRAPS = [
  'version: 1',
  'ble:',
  '  scale_mac: 12:34:56:12:34:56',
  'users:',
  '  - name: "No"',
  '    slug: no',
  '    beurer_pin: 0123',
  '    last_known_weight: null',
  'global_exporters:',
  '  - type: mqtt',
  '    password: "1e5"',
  '',
].join('\n');

describe('addon-config.mjs check-env-refs', () => {
  function check(fileContent: string): { status: number | null; out: string; err: string } {
    return withTempDir((dir) => {
      const file = join(dir, 'config.yaml');
      writeFileSync(file, fileContent);
      const res = spawnSync(process.execPath, [ADDON_CONFIG, 'check-env-refs', file], {
        encoding: 'utf8',
      });
      return { status: res.status, out: res.stdout, err: res.stderr };
    });
  }

  const OTHER_HA = 'ws://ha.example:8123/api/websocket';

  it('names the path of a reference and exits 6', () => {
    const r = check(
      `ble:\n  handler: ha-bluetooth\n  ha_bluetooth:\n    url: ${OTHER_HA}\n    token: '\${SUPERVISOR_TOKEN}'\n`,
    );
    expect(r).toEqual({ status: 6, out: 'ble.ha_bluetooth.token\n', err: '' });
  });

  it('finds a HASSIO_TOKEN reference inside a longer value, in any letter case', () => {
    const r = check(
      'global_exporters:\n  - type: webhook\n    url: http://example.test/hook\n    headers:\n      X-Api-Key: "k-${hassio_token}-x"\n',
    );
    expect(r.status).toBe(6);
    expect(r.out).toBe('global_exporters[0].headers.X-Api-Key\n');
  });

  it('sees what the app sees: a double-quoted escape and an alias are references too', () => {
    // A text search for the literal reference misses both.
    const escape = check('url: "\\x24{SUPERVISOR_TOKEN}"\n');
    expect(escape).toMatchObject({ status: 6, out: 'url\n' });
    const alias = check("a: &t '${SUPERVISOR_TOKEN}'\nb:\n  - *t\n");
    expect(alias).toMatchObject({ status: 6 });
    expect(alias.out.split('\n').sort()).toEqual(['', 'a', 'b[0]']);
  });

  it('passes a literal $${...}, another variable and a file without references', () => {
    for (const file of [
      "token: '$${SUPERVISOR_TOKEN}'\n",
      "token: '${HA_TOKEN}'\n",
      'version: 1\n',
      '',
    ]) {
      expect(check(file), file).toEqual({ status: 0, out: '', err: '' });
    }
  });

  it('exits 7, without a crash, for YAML it cannot read', () => {
    // An alias with no anchor throws from toJS() and is not in doc.errors.
    for (const file of ['users: [unclosed\n', 'x: *nope\n', 'k: 1\nk: 2\n']) {
      expect(check(file), file).toEqual({ status: 7, out: '', err: '' });
    }
    expect(check('a: &a [1]\nb: *a\n').status).toBe(0);
  });

  it('never prints a value', () => {
    const r = check("secret: swordfish\nurl: 'http://x/${SUPERVISOR_TOKEN}/swordfish'\n");
    expect(r.status).toBe(6);
    expect(r.out).toBe('url\n');
    expect(r.out + r.err).not.toContain('swordfish');
  });

  it('prints at most 20 paths and keeps odd key characters out of the line', () => {
    const many = Array.from({ length: 30 }, (_, i) => `k${i}: '\${HASSIO_TOKEN}'`).join('\n');
    expect(check(`${many}\n`).out.trimEnd().split('\n')).toHaveLength(20);
    expect(check("'a b;c': '${HASSIO_TOKEN}'\n").out).toBe('a?b?c\n');
  });

  it('agrees with the app on which strings are refused', () => {
    // Guards drift of the list and the syntax copied into the .mjs.
    const strings = [
      '${SUPERVISOR_TOKEN}',
      'x${HASSIO_TOKEN}y',
      '${supervisor_token}',
      '${Hassio_Token}',
      '$${SUPERVISOR_TOKEN}',
      '${HA_TOKEN}',
      '${SUPERVISOR_TOKEN_2}',
      '${ SUPERVISOR_TOKEN }',
      'SUPERVISOR_TOKEN',
    ];
    for (const s of strings) {
      const flagged = check(`v: ${JSON.stringify(s)}\n`).status === 6;
      let refused = false;
      try {
        resolveEnvReferences({ v: s });
      } catch (err) {
        refused = (err as Error).message.includes('cannot be referenced');
      }
      expect(flagged, s).toBe(refused);
    }
  });

  it('lists the same names as the app', () => {
    const copy = /const BLOCKED_ENV_REFS = \[([^\]]*)\];/.exec(readFileSync(ADDON_CONFIG, 'utf8'));
    expect(copy, 'BLOCKED_ENV_REFS not found in addon-config.mjs').not.toBeNull();
    const names = [...copy![1].matchAll(/'([A-Za-z0-9_]+)'/g)].map((m) => m[1]);
    expect(names).toEqual([...BLOCKED_ENV_REFS]);
  });

  it('is run by run.sh on the copy that becomes the config, before the app starts', () => {
    expect(customConfigBranch()).toMatch(/node "\$ADDON_CONFIG" check-env-refs "\$FRESH"/);
  });
});

describe('addon-config.mjs drop-supervisor-token', () => {
  const SUPERVISOR = 'ws://supervisor/core/websocket';

  function legacy(token: string, url = SUPERVISOR): string {
    return `ble:\n  handler: ha-bluetooth\n  ha_bluetooth:\n    url: ${url}\n    token: ${token}\n    source: AA:BB:CC:DD:EE:FF\n`;
  }

  function drop(fileContent: string): { status: number | null; after: string; err: string } {
    return withTempDir((dir) => {
      const file = join(dir, 'config.yaml');
      writeFileSync(file, fileContent);
      const res = spawnSync(process.execPath, [ADDON_CONFIG, 'drop-supervisor-token', file], {
        encoding: 'utf8',
      });
      return { status: res.status, after: readFileSync(file, 'utf8'), err: res.stderr };
    });
  }

  const WITHOUT_TOKEN = {
    ble: {
      handler: 'ha-bluetooth',
      ha_bluetooth: { url: SUPERVISOR, source: 'AA:BB:CC:DD:EE:FF' },
    },
  };

  it.each(["'${SUPERVISOR_TOKEN}'", '"${SUPERVISOR_TOKEN}"', '${SUPERVISOR_TOKEN}'])(
    'removes the token line written as %s and keeps every other key',
    (token) => {
      const r = drop(legacy(token));
      expect(r.status).toBe(0);
      expect(r.err).toBe('');
      expect(parse(r.after)).toEqual(WITHOUT_TOKEN);
    },
  );

  it.each([
    'ws://supervisor/core/websocket',
    'ws://supervisor/core/api/websocket',
    'http://supervisor/core/websocket',
  ])('accepts the Supervisor URL %s', (url) => {
    expect(drop(legacy("'${SUPERVISOR_TOKEN}'", url)).status).toBe(0);
  });

  it.each([
    ['another URL', legacy("'${SUPERVISOR_TOKEN}'", 'ws://ha.example:8123/api/websocket')],
    [
      'a Supervisor look-alike host',
      legacy("'${SUPERVISOR_TOKEN}'", 'ws://supervisor.evil/core/websocket'),
    ],
    ['another port', legacy("'${SUPERVISOR_TOKEN}'", 'ws://supervisor:8123/core/websocket')],
    ['a token of your own', legacy("'${HA_TOKEN}'")],
    ['a HASSIO_TOKEN reference', legacy("'${HASSIO_TOKEN}'")],
    ['a lower-case reference', legacy("'${supervisor_token}'")],
    ['a reference inside a longer value', legacy("'${SUPERVISOR_TOKEN}x'")],
    ['a literal $${...}', legacy("'$${SUPERVISOR_TOKEN}'")],
    ['an alias for the token', `x: &t '\${SUPERVISOR_TOKEN}'\n${legacy('*t')}`],
    ['no ha_bluetooth block', 'ble:\n  handler: local\n'],
    ['no token', "ble:\n  ha_bluetooth:\n    url: 'ws://supervisor/core/websocket'\n"],
    ['ble that is not a map', 'ble: ha-bluetooth\n'],
    ['an empty file', ''],
  ])('leaves the file as it is for %s (exit 8)', (_name, file) => {
    const r = drop(file);
    expect(r.status).toBe(8);
    expect(r.after).toBe(file);
  });

  it('leaves a file that is not valid YAML as it is (exit 7)', () => {
    for (const file of ['ble: [unclosed\n', 'x: *nope\n', 'k: 1\nk: 2\n']) {
      const r = drop(file);
      expect(r, file).toMatchObject({ status: 7, after: file, err: '' });
    }
  });

  it('does not change the type of any other value in the file', () => {
    const block = '  ha_bluetooth:\n    url: ws://supervisor/core/websocket\n';
    const withLine = TYPE_TRAPS.replace(
      '  scale_mac: 12:34:56:12:34:56\n',
      `  scale_mac: 12:34:56:12:34:56\n${block}    token: '\${SUPERVISOR_TOKEN}'\n`,
    );
    const r = drop(withLine);
    expect(r.status).toBe(0);
    expect(parse(r.after)).toEqual(
      parse(
        TYPE_TRAPS.replace(
          '  scale_mac: 12:34:56:12:34:56\n',
          `  scale_mac: 12:34:56:12:34:56\n${block}`,
        ),
      ),
    );
  });

  it('keeps a long password on one line', () => {
    const password = 'p'.repeat(120);
    const r = drop(
      `${legacy("'${SUPERVISOR_TOKEN}'")}global_exporters:\n  - type: mqtt\n    password: "${password}"\n`,
    );
    expect(r.status).toBe(0);
    expect(r.after).toContain(`password: ${JSON.stringify(password)}`);
  });

  it('is run by run.sh before the check that refuses the reference', () => {
    const branch = customConfigBranch();
    const dropAt = branch.indexOf('node "$ADDON_CONFIG" drop-supervisor-token "$FRESH"');
    const checkAt = branch.indexOf('node "$ADDON_CONFIG" check-env-refs "$FRESH"');
    expect(dropAt).toBeGreaterThan(-1);
    expect(checkAt).toBeGreaterThan(dropAt);
  });

  it('judges a URL like the app does', () => {
    // Guards drift of the URL test copied into the .mjs.
    const urls = [
      'ws://supervisor/core/websocket',
      'ws://supervisor/core/api/websocket',
      'http://supervisor/core/websocket',
      'https://supervisor/core/websocket',
      'wss://supervisor/core/websocket',
      'ws://supervisor/core/websocket/',
      'ws://supervisor/core',
      'ws://supervisor/homeassistant/websocket',
      'ws://supervisor:8123/core/websocket',
      'ws://supervisor./core/websocket',
      'ws://supervisor.evil.example/core/websocket',
      'ws://u:p@supervisor/core/websocket',
      'ws://supervisor/core/websocket?x=1',
      'ws://supervisor/core/websocket#x',
      'ws://ha.local:8123/api/websocket',
      'garbage',
    ];
    for (const url of urls) {
      const dropped = drop(legacy("'${SUPERVISOR_TOKEN}'", JSON.stringify(url))).status === 0;
      expect(dropped, url).toBe(isSupervisorUrl(url));
    }
  }, 30_000);

  it('leaves a file alone when an alias still points at the token line', () => {
    const file = `${legacy("&t '${SUPERVISOR_TOKEN}'")}other: *t\n`;
    const res = drop(file);
    expect(res.status).toBe(8);
    expect(res.after).toBe(file);
  });
});

describe('addon-config.mjs merge-weights', () => {
  function merge(fresh: string, persistent: string | null): { status: number | null; out: string } {
    return withTempDir((dir) => {
      const freshPath = join(dir, 'fresh.yaml');
      const persistentPath = join(dir, 'config.yaml');
      writeFileSync(freshPath, fresh);
      if (persistent !== null) writeFileSync(persistentPath, persistent);
      const res = spawnSync(
        process.execPath,
        [ADDON_CONFIG, 'merge-weights', freshPath, persistentPath],
        { encoding: 'utf8' },
      );
      return {
        status: res.status,
        out: existsSync(persistentPath) ? readFileSync(persistentPath, 'utf8') : '',
      };
    });
  }

  it('is what run.sh merges with, and what the add-on image ships', () => {
    expect(RUN_SH).toMatch(/node "\$ADDON_CONFIG" merge-weights "\$FRESH" "\$CONFIG"/);
    expect(RUN_SH).toMatch(/^ADDON_CONFIG="\/app\/addon-config\.mjs"$/m);
    expect(ADDON_DOCKERFILE).toMatch(/^COPY addon-config\.mjs \/app\/addon-config\.mjs$/m);
    // No config edit may go through PyYAML again.
    expect(RUN_SH).not.toMatch(/safe_dump|merge_last_weights\.py/);
  });

  it('carries last_known_weight over without changing the type of any other value', () => {
    const r = merge(TYPE_TRAPS, 'users:\n  - slug: "no"\n    last_known_weight: 81.4\n');
    expect(r.status).toBe(0);
    const expected = parse(TYPE_TRAPS) as { users: Record<string, unknown>[] };
    expected.users[0].last_known_weight = 81.4;
    expect(parse(r.out)).toEqual(expected);
  });

  it('writes the fresh file through byte for byte when there is nothing to merge', () => {
    expect(merge(TYPE_TRAPS, null)).toEqual({ status: 0, out: TYPE_TRAPS });
    expect(merge(TYPE_TRAPS, 'users:\n  - slug: other\n    last_known_weight: 70\n')).toEqual({
      status: 0,
      out: TYPE_TRAPS,
    });
  });

  it('matches a numeric-looking slug whether or not it was quoted', () => {
    // Before slugs were quoted, `slug: 123` was persisted as a number.
    const fresh = 'users:\n  - name: "123"\n    slug: "123"\n    last_known_weight: null\n';
    const r = merge(fresh, 'users:\n  - slug: 123\n    last_known_weight: 64.2\n');
    expect(parse(r.out)).toEqual({
      users: [{ name: '123', slug: '123', last_known_weight: 64.2 }],
    });
  });

  it('fails on a fresh file that is not YAML, so run.sh falls back to a copy', () => {
    expect(merge('users: [unclosed\n', null).status).toBe(1);
  });
});

describe('generated config: user slug', () => {
  it('is quoted, so a name like "No" or "2024" stays a string slug', () => {
    expect(RUN_SH).toMatch(/^ {4}slug: "\$USER_SLUG"$/m);
  });
});

/**
 * The option checks in run.sh mirror the app's schema. They run here under
 * dash when it is installed (the add-on's /bin/sh), else under sh, and every
 * verdict is compared with the schema's own.
 */
const GNU_DATE =
  SHELL !== undefined &&
  spawnSync(SHELL, ['-c', 'date -u -d 2024-02-29 +%F'], { encoding: 'utf8' }).stdout.trim() ===
    '2024-02-29';

function optionChecks(): string {
  const m = /# >>> option checks\n([\s\S]*?)# <<< option checks/.exec(RUN_SH);
  expect(m, 'option checks block not found in run.sh').not.toBeNull();
  return m![1];
}

/** Exit status of `<fn> <args...>` with the option checks defined. */
function check(fn: string, ...args: string[]): boolean {
  const quoted = args.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(' ');
  const res = spawnSync(SHELL!, ['-c', `${optionChecks()}\n${fn} ${quoted}`], {
    encoding: 'utf8',
  });
  expect(res.stderr).toBe('');
  return res.status === 0;
}

// Each case spawns a shell, a dozen per test. That takes about 3 s on Windows
// alone and went past the default 5 s timeout under a full parallel run.
describe.skipIf(!SHELL)(
  'run.sh option checks agree with the config schema',
  { timeout: 30_000 },
  () => {
    it.skipIf(!GNU_DATE)('birth date', () => {
      const nextYear = `${new Date().getUTCFullYear() + 1}-01-01`;
      for (const value of [
        '1990-06-15',
        '2024-02-29',
        '2023-02-29',
        '2024-02-31',
        '2024-13-01',
        '1990-6-15',
        '0050-01-01',
        '1899-12-31',
        '0099-12-31',
        '0150-01-01',
        '1900-01-01',
        nextYear,
        '',
      ]) {
        const schema = UserSchema.shape.birth_date.safeParse(value).success;
        expect(check('valid_birth_date', value), value).toBe(schema);
      }
    });

    it('weight range', () => {
      for (const [min, max] of [
        ['40', '150'],
        ['80', '80'],
        ['90', '80'],
        ['0', '80'],
        ['10', '500'],
      ]) {
        const schema = UserSchema.shape.weight_range.safeParse({
          min: Number(min),
          max: Number(max),
        }).success;
        expect(check('valid_weight_range', min, max), `${min}..${max}`).toBe(schema);
      }
      expect(check('valid_weight_range', 'x', '80')).toBe(false);
      expect(check('valid_weight_range', '', '80')).toBe(false);
    });

    it('scale_mac', () => {
      for (const value of [
        'AA:BB:CC:DD:EE:FF',
        'aa:bb:cc:dd:ee:ff',
        'AA:BB:CC:DD:EE',
        'AA-BB-CC-DD-EE-FF',
        'AA:BB:CC:DD:EE:FG',
        '360c96baf290475b14ce7c28aa3b8e81',
        '360c96ba-f290-475b-14ce-7c28aa3b8e81',
        'not a mac',
      ]) {
        expect(check('valid_scale_id', value), value).toBe(isValidScaleId(value));
      }
    });

    it('are applied before the config is written', () => {
      const generate = RUN_SH.indexOf('cat > "$FRESH" <<YAML');
      for (const call of [
        'valid_birth_date "$USER_BIRTH_DATE"',
        'valid_weight_range "$USER_WEIGHT_MIN" "$USER_WEIGHT_MAX"',
        'valid_scale_id "$SCALE_MAC"',
      ]) {
        const at = RUN_SH.indexOf(call);
        expect(at, call).toBeGreaterThan(-1);
        expect(at, call).toBeLessThan(generate);
      }
      // force_scale_adapter is dropped when scale_mac is missing; a scale_mac
      // dropped as invalid must reach that check too.
      expect(RUN_SH.indexOf('valid_scale_id "$SCALE_MAC"')).toBeLessThan(
        RUN_SH.indexOf('force_scale_adapter needs scale_mac'),
      );
    });

    it('give an empty user name the default before the slug is derived', () => {
      const fallback = RUN_SH.indexOf('USER_NAME="Default"');
      expect(fallback).toBeGreaterThan(-1);
      expect(fallback).toBeLessThan(RUN_SH.indexOf('USER_SLUG=$('));
    });
  },
);

/**
 * The Garmin token block of run.sh, run on its own with the /data and /share
 * paths pointed at a temp directory.
 */
describe.skipIf(!SHELL)('run.sh Garmin token import', () => {
  function block(dir: string): string {
    const start = RUN_SH.indexOf('# ── Garmin token bootstrap');
    const end = RUN_SH.indexOf('# ── Strava token directory');
    expect(start, 'Garmin block not found').toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return RUN_SH.slice(start, end)
      .replaceAll('/data/garmin-tokens', `${dir}/data`)
      .replaceAll('/share/ble-scale-sync/garmin-tokens', `${dir}/share`);
  }

  /** Region markers to put in /share and /data before the block runs. */
  interface Markers {
    share?: string;
    data?: string;
  }

  function runBlock(
    vars: Record<string, string>,
    shareToken: boolean,
    dataToken = false,
    markers: Markers = {},
  ) {
    return withTempDir((raw) => {
      const dir = raw.replace(/\\/g, '/');
      if (markers.data !== undefined) {
        mkdirSync(`${dir}/data`, { recursive: true });
        writeFileSync(`${dir}/data/garmin_domain.txt`, markers.data);
      }
      if (markers.share !== undefined) {
        mkdirSync(`${dir}/share`, { recursive: true });
        writeFileSync(`${dir}/share/garmin_domain.txt`, markers.share);
      }
      if (dataToken) {
        // An older token already in use, so the /share copy is the newer one:
        // the case the old newer-wins rule imported.
        mkdirSync(`${dir}/data`, { recursive: true });
        writeFileSync(`${dir}/data/garmin_tokens.json`, '{"token":"data"}');
        const old = new Date(Date.now() - 86_400_000);
        utimesSync(`${dir}/data/garmin_tokens.json`, old, old);
      }
      if (shareToken) {
        mkdirSync(`${dir}/share`, { recursive: true });
        writeFileSync(`${dir}/share/garmin_tokens.json`, '{"token":"share"}');
      }
      // run.sh starts with set -e, so the block must hold up under it.
      const preamble = [
        'set -e',
        'log() { echo "[ble-scale-sync] $*"; }',
        ...Object.entries(vars).map(([k, v]) => `${k}='${v}'`),
      ].join('\n');
      const res = spawnSync(
        SHELL!,
        ['-c', `${preamble}\n${block(dir)}\nsh -c 'echo "TOKEN_DIR=$TOKEN_DIR"'`],
        { encoding: 'utf8' },
      );
      const imported = `${dir}/data/garmin_tokens.json`;
      const region = `${dir}/data/garmin_domain.txt`;
      return {
        status: res.status,
        stdout: res.stdout.replaceAll(dir, '<tmp>'),
        token: existsSync(imported) ? readFileSync(imported, 'utf8') : null,
        region: existsSync(region) ? readFileSync(region, 'utf8') : null,
      };
    });
  }

  const CUSTOM = { CUSTOM_CONFIG: 'true', GARMIN_ENABLED: 'false', CONFIG: '/nonexistent' };

  it('imports a token pre-seeded in /share in custom config mode', () => {
    const r = runBlock(CUSTOM, true);
    expect(r.status).toBe(0);
    expect(r.token).toBe('{"token":"share"}');
  });

  it('points garmin entries without token_dir at the persistent directory', () => {
    // The Python default otherwise is ~/.garmin_tokens, wiped on restart.
    const r = runBlock(CUSTOM, true);
    expect(r.stdout).toContain('TOKEN_DIR=<tmp>/data');
  });

  it('does nothing in custom config mode without a token in /share', () => {
    const r = runBlock(CUSTOM, false);
    expect(r.status).toBe(0);
    expect(r.token).toBeNull();
    expect(r.stdout).not.toMatch(/authenticat/i);
  });

  it('does not import in the generated mode while Garmin is off', () => {
    const r = runBlock({ CUSTOM_CONFIG: 'false', GARMIN_ENABLED: 'false' }, true);
    expect(r.token).toBeNull();
  });

  // Review S-04: anything that can write to /share must not be able to swap
  // the token, and with it the Garmin account the measurements go to.
  const GENERATED = {
    CUSTOM_CONFIG: 'false',
    GARMIN_ENABLED: 'true',
    GARMIN_EMAIL: 'a@example.com',
    GARMIN_PASSWORD: 'x',
    CONFIG: '/nonexistent',
  };

  it('never replaces an existing token with a newer one from /share (generated mode)', () => {
    const r = runBlock(GENERATED, true, true);
    expect(r.status).toBe(0);
    expect(r.token).toBe('{"token":"data"}');
    expect(r.stdout).toMatch(/was NOT imported/);
    expect(r.stdout).not.toMatch(/IMPORTING/);
  });

  it('never replaces an existing token with a newer one from /share (custom config mode)', () => {
    const r = runBlock(CUSTOM, true, true);
    expect(r.status).toBe(0);
    expect(r.token).toBe('{"token":"data"}');
    expect(r.stdout).toMatch(/was NOT imported/);
  });

  it('says loudly when it does import a token', () => {
    for (const vars of [CUSTOM, GENERATED]) {
      const r = runBlock(vars, true);
      expect(r.token).toBe('{"token":"share"}');
      expect(r.stdout).toMatch(/IMPORTING a Garmin token/);
    }
  });

  describe('region marker', () => {
    it('is imported together with the token', () => {
      for (const vars of [CUSTOM, GENERATED]) {
        for (const [share, kept] of [
          ['cn', 'cn'],
          ['com', 'com'],
          ['cn\n', 'cn'],
          ['cn\r\n', 'cn'],
        ]) {
          const r = runBlock(vars, true, false, { share });
          expect(r.status).toBe(0);
          expect(r.region, JSON.stringify(share)).toBe(kept);
          expect(r.stdout).toContain(`Garmin region imported with the token: ${kept}`);
        }
      }
    });

    it('replaces a marker left behind by an earlier token', () => {
      const r = runBlock(CUSTOM, true, false, { share: 'com', data: 'cn' });
      expect(r.region).toBe('com');
    });

    it('is removed when the imported token comes without one', () => {
      const r = runBlock(CUSTOM, true, false, { data: 'cn' });
      expect(r.status).toBe(0);
      expect(r.token).toBe('{"token":"share"}');
      expect(r.region).toBeNull();
      expect(r.stdout).not.toContain('does not say cn or com');
    });

    it('is ignored, and a stale one removed, when its content is not exactly cn or com', () => {
      for (const share of ['hunter2', 'cn ', 'CN', 'cn\n\n\nxxxxxxxxxxxx', '']) {
        const r = runBlock(CUSTOM, true, false, { share, data: 'cn' });
        expect(r.status, JSON.stringify(share)).toBe(0);
        expect(r.region, JSON.stringify(share)).toBeNull();
        expect(r.stdout).not.toContain('hunter2');
        expect(r.stdout, JSON.stringify(share)).toContain(
          'WARNING: <tmp>/share/garmin_domain.txt does not say cn or com, so it is ignored and uploads use garmin.com',
        );
      }
    });

    it('is never imported without the token (generated mode)', () => {
      const r = runBlock(GENERATED, false, false, { share: 'cn' });
      expect(r.token).toBeNull();
      expect(r.region).toBeNull();
    });

    it('does not replace the marker of the token already in use', () => {
      const r = runBlock(GENERATED, true, true, { share: 'cn', data: 'com' });
      expect(r.token).toBe('{"token":"data"}');
      expect(r.region).toBe('com');
      expect(r.stdout).toMatch(/was NOT imported/);
    });

    it('is named in the hint when the sign-in from the add-on fails', () => {
      const r = runBlock(GENERATED, false);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('garmin.cn');
      expect(r.stdout).toContain('garmin_domain.txt');
    });
  });
});

/**
 * The Strava token block of run.sh, run on its own with /app and /data pointed
 * at a temp directory. Git Bash's ln copies instead of linking unless told
 * otherwise, hence the MSYS setting; Linux ignores it.
 */
describe.skipIf(!SHELL)('run.sh Strava token directory', () => {
  function run(dir: string): { status: number | null; stdout: string } {
    const m = /# >>> strava token dir\n([\s\S]*?)# <<< strava token dir/.exec(RUN_SH);
    expect(m, 'strava token dir block not found in run.sh').not.toBeNull();
    const block = m![1]
      .replaceAll('/data/strava-tokens', `${dir}/data/strava-tokens`)
      .replaceAll('/app/strava-tokens', `${dir}/app/strava-tokens`);
    const script = [
      'set -e',
      'log() { echo "[ble-scale-sync] $*"; }',
      block,
      `sh -c 'echo "STRAVA_TOKEN_DIR=$STRAVA_TOKEN_DIR"'`,
    ].join('\n');
    const res = spawnSync(SHELL!, ['-c', script], {
      encoding: 'utf8',
      env: { ...process.env, MSYS: 'winsymlinks:nativestrict' },
    });
    return { status: res.status, stdout: res.stdout.replaceAll(dir, '<tmp>') };
  }

  it('makes the default ./strava-tokens of the app a persistent directory in /data', () => {
    withTempDir((raw) => {
      const dir = raw.replace(/\\/g, '/');
      mkdirSync(`${dir}/app`);
      const r = run(dir);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('STRAVA_TOKEN_DIR=<tmp>/data/strava-tokens');
      expect(lstatSync(`${dir}/app/strava-tokens`).isSymbolicLink()).toBe(true);
      // A token the app writes through its default path lands in /data.
      writeFileSync(`${dir}/app/strava-tokens/strava_tokens.json`, '{"t":1}');
      expect(readFileSync(`${dir}/data/strava-tokens/strava_tokens.json`, 'utf8')).toBe('{"t":1}');
      // A second start in the same container keeps the link.
      expect(run(dir).status).toBe(0);
      expect(lstatSync(`${dir}/app/strava-tokens`).isSymbolicLink()).toBe(true);
    });
  });

  it('leaves an existing directory alone and says what to set instead', () => {
    withTempDir((raw) => {
      const dir = raw.replace(/\\/g, '/');
      mkdirSync(`${dir}/app/strava-tokens`, { recursive: true });
      writeFileSync(`${dir}/app/strava-tokens/strava_tokens.json`, '{"t":1}');
      const r = run(dir);
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/token_dir: <tmp>\/data\/strava-tokens/);
      expect(readFileSync(`${dir}/app/strava-tokens/strava_tokens.json`, 'utf8')).toBe('{"t":1}');
    });
  });
});

/**
 * The restart loop at the end of run.sh (ADR D030), run with a stub in place
 * of the app. The stub counts its starts in a file and, on the start the test
 * picks, plays the Supervisor: it sends SIGTERM to the script.
 */
describe.skipIf(!SHELL)('run.sh restarts the app after it exits', () => {
  function supervisorBlock(): string {
    const m = /# >>> app supervisor\n([\s\S]*?)# <<< app supervisor/.exec(RUN_SH);
    expect(m, 'app supervisor block not found in run.sh').not.toBeNull();
    return m![1];
  }

  function run(stub: string, block: string) {
    return withTempDir((raw) => {
      const dir = raw.replace(/\\/g, '/');
      writeFileSync(`${dir}/stub.sh`, stub.replaceAll('$DIR', dir));
      const script = [
        'set -e',
        'log() { echo "[ble-scale-sync] $*"; }',
        `start_app() { exec ${SHELL} '${dir}/stub.sh'; }`,
        block,
      ].join('\n');
      const t0 = Date.now();
      const res = spawnSync(SHELL!, ['-c', script], { encoding: 'utf8', timeout: 30_000 });
      return {
        status: res.status,
        signal: res.signal,
        stdout: res.stdout,
        seconds: (Date.now() - t0) / 1000,
        starts: Number(readFileSync(`${dir}/count`, 'utf8').trim()),
        gotTerm: existsSync(`${dir}/term`),
      };
    });
  }

  const COUNT =
    'n=$(cat "$DIR/count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$DIR/count"';

  it('restarts after every exit with a growing, capped delay, and stops on SIGTERM', () => {
    // Delays shortened to 1 s doubling up to a 2 s cap, so the test takes ~5 s.
    const block = supervisorBlock()
      .replace(/^RESTART_DELAY_MIN=\d+$/m, 'RESTART_DELAY_MIN=1')
      .replace(/^RESTART_DELAY_MAX=\d+$/m, 'RESTART_DELAY_MAX=2');
    const stub = [
      COUNT,
      '[ "$n" -ge 4 ] || exit "$n"',
      // Fourth start: stay up until stopped, the way the app does.
      `trap 'echo term > "$DIR/term"; exit 0' TERM`,
      'kill -TERM "$PPID"',
      'while :; do sleep 0.1; done',
    ].join('\n');
    const r = run(stub, block);
    expect(r.signal).toBeNull();
    expect(r.starts).toBe(4);
    expect(r.stdout).toMatch(/exited with code 1 after \d+s; restart #1 in 1s/);
    expect(r.stdout).toMatch(/exited with code 2 after \d+s; restart #2 in 2s/);
    expect(r.stdout).toMatch(/exited with code 3 after \d+s; restart #3 in 2s/);
    // The stop reached the app, which shut down on its own, and nothing
    // started after it.
    expect(r.gotTerm).toBe(true);
    expect(r.stdout).toMatch(/Add-on stopping: BLE Scale Sync exited with code 0, not restarting/);
    expect(r.status).toBe(0);
    expect(r.stdout.match(/Starting BLE Scale Sync/g)).toHaveLength(4);
  }, 30_000);

  it('does not restart after a clean exit 0 (a finished single run)', () => {
    const r = run([COUNT, 'exit 0'].join('\n'), supervisorBlock());
    expect(r.starts).toBe(1);
    expect(r.stdout).toMatch(/finished \(exit code 0\); not restarting/);
    expect(r.stdout).not.toMatch(/restart #1/);
    expect(r.status).toBe(0);
  }, 30_000);

  it('restarts after exit 1 and stops at the first exit 0', () => {
    const block = supervisorBlock().replace(/^RESTART_DELAY_MIN=\d+$/m, 'RESTART_DELAY_MIN=1');
    // Exit 1 twice (an empty single run), then 0: stops there, no third restart.
    const r = run([COUNT, '[ "$n" -ge 3 ] || exit 1', 'exit 0'].join('\n'), block);
    expect(r.starts).toBe(3);
    expect(r.stdout).toMatch(/exited with code 1 after \d+s; restart #2/);
    expect(r.stdout).toMatch(/finished \(exit code 0\); not restarting/);
    expect(r.status).toBe(0);
  }, 30_000);

  it('stops without another start when SIGTERM arrives during the delay', () => {
    // The real 5 s delay: the stop must cut it short.
    const stub = [COUNT, '(sleep 0.5; kill -TERM "$PPID") &', 'exit 1'].join('\n');
    const r = run(stub, supervisorBlock());
    expect(r.starts).toBe(1);
    expect(r.stdout).toMatch(/restart #1 in 5s/);
    expect(r.stdout).toMatch(/Add-on stopping: not restarting/);
    expect(r.status).toBe(0);
    expect(r.seconds).toBeLessThan(4);
  }, 30_000);

  it('is how run.sh starts the app: no exec, which would leave nothing to restart it', () => {
    expect(RUN_SH).not.toMatch(/^exec node/m);
    expect(RUN_SH).toMatch(/^start_app\(\) \{ exec node dist\/index\.js --config "\$CONFIG"; \}$/m);
    expect(RUN_SH.indexOf('start_app() {')).toBeLessThan(RUN_SH.indexOf('# >>> app supervisor'));
  });
});

describe('add-on manifest: rfkill', () => {
  it('maps /dev/rfkill as a plain path (host:container:perms is deprecated)', () => {
    // The last BLE recovery tier runs `rfkill block/unblock`, which needs the
    // device node; without it the tier fails on every add-on install.
    const devices = (MANIFEST as { devices?: string[] }).devices ?? [];
    expect(devices).toContain('/dev/rfkill');
    for (const d of devices) expect(d, d).toMatch(/^\/dev\/[^:]+$/);
  });
});

/** Run a script from a file: Windows command-line quoting mangles backslashes in `-c`. */
function runScript(script: string, env: Record<string, string> = {}) {
  return withTempDir((raw) => {
    const file = join(raw, 'script.sh').replace(/\\/g, '/');
    writeFileSync(file, script);
    return spawnSync(SHELL!, [file], { encoding: 'utf8', env: { ...process.env, ...env } });
  });
}

function markedBlock(name: string): string {
  const m = new RegExp(`# >>> ${name}\\n([\\s\\S]*?)# <<< ${name}\\n`).exec(RUN_SH);
  expect(m, `${name} block not found in run.sh`).not.toBeNull();
  return m![1];
}

describe('add-on option ble_transport (#420)', () => {
  const SCHEMA = (
    parse(lf(readFileSync('ble-scale-sync-addon/config.yaml', 'utf8'))) as {
      schema: Record<string, string>;
    }
  ).schema;
  const TRANSPORTS = /^list\((.*)\)$/.exec(SCHEMA.ble_transport)![1].split('|');

  it('defaults to local, the built-in adapter, listed first', () => {
    expect(MANIFEST.options).toHaveProperty('ble_transport', 'local');
    expect(SCHEMA.ble_transport).toBe('list(local|ha-bluetooth|esphome-proxy|mqtt-proxy)');
    expect(MANIFEST.options).toHaveProperty('mqtt_proxy_broker', 'shared');
    expect(SCHEMA.mqtt_proxy_broker).toBe('list(shared|embedded)');
  });

  it('masks every secret transport option in the form', () => {
    expect(SCHEMA.esphome_proxy_encryption_key).toBe('password?');
    expect(SCHEMA.mqtt_proxy_password).toBe('password?');
    expect(SCHEMA.esphome_proxy_port).toBe('port?');
    expect(SCHEMA.mqtt_proxy_embedded_broker_port).toBe('port?');
  });

  it('counts a transport option as set only when it differs from the manifest default', () => {
    // transport_options_set skips each default by value; a default changed in
    // the manifest alone would make every install report the option as set.
    const block = markedBlock('ble transport');
    for (const key of [
      'esphome_proxy_port',
      'mqtt_proxy_broker',
      'mqtt_proxy_device_id',
      'mqtt_proxy_topic_prefix',
      'mqtt_proxy_embedded_broker_port',
      // The two file names; the switch has no entry, an empty read is skipped.
      'mqtt_proxy_embedded_tls_certfile',
      'mqtt_proxy_embedded_tls_keyfile',
    ]) {
      expect(block, key).toContain(`${key}=${String(MANIFEST.options[key])}`);
    }
  });

  it('maps its own config folder read-only and not ssl, for the embedded broker certificate', () => {
    const map = (
      parse(lf(readFileSync('ble-scale-sync-addon/config.yaml', 'utf8'))) as {
        map: string[];
      }
    ).map;
    expect(map).toContain('addon_config:ro');
    expect(map.some((m) => m.startsWith('ssl'))).toBe(false);
    expect(map).toContain('share:rw');
    expect(RUN_SH).toMatch(/^CERT_DIR="\/config"$/m);
    expect(MANIFEST.options).toHaveProperty('mqtt_proxy_embedded_tls', false);
    expect(SCHEMA.mqtt_proxy_embedded_tls).toBe('bool?');
    expect(SCHEMA.mqtt_proxy_embedded_tls_certfile).toBe('str?');
    expect(SCHEMA.mqtt_proxy_embedded_tls_keyfile).toBe('str?');
  });

  it('lists the options in the same order in options and schema, the order of the form', () => {
    expect(Object.keys(MANIFEST.options)).toEqual(Object.keys(SCHEMA));
  });

  it('is accepted by run.sh for exactly the values the manifest lists', () => {
    const m = /case "\$BLE_TRANSPORT" in\n\s*([a-z| -]+)\) ;;\n\s*\*\) ble_transport_error/.exec(
      RUN_SH,
    );
    expect(m, 'ble_transport check not found in run.sh').not.toBeNull();
    expect(m![1].split('|').map((t) => t.trim())).toEqual(TRANSPORTS);
    const e0 = /ble_transport '\$BLE_TRANSPORT' is not one of ([a-z, -]+)\./.exec(RUN_SH);
    expect(e0, 'unknown ble_transport message not found').not.toBeNull();
    expect(e0![1].split(', ')).toEqual(TRANSPORTS);
  });
});

describe.skipIf(!SHELL)('run.sh valid_esphome_key', { timeout: 120_000 }, () => {
  // The library's own check, the one that throws when the client is created.
  const lib = createRequire(import.meta.url)(
    '@2colors/esphome-native-api/lib/utils/mapMessageByType.js',
  ) as { isBase64: (s: string) => boolean };
  const libAccepts = (k: string): boolean =>
    lib.isBase64(k) && Buffer.from(k, 'base64').length === 32;

  /** valid_esphome_key's verdict on each value, one shell for all of them. */
  function verdicts(values: string[]): boolean[] {
    return withTempDir((raw) => {
      const list = join(raw, 'keys.txt').replace(/\\/g, '/');
      writeFileSync(list, values.map((v) => `${v}\n`).join(''));
      const loop = [
        `while IFS= read -r k; do`,
        `  if valid_esphome_key "$k"; then echo 1; else echo 0; fi`,
        `done < '${list}'`,
      ].join('\n');
      const res = runScript(`${optionChecks()}\n${loop}\n`);
      expect(res.stderr).toBe('');
      return res.stdout
        .trim()
        .split(/\r?\n/)
        .map((v) => v === '1');
    });
  }

  // Git Bash forks slowly; Linux, CI included, checks the full set.
  const RANDOM = process.platform === 'win32' ? 100 : 2000;
  const random = Array.from({ length: RANDOM }, () => randomBytes(32).toString('base64'));
  const key = Buffer.alloc(32, 7).toString('base64');
  // Every character in the last place before the padding, canonical or not.
  const lastChar = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'].map(
    (c) => `${key.slice(0, 42)}${c}=`,
  );
  const refused = [
    '',
    key.slice(0, 43),
    `${key.slice(0, 42)}==`,
    `${key}=`,
    `-${key.slice(1)}`,
    `_${key.slice(1)}`,
    ` ${key}`,
    `${key} `,
    `${key.slice(0, 20)} ${key.slice(21)}`,
    Buffer.alloc(16, 7).toString('base64'),
    Buffer.alloc(33, 7).toString('base64'),
  ];

  it('accepts every real key', () => {
    expect(verdicts(random).every(Boolean)).toBe(true);
  });

  it('accepts nothing the ESPHome library would refuse', () => {
    const values = [...random, ...lastChar, ...refused];
    const accepted = verdicts(values);
    expect(accepted).toHaveLength(values.length);
    values.forEach((v, i) => {
      if (accepted[i]) expect(libAccepts(v), JSON.stringify(v)).toBe(true);
    });
  });

  it('refuses keys of the wrong length, padding or alphabet', () => {
    expect(verdicts(refused)).toEqual(refused.map(() => false));
  });
});

describe.skipIf(!SHELL)('run.sh ble_transport_problem', { timeout: 30_000 }, () => {
  /** Its output and exit status under set -e, with the given variables set. */
  function problem(vars: Record<string, string>): { status: number | null; out: string } {
    const res = runScript(
      [
        'set -e',
        optionChecks(),
        markedBlock('ble transport'),
        '_p=$(ble_transport_problem)',
        'printf "%s" "$_p"',
      ].join('\n'),
      vars,
    );
    expect(res.stderr).toBe('');
    return { status: res.status, out: res.stdout };
  }

  const KEY = Buffer.alloc(32, 7).toString('base64');
  const MQTT_SHARED = {
    BLE_TRANSPORT: 'mqtt-proxy',
    MQTT_PROXY_BROKER: 'shared',
    MQTT_PROXY_DEVICE_ID: 'esp32-ble-proxy',
    MQTT_PROXY_TOPIC_PREFIX: 'ble-proxy',
    MQTT_BROKER_URL: '',
  };
  const MQTT_EMBEDDED = {
    ...MQTT_SHARED,
    MQTT_PROXY_BROKER: 'embedded',
    MQTT_PROXY_USERNAME: '',
    MQTT_PROXY_PASSWORD: '',
  };

  it('says nothing for a transport that can run', () => {
    const runnable: Record<string, string>[] = [
      { BLE_TRANSPORT: 'local' },
      { BLE_TRANSPORT: 'esphome-proxy', ESPHOME_HOST: '192.168.1.50', ESPHOME_KEY: '' },
      { BLE_TRANSPORT: 'esphome-proxy', ESPHOME_HOST: 'proxy.local', ESPHOME_KEY: KEY },
      { ...MQTT_SHARED, MQTT_BROKER_URL: 'mqtt://core-mosquitto:1883' },
      { ...MQTT_SHARED, MQTT_BROKER_URL: 'mqtts://broker.example:8883' },
      { ...MQTT_EMBEDDED, MQTT_PROXY_USERNAME: 'esp32', MQTT_PROXY_PASSWORD: 'pw' },
      { BLE_TRANSPORT: 'ha-bluetooth', SUPERVISOR_TOKEN: 'token' },
    ];
    for (const vars of runnable) {
      expect(problem(vars), JSON.stringify(vars)).toEqual({ status: 0, out: '' });
    }
  });

  describe('embedded broker TLS files', () => {
    const TLS_ON = {
      ...MQTT_EMBEDDED,
      MQTT_PROXY_USERNAME: 'esp32',
      MQTT_PROXY_PASSWORD: 'pw',
      MQTT_PROXY_TLS: 'true',
      MQTT_PROXY_TLS_CERT: 'broker.pem',
      MQTT_PROXY_TLS_KEY: 'broker.key',
    };

    /** The verdict with `files` present in a fresh config folder. */
    function withSsl(vars: Record<string, string>, files: string[]) {
      return withTempDir((raw) => {
        const dir = raw.replace(/\\/g, '/');
        for (const name of files) writeFileSync(join(raw, name), '');
        return problem({ ...vars, CERT_DIR: dir });
      });
    }

    it('says nothing when both files are in the config folder, or TLS is off', () => {
      expect(withSsl(TLS_ON, ['broker.pem', 'broker.key'])).toEqual({ status: 0, out: '' });
      expect(withSsl({ ...TLS_ON, MQTT_PROXY_TLS: 'false' }, [])).toEqual({ status: 0, out: '' });
      expect(withSsl({ ...TLS_ON, MQTT_PROXY_TLS: '' }, [])).toEqual({ status: 0, out: '' });
    });

    it('names the option of a file that is not there', () => {
      const missing = (option: string) =>
        `mqtt_proxy_embedded_tls is on, but ${option} does not name a readable file in the ` +
        "add-on config folder. Put the certificate in the add-on's folder under addon_configs " +
        'and enter its file name, or turn mqtt_proxy_embedded_tls off.';
      expect(withSsl(TLS_ON, ['broker.key']).out).toBe(missing('mqtt_proxy_embedded_tls_certfile'));
      expect(withSsl(TLS_ON, ['broker.pem']).out).toBe(missing('mqtt_proxy_embedded_tls_keyfile'));
      expect(withSsl(TLS_ON, []).out).toBe(missing('mqtt_proxy_embedded_tls_certfile'));
    });

    it('wants a file name, not a path or a name that starts with a dot', () => {
      for (const name of ['/etc/passwd', '../x.pem', 'a/b.pem', '.hidden', 'a..b', 'a b.pem']) {
        expect(
          withSsl({ ...TLS_ON, MQTT_PROXY_TLS_CERT: name }, ['broker.key', 'broker.pem']).out,
          name,
        ).toBe(
          'mqtt_proxy_embedded_tls_certfile takes a file name in the add-on config folder, not a path.',
        );
        expect(
          withSsl({ ...TLS_ON, MQTT_PROXY_TLS_KEY: name }, ['broker.key', 'broker.pem']).out,
          name,
        ).toBe(
          'mqtt_proxy_embedded_tls_keyfile takes a file name in the add-on config folder, not a path.',
        );
      }
    });

    it('does not look at the files for the shared broker', () => {
      expect(
        withSsl({ ...MQTT_SHARED, MQTT_BROKER_URL: 'mqtt://h:1883', MQTT_PROXY_TLS: 'true' }, []),
      ).toEqual({ status: 0, out: '' });
    });
  });

  it('names what is wrong, and returns 0 so set -e lets the caller report it', () => {
    const cases: [Record<string, string>, string][] = [
      [
        { BLE_TRANSPORT: 'bogus' },
        "ble_transport 'bogus' is not one of local, ha-bluetooth, esphome-proxy, mqtt-proxy.",
      ],
      [
        { BLE_TRANSPORT: 'ha-bluetooth', SUPERVISOR_TOKEN: '' },
        'ble_transport is ha-bluetooth, but the Supervisor gave this add-on no ' +
          'SUPERVISOR_TOKEN. Please report this.',
      ],
      [
        MQTT_SHARED,
        'ble_transport is mqtt-proxy with mqtt_proxy_broker shared, but no MQTT broker is ' +
          'available. Start the Mosquitto broker add-on with MQTT auto-detect on, set ' +
          'mqtt_broker_url, or set mqtt_proxy_broker to embedded.',
      ],
      [
        { ...MQTT_EMBEDDED, MQTT_PROXY_USERNAME: 'esp32' },
        "mqtt_proxy_broker embedded listens on this host's network, so it needs " +
          'mqtt_proxy_username and mqtt_proxy_password; the ESP32 logs in with them.',
      ],
      [
        // The exporter takes a ws:// broker, the proxy's schema does not.
        { ...MQTT_SHARED, MQTT_BROKER_URL: 'ws://192.168.1.10:9001' },
        'mqtt_proxy_broker shared needs an mqtt_broker_url that starts with mqtt:// or mqtts://.',
      ],
      [
        { ...MQTT_SHARED, MQTT_BROKER_URL: 'mqtt://h:1883', MQTT_PROXY_TOPIC_PREFIX: 'ble/#' },
        'mqtt_proxy_device_id and mqtt_proxy_topic_prefix cannot contain + or #.',
      ],
      [
        { ...MQTT_SHARED, MQTT_PROXY_BROKER: 'other' },
        "mqtt_proxy_broker 'other' is not one of shared, embedded.",
      ],
      [
        { BLE_TRANSPORT: 'esphome-proxy', ESPHOME_HOST: '' },
        'ble_transport is esphome-proxy, but esphome_proxy_host is empty.',
      ],
      [
        { BLE_TRANSPORT: 'esphome-proxy', ESPHOME_HOST: 'http://192.168.1.50' },
        'esphome_proxy_host takes a host name or IP address, not a URL.',
      ],
      [
        { BLE_TRANSPORT: 'esphome-proxy', ESPHOME_HOST: '192.168.1.50', ESPHOME_KEY: 'secret' },
        'esphome_proxy_encryption_key is not a valid ESPHome API key. Copy the 44-character ' +
          "key (it ends in =) from api: encryption: key: in the device's YAML.",
      ],
    ];
    for (const [vars, text] of cases) {
      expect(problem(vars), JSON.stringify(vars)).toEqual({ status: 0, out: text });
    }
  });

  it('never prints the value of a secret option', () => {
    const r = problem({
      BLE_TRANSPORT: 'esphome-proxy',
      ESPHOME_HOST: '192.168.1.50',
      ESPHOME_KEY: 'not-a-key-but-secret',
    });
    expect(r.out).not.toContain('not-a-key-but-secret');
    const e = problem({ ...MQTT_EMBEDDED, MQTT_PROXY_PASSWORD: 'embedded-secret' });
    expect(e.out).not.toBe('');
    expect(e.out).not.toContain('embedded-secret');
  });
});

/**
 * The adapter reset at start, run with btmgmt, timeout and sleep as shell
 * functions: timeout is a real command, and through it the real btmgmt would
 * run.
 */
describe.skipIf(!SHELL)('run.sh Bluetooth adapter reset', () => {
  function reset(vars: Record<string, string>): string {
    const start = RUN_SH.indexOf('# ── Reset Bluetooth adapter');
    const end = RUN_SH.indexOf('# ── Start, and restart');
    expect(start, 'reset block not found').toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const res = runScript(
      [
        'set -e',
        'log() { echo "[ble-scale-sync] $*"; }',
        'btmgmt() { echo "btmgmt $*"; }',
        'timeout() { shift; "$@"; }',
        'sleep() { :; }',
        ...Object.entries({
          RESET_BLUETOOTH: 'true',
          CUSTOM_CONFIG: 'false',
          BLE_ADAPTER: '',
          ...vars,
        }).map(([k, v]) => `${k}='${v}'`),
        RUN_SH.slice(start, end),
      ].join('\n'),
    );
    expect(res.status, res.stderr).toBe(0);
    return res.stdout;
  }

  it('leaves the adapter alone for a proxy transport', () => {
    const out = reset({ BLE_TRANSPORT: 'esphome-proxy' });
    expect(out).toContain(
      'Bluetooth adapter reset skipped: ble_transport is esphome-proxy, which does not use',
    );
    expect(out).not.toContain('Resetting');
    expect(out).not.toContain('btmgmt');
  });

  it('still resets it for local', () => {
    const out = reset({ BLE_TRANSPORT: 'local' });
    expect(out).toContain('Resetting Bluetooth adapter (hci0)');
    expect(out).toContain('btmgmt --index 0 power off');
    expect(out).toContain('Bluetooth adapter reset OK');
  });
});
