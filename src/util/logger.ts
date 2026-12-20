export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVEL_WEIGHTS: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

export interface LogFields {
  [key: string]: unknown;
}

type LogSink = (line: string) => void;

const SENSITIVE_KEY_RE =
  /authorization|cookie|token|password|secret|credential/i;

// Exact names that are safe to log even though they contain a sensitive word.
// New sensitive-looking fields are redacted by default.
const NON_SECRET_KEY_ALLOWLIST = new Set([
  'cookieConfigured',
  'cookieCount',
  'poTokenConfigured',
  // Numeric duration of the playback PoToken mint step, never a token value.
  'tokenMs',
]);

let configuredLevel: LogLevel = 'info';
let sink: LogSink = (line) => {
  // Keep structured logs on stderr so stdout remains clean for tooling.
  process.stderr.write(`${line}\n`);
};

export function setLogLevel(level: LogLevel): void {
  configuredLevel = level;
}

/** @internal test hook */
export function setLogSink(next: LogSink | null): void {
  sink = next ?? ((line) => process.stderr.write(`${line}\n`));
}

export function redactString(input: string): string {
  let output = input;
  try {
    // Redact query parameters that can carry stream/auth secrets.
    output = output.replace(
      /([?&](?:token|pot|sig|signature|key|n|cpn|expire|ei|sparams|ip)=)[^&\s'"]*/gi,
      '$1[REDACTED]',
    );
    // Redact standalone bearer tokens.
    output = output.replace(/Bearer\s+[^\s'"]+/gi, 'Bearer [REDACTED]');
  } catch {
    // Regex failures should never break logging.
  }
  return output;
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[Truncated]';
  if (typeof value === 'string') return redactString(value.slice(0, 2000));
  if (
    value === null ||
    value === undefined ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      ...(value.stack ? { stack: redactString(value.stack).slice(0, 2000) } : {}),
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const clean: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      if (SENSITIVE_KEY_RE.test(key) && !NON_SECRET_KEY_ALLOWLIST.has(key)) {
        clean[key] = '[REDACTED]';
      } else {
        clean[key] = sanitizeValue(item, depth + 1);
      }
    }
    return clean;
  }
  return String(value);
}

function write(level: Exclude<LogLevel, 'silent'>, msg: string, fields?: LogFields) {
  if (LEVEL_WEIGHTS[level] < LEVEL_WEIGHTS[configuredLevel]) return;
  const entry: Record<string, unknown> = {
    time: new Date().toISOString(),
    level,
    msg: redactString(msg),
  };
  if (fields) {
    const clean = sanitizeValue(fields);
    if (clean && typeof clean === 'object' && !Array.isArray(clean)) {
      Object.assign(entry, clean);
    }
  }
  let line: string;
  try {
    line = JSON.stringify(entry);
  } catch {
    line = JSON.stringify({ time: entry.time, level, msg: entry.msg });
  }
  sink(line);
}

export const logger = {
  debug(msg: string, fields?: LogFields) {
    write('debug', msg, fields);
  },
  info(msg: string, fields?: LogFields) {
    write('info', msg, fields);
  },
  warn(msg: string, fields?: LogFields) {
    write('warn', msg, fields);
  },
  error(msg: string, fields?: LogFields) {
    write('error', msg, fields);
  },
  isLevelEnabled(level: LogLevel): boolean {
    return LEVEL_WEIGHTS[level] <= LEVEL_WEIGHTS[configuredLevel];
  },
};

export function isLogLevel(value: string): value is LogLevel {
  return value in LEVEL_WEIGHTS;
}
