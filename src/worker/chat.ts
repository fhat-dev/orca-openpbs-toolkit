// Reaching agents through Orca's own CLI.
//
// A chat-view agent has no terminal to type into, and the plugin API has no call that posts
// to a chat or says what kind of agent an Orca session is. Orca's CLI does both:
// `orca agent send --id orca_session_id:<id> --text <text>` queues a message behind the
// agent's current turn, as a person's message would, and `orca agent show` says whether a
// session is a chat or a terminal agent, and which pane it is in. The access is outside the
// plugin's declared capabilities, which is why the README says so; replace it with host calls
// once Orca offers them.

import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * - `sent`: Orca accepted the message.
 * - `failed`: it did not, and nothing was sent (the CLI said so); safe to retry.
 * - `gone`: Orca has no such session (closed, or on another host); retrying cannot help.
 * - `not-chat`: the session is a terminal agent, which `agent send` refuses; type it instead.
 * - `uncertain`: no usable answer (timeout, crash): it may have been sent; never resend.
 */
export type ChatSendResult = { status: 'sent' } | { status: 'failed' | 'gone' | 'not-chat' | 'uncertain'; message: string }

/** What Orca says an Orca session is. `gone`: Orca does not know it. */
export type SessionInfo = { kind: 'chat' | 'terminal' | 'gone'; paneKey?: string; /** Every pane Orca lists for the session (it can have more than one). */ paneKeys?: string[] }

/** Where Orca's CLI is: `ORCA_CLI_BIN_DIR`, then the usual install places, else null. */
export function findOrcaCli(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = existsSync,
  home: string = homedir()
): string | null {
  // A native executable first: a .cmd needs cmd.exe, which re-parses its arguments.
  const names = platform === 'win32' ? ['orca.exe', 'orca.cmd'] : ['orca']
  const dirs: string[] = []
  if (env.ORCA_CLI_BIN_DIR) dirs.push(env.ORCA_CLI_BIN_DIR)
  if (platform === 'darwin') dirs.push('/Applications/Orca.app/Contents/Resources/bin', join(home, 'Applications/Orca.app/Contents/Resources/bin'))
  else if (platform === 'win32') {
    if (env.LOCALAPPDATA) dirs.push(join(env.LOCALAPPDATA, 'Programs', 'Orca', 'resources', 'bin'))
    if (env.ProgramFiles) dirs.push(join(env.ProgramFiles, 'Orca', 'resources', 'bin'))
  } else dirs.push('/opt/Orca/resources/bin', '/usr/lib/orca/resources/bin', join(home, '.local/share/orca/bin'))
  for (const d of dirs) for (const n of names) if (exists(join(d, n))) return join(d, n)
  return null
}

/** An Orca session id as the toolkit records it: refuse anything that could be read as a flag or path. */
export function validSessionId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)
}

/**
 * Arguments for `orca agent send`. The text is a flag value, never a positional, and
 * `--environment local` keeps it on this machine's Orca whatever the worker's environment says.
 */
export function chatSendArgs(sessionId: string, text: string): string[] {
  return ['agent', 'send', '--environment', 'local', '--id', `orca_session_id:${sessionId}`, '--text', text, '--json']
}

export function sessionShowArgs(sessionId: string): string[] {
  return ['agent', 'show', '--environment', 'local', '--id', `orca_session_id:${sessionId}`, '--json']
}

type CliJson = {
  ok?: boolean
  result?: { status?: string; kind?: string; places?: { kind?: string; paneKey?: string }[] }
  error?: { code?: string; message?: string } | string
  message?: string
}

function parse(stdout: string): CliJson | null {
  try {
    const r = JSON.parse(stdout) as unknown
    return r && typeof r === 'object' ? (r as CliJson) : null
  } catch {
    return null
  }
}

const errCode = (r: CliJson | null) => (r && typeof r.error === 'object' ? r.error?.code : undefined)
const errMessage = (r: CliJson | null, fallback: string) => String((typeof r?.error === 'string' ? r.error : r?.error?.message) ?? r?.message ?? fallback).slice(0, 300)

/** Error codes the CLI itself marks as "the message may have been taken" (a request ID may follow). */
const MAYBE_ADMITTED = new Set(['runtime_timeout', 'runtime_unavailable', 'operation_unknown'])

/**
 * Read `orca agent send --json`. Only an explicit answer counts: `accepted` is sent, an explicit
 * refusal is failed (or gone / not-chat). Anything else (a timeout the CLI reports as possibly
 * admitted, output we do not understand, no output, a process that did not finish) is
 * `uncertain`, and an uncertain message is never sent again: a lost event is better than a
 * duplicate one. `ran` is false when the process did not finish normally.
 */
export function parseChatSend(stdout: string, stderr = '', ran = true): ChatSendResult {
  const r = parse(stdout)
  if (r?.ok && r.result?.status === 'accepted') return { status: 'sent' }
  if (r && r.ok === false) {
    const code = errCode(r)
    const message = errMessage(r, 'refused')
    if (code && MAYBE_ADMITTED.has(code)) return { status: 'uncertain', message: `${code}: ${message}` }
    if (code === 'agent_unknown') return { status: 'gone', message }
    if (code === 'agent_terminal_unsupported' || /terminal agents? (are|is) refused|not a chat/i.test(message)) return { status: 'not-chat', message }
    // A structured refusal with no code may be anything; only a coded one is known not admitted.
    if (code) return { status: 'failed', message }
  }
  const why = r ? `unexpected answer: ${stdout.trim()}` : stderr.trim() || stdout.trim() || (ran ? 'no output' : 'did not finish')
  return { status: 'uncertain', message: why.slice(0, 300) }
}

/** Read `orca agent show --json`; null when Orca could not be asked. */
export function parseSessionShow(stdout: string): SessionInfo | null {
  const r = parse(stdout)
  if (!r) return null
  if (r.ok === false) return errCode(r) === 'agent_unknown' ? { kind: 'gone' } : null
  const kind = r.result?.kind
  if (kind !== 'chat' && kind !== 'terminal') return null
  const keys = [...new Set((r.result?.places ?? []).filter((p) => !p.kind || p.kind === kind).map((p) => p.paneKey).filter((k): k is string => typeof k === 'string' && !!k))]
  return { kind, ...(keys.length ? { paneKey: keys[0], paneKeys: keys } : {}) }
}

/** cmd.exe re-reads a .cmd's command line; these would be expanded or split even inside quotes. */
const CMD_UNSAFE = /[%!"^\r\n]/

/** The worker's environment minus anything that would point the CLI at another Orca. */
function localEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.ORCA_ENVIRONMENT
  delete env.ORCA_PAIRING_CODE
  return env
}

interface RunResult {
  stdout: string
  stderr: string
  /** False when the process was killed, crashed, or never started. */
  ran: boolean
  /** Ran and exited 0. */
  exitOk: boolean
  /** The launcher itself could not be started (missing, not executable). */
  launchFailed: boolean
  error?: string
}

export function runOrca(cli: string, args: string[], timeoutMs: number): Promise<RunResult> {
  const viaCmd = /\.cmd$/i.test(cli)
  if (viaCmd && [cli, ...args].some((a) => CMD_UNSAFE.test(a))) {
    return Promise.resolve({ stdout: '', stderr: '', ran: false, exitOk: false, launchFailed: true, error: `refusing to run ${cli} through cmd.exe with characters it would expand` })
  }
  const q = (a: string) => `"${a}"`
  return new Promise((resolve) => {
    execFile(viaCmd ? q(cli) : cli, viaCmd ? args.map(q) : args, { timeout: timeoutMs, windowsHide: true, shell: viaCmd, maxBuffer: 1 << 20, env: localEnv() }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; code?: number | string }) | null
      const launchFailed = !!e && (e.code === 'ENOENT' || e.code === 'EACCES' || e.code === 'EPERM')
      // An exit code (number) means the process ran to its end; a signal or kill means it did not.
      const ran = !e || (typeof e.code === 'number' && !e.killed && !e.signal)
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), ran: ran && !launchFailed, exitOk: !e, launchFailed, error: e?.message })
    })
  })
}

/** Longer than the CLI's own 60 s request timeout, so it answers before we give up on it. */
export const SEND_TIMEOUT_MS = 90_000

/** Post one message to a chat-view agent. Resolves, never rejects. */
export async function sendToChat(cli: string, sessionId: string, text: string, timeoutMs = SEND_TIMEOUT_MS): Promise<ChatSendResult & { launchFailed?: boolean }> {
  if (!validSessionId(sessionId)) return { status: 'gone', message: `not a session id: ${sessionId.slice(0, 40)}` }
  const r = await runOrca(cli, chatSendArgs(sessionId, text), timeoutMs)
  if (r.launchFailed) return { status: 'failed', message: r.error ?? 'could not start the Orca CLI', launchFailed: true }
  return parseChatSend(r.stdout, r.stderr || r.error || '', r.ran)
}

/** Ask Orca what an Orca session is. Null when it could not be asked. */
export async function describeSession(cli: string, sessionId: string, timeoutMs = 20_000): Promise<SessionInfo | null> {
  if (!validSessionId(sessionId)) return { kind: 'gone' }
  const r = await runOrca(cli, sessionShowArgs(sessionId), timeoutMs)
  return r.launchFailed ? null : parseSessionShow(r.stdout)
}

/** Can this launcher post to chats? It must be executable and know `agent send`. */
export async function checkChatCli(cli: string | null): Promise<{ ok: boolean; message: string }> {
  if (!cli) return { ok: false, message: "Orca's CLI was not found (set ORCA_CLI_BIN_DIR)" }
  try {
    accessSync(cli, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
  } catch {
    return { ok: false, message: `${cli} is missing or not executable` }
  }
  const r = await runOrca(cli, ['agent', 'send', '--help'], 15_000)
  // The launcher knows the command; whether the running Orca does shows at the first send.
  return r.exitOk ? { ok: true, message: cli } : { ok: false, message: `${cli} does not support \`agent send\` (${(r.error ?? r.stderr).trim().slice(0, 120)})` }
}
