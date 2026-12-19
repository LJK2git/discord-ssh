import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { isRemote, shellPath, sshArgs, sshConfig } from "@/utils/remote";
import { TerminalScreen } from "@/utils/terminalScreen";

const SESSION_COLS = 100;
const SESSION_ROWS = 44;
const IDLE_FLUSH_MS = 600;
const MAX_FLUSH_MS = 2500;

const KEY_MAP: Record<string, string> = {
  enter: "\r",
  return: "\r",
  cr: "\r",
  tab: "\t",
  esc: "\x1b",
  escape: "\x1b",
  space: " ",
  backspace: "\x7f",
  bs: "\x7f",
  delete: "\x1b[3~",
  del: "\x1b[3~",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  home: "\x1b[H",
  end: "\x1b[F",
  pageup: "\x1b[5~",
  pgup: "\x1b[5~",
  pagedown: "\x1b[6~",
  pgdn: "\x1b[6~",
};

export interface SessionExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface SessionCallbacks {
  onUpdate: (snapshot: string) => void;
  onExit: (info: SessionExitInfo) => void;
}

export function mapSessionKeys(input: string): { sequence: string; unknown: string[] } {
  const tokens = input.split(/\s+/).filter(Boolean);
  let sequence = "";
  const unknown: string[] = [];

  for (const raw of tokens) {
    const token = raw.toLowerCase();
    const mapped = KEY_MAP[token];
    if (mapped !== undefined) {
      sequence += mapped;
    } else if (/^ctrl\+[a-z]$/.test(token)) {
      sequence += String.fromCharCode(token.charCodeAt(token.length - 1) - 96);
    } else if ([...raw].length === 1) {
      sequence += raw;
    } else {
      unknown.push(raw);
    }
  }

  return { sequence, unknown };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function spawnSessionProcess(cwd: string): ChildProcessWithoutNullStreams {
  const env = {
    ...process.env,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    COLUMNS: String(SESSION_COLS),
    LINES: String(SESSION_ROWS),
  };

  if (isRemote && sshConfig.host) {
    const remoteCommand = `stty cols ${SESSION_COLS} rows ${SESSION_ROWS} 2>/dev/null; cd ${shellPath(cwd)} && exec "\${SHELL:-/bin/bash}" -l`;
    return spawn("ssh", ["-tt", ...sshArgs(), `${sshConfig.user}@${sshConfig.host}`, remoteCommand], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
  }

  const shell = process.env.SHELL || "/bin/bash";
  const inner = `stty cols ${SESSION_COLS} rows ${SESSION_ROWS} 2>/dev/null; cd ${shellQuote(cwd)} && exec ${shellQuote(shell)} -l`;
  return spawn("script", ["-qfc", inner, "/dev/null"], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  }) as ChildProcessWithoutNullStreams;
}

export class InteractiveSession {
  readonly cwd: string;
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly screen = new TerminalScreen(SESSION_COLS, SESSION_ROWS);
  private readonly decoder = new StringDecoder("utf8");
  private readonly callbacks: SessionCallbacks;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private maxTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private stopping = false;

  constructor(cwd: string, callbacks: SessionCallbacks) {
    this.cwd = cwd;
    this.callbacks = callbacks;
    this.proc = spawnSessionProcess(cwd);

    this.proc.stdout.on("data", (chunk: Buffer) => this.ingest(chunk));
    this.proc.stderr.on("data", (chunk: Buffer) => this.ingest(chunk));
    this.proc.stdin.on("error", () => {});
    this.proc.on("error", (error) => {
      this.ingest(Buffer.from(`\r\n[discord-ssh] session error: ${error.message}\r\n`));
      this.finish(null, null);
    });
    this.proc.on("close", (code, signal) => this.finish(code, signal));
  }

  sendLine(text: string): boolean {
    if (this.closed || this.stopping) return false;
    const line = text.replace(/\r?\n/g, " ");
    this.proc.stdin.write(`${line}\r`);
    return true;
  }

  sendKeys(input: string): { ok: boolean; unknown: string[] } {
    const { sequence, unknown } = mapSessionKeys(input);
    if (this.closed || this.stopping) return { ok: false, unknown };
    if (sequence) this.proc.stdin.write(sequence);
    return { ok: unknown.length === 0 && sequence.length > 0, unknown };
  }

  refresh(): void {
    if (this.closed) return;
    this.emit();
  }

  stop(): void {
    if (this.closed || this.stopping) return;
    this.stopping = true;
    try {
      this.proc.stdin.write("exit\r");
      this.proc.stdin.end();
    } catch {
      // Ignore stdin errors while shutting down.
    }
    const proc = this.proc;
    const timer = setTimeout(() => {
      if (!this.closed) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Ignore kill errors while shutting down.
        }
      }
    }, 1500);
    timer.unref();
  }

  private ingest(chunk: Buffer): void {
    if (this.closed) return;
    const text = this.decoder.write(chunk);
    if (!text) return;
    this.screen.write(text);
    this.scheduleEmit();
  }

  private scheduleEmit(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.emit();
    }, IDLE_FLUSH_MS);

    if (!this.maxTimer) {
      this.maxTimer = setTimeout(() => {
        this.maxTimer = null;
        this.emit();
      }, MAX_FLUSH_MS);
    }
  }

  private emit(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.maxTimer) {
      clearTimeout(this.maxTimer);
      this.maxTimer = null;
    }
    this.callbacks.onUpdate(this.screen.snapshot());
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.closed) return;
    this.closed = true;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.maxTimer) {
      clearTimeout(this.maxTimer);
      this.maxTimer = null;
    }
    const remaining = this.decoder.end();
    if (remaining) this.screen.write(remaining);
    if (activeSession === this) activeSession = null;
    this.callbacks.onUpdate(this.screen.snapshot());
    this.callbacks.onExit({ code, signal });
  }
}

let activeSession: InteractiveSession | null = null;

export function getActiveSession(): InteractiveSession | null {
  return activeSession;
}

export function startSession(cwd: string, callbacks: SessionCallbacks): InteractiveSession {
  if (activeSession) throw new Error("An interactive session is already running.");
  activeSession = new InteractiveSession(cwd, callbacks);
  return activeSession;
}
