import { redactSecrets } from './utils/error.js';
import { escapeControlChars } from './utils/escape.js';

export enum LogLevel {
  DEBUG = 0,
  INFO = 1,
  WARN = 2,
  ERROR = 3,
  SILENT = 4,
}

// Same TRUE words as the DEBUG override in config/env-overrides.ts (D016).
// The old test was plain truthiness, so DEBUG=false and DEBUG=0 switched debug
// output ON. Duplicated rather than imported: env-overrides imports this
// module, and the level has to be known before anything else loads.
const DEBUG_TRUE_WORDS = new Set(['true', 'yes', 'on', '1']);

let currentLevel = DEBUG_TRUE_WORDS.has((process.env.DEBUG ?? '').trim().toLowerCase())
  ? LogLevel.DEBUG
  : LogLevel.INFO;

export function setLogLevel(level: LogLevel): void {
  currentLevel = level;
}

/**
 * Whether debug output is on. Lets a caller skip work whose only purpose is a
 * debug line (for example extra D-Bus property reads), which the per-message
 * level check inside the logger cannot avoid.
 */
export function isDebugEnabled(): boolean {
  return currentLevel <= LogLevel.DEBUG;
}

export interface Logger {
  debug(msg: string): void;
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export function createLogger(scope: string): Logger {
  const prefix = `[${scope}]`;
  const debugPrefix = `[${scope}:debug]`;
  // Local time, so the log lines up with the host's clock (TZ). toISOString()
  // is always UTC, and with its trailing Z removed nothing showed that. The UTC
  // offset of the same instant keeps a line unambiguous when the clock repeats
  // an hour at the DST fall-back, and shows the zone in a log pasted into an issue.
  const timestamp = (): string => {
    const d = new Date();
    const p = (n: number, width = 2): string => String(n).padStart(width, '0');
    const offMin = -d.getTimezoneOffset();
    const abs = Math.abs(offMin);
    const offset = `${offMin < 0 ? '-' : '+'}${p(Math.floor(abs / 60))}:${p(abs % 60)}`;
    return (
      `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
      `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}` +
      offset
    );
  };
  const fmt = (pfx: string, raw: string): string => {
    // The last net: also covers an `err.message` or stack logged without errMsg().
    // Redaction runs on the original text, escaping after it: a terminal
    // control sequence in a line must not rewrite the terminal of whoever reads
    // the log, or start a second line (CR, ESC). LF stays: callers use it.
    const msg = escapeControlChars(redactSecrets(raw));
    const ts = timestamp();
    const nl = msg.match(/^(\n+)/);
    return nl ? `${nl[1]}${ts} ${pfx} ${msg.slice(nl[1].length)}` : `${ts} ${pfx} ${msg}`;
  };
  return {
    debug: (msg) => {
      if (currentLevel <= LogLevel.DEBUG) console.log(fmt(debugPrefix, msg));
    },
    info: (msg) => {
      if (currentLevel <= LogLevel.INFO) console.log(fmt(prefix, msg));
    },
    warn: (msg) => {
      if (currentLevel <= LogLevel.WARN) console.warn(fmt(prefix, msg));
    },
    error: (msg) => {
      if (currentLevel <= LogLevel.ERROR) console.error(fmt(prefix, msg));
    },
  };
}
