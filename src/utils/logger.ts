import { invoke } from "@tauri-apps/api/core";

// App log: messages go to the dev console and, in the desktop app, to the log
// file written by Rust (`<app log dir>/curses.log`, see src-tauri/src/services/logger.rs).
// Open it from Speech to text > "Open log folder".
//
// installGlobalLogging() also sends uncaught errors and every console.warn /
// console.error to the file, so existing warnings are kept too.

type Level = "debug" | "info" | "warn" | "error";

const original = {
  debug: console.debug.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
};

// a runaway loop of warnings mustn't flood the disk
const MAX_LINES_PER_MINUTE = 300;
let windowStart = 0;
let linesInWindow = 0;
let droppedLines = 0;

function format(value: unknown): string {
  if (value instanceof Error)
    return value.stack && !value.stack.startsWith(value.message) ? `${value.message}\n${value.stack}` : (value.stack ?? value.message);
  if (typeof value === "string")
    return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function toFile(level: Level, source: string, args: unknown[]) {
  if (!(window as any).__TAURI_INTERNALS__)
    return;
  const now = Date.now();
  if (now - windowStart > 60_000) {
    if (droppedLines)
      invoke("plugin:logger|write", { level: "warn", source: "logger", message: `${droppedLines} log lines dropped (too many)` }).catch(() => {});
    windowStart = now;
    linesInWindow = 0;
    droppedLines = 0;
  }
  if (++linesInWindow > MAX_LINES_PER_MINUTE) {
    droppedLines++;
    return;
  }
  invoke("plugin:logger|write", { level, source, message: args.map(format).join(" ") }).catch(() => {});
}

function write(level: Level, source: string, args: unknown[]) {
  original[level](`[${source}]`, ...args);
  toFile(level, source, args);
}

/** Logger for one part of the app: `const log = createLogger("whisper")`. */
export function createLogger(source: string) {
  return {
    debug: (...args: unknown[]) => original.debug(`[${source}]`, ...args), // console only
    info: (...args: unknown[]) => write("info", source, args),
    warn: (...args: unknown[]) => write("warn", source, args),
    error: (...args: unknown[]) => write("error", source, args),
  };
}

let installed = false;

/** Sends uncaught errors and console warnings/errors to the log file. Call once at startup. */
export function installGlobalLogging() {
  if (installed)
    return;
  installed = true;
  console.warn = (...args: unknown[]) => {
    original.warn(...args);
    toFile("warn", "console", args);
  };
  console.error = (...args: unknown[]) => {
    original.error(...args);
    toFile("error", "console", args);
  };
  window.addEventListener("error", (e) => toFile("error", "uncaught", [e.error ?? e.message]));
  window.addEventListener("unhandledrejection", (e) => toFile("error", "unhandled promise", [e.reason]));
  toFile("info", "app", [`frontend started: ${navigator.userAgent}`]);
}

/** Opens the folder with curses.log in Finder / Explorer. */
export function openLogFolder() {
  return invoke("plugin:logger|open_folder");
}
