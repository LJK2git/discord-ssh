import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFilePromise = promisify(execFile);

export const sshConfig = {
  host: process.env.SSH_HOST,
  user: process.env.SSH_USER || "root",
  port: process.env.SSH_PORT || "22",
  keyPath: process.env.SSH_KEY_PATH || "/root/.ssh/id_ed25519",
};

export const isRemote = Boolean(sshConfig.host);

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function shellPath(value: string): string {
  if (value === "~") return "~";
  if (value.startsWith("~/")) return `~/${shellQuote(value.slice(2))}`;
  return shellQuote(value);
}

export function sshArgs(): string[] {
  return [
    "-p",
    sshConfig.port,
    "-i",
    sshConfig.keyPath,
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "UserKnownHostsFile=/tmp/known_hosts",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "LogLevel=ERROR",
  ];
}

export async function remoteExec(command: string, cwd: string): Promise<string> {
  const remoteCommand = `export COLUMNS=128; cd ${shellPath(cwd)} && ${command}`;

  try {
    const { stdout, stderr } = await execFilePromise("ssh", [...sshArgs(), `${sshConfig.user}@${sshConfig.host}`, remoteCommand], {
      env: { ...process.env, COLUMNS: "128" },
    });
    return stdout + stderr;
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    if (err.stdout || err.stderr) return `${err.stdout ?? ""}${err.stderr ?? ""}`;
    return err.message ?? String(error);
  }
}

export async function remoteResolveDir(cwd: string, newCWD: string): Promise<{ ok: true; path: string } | { ok: false }> {
  const remoteCommand = `cd ${shellPath(cwd)} && cd ${shellPath(newCWD)} && pwd`;

  try {
    const { stdout } = await execFilePromise("ssh", [...sshArgs(), `${sshConfig.user}@${sshConfig.host}`, remoteCommand]);
    return { ok: true, path: stdout.trim() };
  } catch {
    return { ok: false };
  }
}
