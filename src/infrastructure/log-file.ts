import { appendFileSync, existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const LOG_FILE = 'warelay.log';
export const EVENTS_FILE = 'events.jsonl';
const MAX_BYTES = 2 * 1024 * 1024;
const KEEP = 4;
/** Event files hold the analysis history, so they rotate later and keep more. */
const EVENT_MAX_BYTES = 20 * 1024 * 1024;
const EVENT_KEEP = 9;

function rotate(path: string, keep: number): void {
  rmSync(`${path}.${keep}`, { force: true });
  for (let index = keep - 1; index >= 1; index--) if (existsSync(`${path}.${index}`)) renameSync(`${path}.${index}`, `${path}.${index + 1}`);
  renameSync(path, `${path}.1`);
}

/** Appends lines to `path`, rotating past `maxBytes` and keeping `keep` old files. A write that fails never breaks forwarding. */
function createAppender(path: string, maxBytes: number, keep: number): (line: string) => void {
  let size = existsSync(path) ? statSync(path).size : 0;
  return line => {
    try {
      if (size > maxBytes) { rotate(path, keep); size = 0; }
      appendFileSync(path, line, { mode: 0o600 });
      size += Buffer.byteLength(line);
    } catch { /* logging must never break forwarding */ }
  };
}

/** Appends every log line, timestamped, to `<dataDir>/warelay.log`. */
export function createLogFile(dataDir: string): (message: string) => void {
  const append = createAppender(join(dataDir, LOG_FILE), MAX_BYTES, KEEP);
  return message => append(`${new Date().toISOString()} ${message.replace(/\s*\n\s*/g, ' ')}\n`);
}

/** Appends one JSON object per line to `<dataDir>/events.jsonl`. */
export function createEventFile(dataDir: string): (event: object) => void {
  const append = createAppender(join(dataDir, EVENTS_FILE), EVENT_MAX_BYTES, EVENT_KEEP);
  return event => append(`${JSON.stringify(event)}\n`);
}
