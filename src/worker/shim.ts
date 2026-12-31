// The `opbs` launcher scripts. Pure, so it can be tested without Orca: which executables can run
// a script as Node, best first, and the text of the sh and cmd launchers that try them in turn.
import path from 'node:path'

export interface RuntimeInfo {
  execPath: string
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  /** process.versions.bun: Orca's own compiled runtime, which runs Orca and never a script. */
  bun?: string
}

/**
 * Executables that run `<exe> script.mjs` when ELECTRON_RUN_AS_NODE=1. Up to Orca 1.4.2xx the
 * worker ran in Electron (or Node), so its own executable did. Newer ones run plugins in a
 * compiled Bun runtime that takes no script; Orca's Electron executable, which Orca's own CLI
 * uses the same way, still does. It is found from the runtime's place in the app, or from the
 * CLI folder Orca names.
 */
export function scriptRuntimes(i: RuntimeInfo): string[] {
  if (!i.bun) return [i.execPath]
  const win = i.platform === 'win32'
  const mac = i.platform === 'darwin'
  const p = win ? path.win32 : path.posix
  const names = win ? ['Orca.exe'] : mac ? ['MacOS/Orca'] : ['orca-ide', 'orca']
  const resources: string[] = []
  const m = /^(.*[\\/]resources)[\\/]runtime[\\/]/i.exec(i.execPath)
  if (m) resources.push(m[1]!)
  if (i.env.ORCA_CLI_BIN_DIR) resources.push(p.dirname(i.env.ORCA_CLI_BIN_DIR))
  if (mac) resources.push('/Applications/Orca.app/Contents/Resources')
  return [...new Set(resources.flatMap((r) => names.map((n) => p.join(p.dirname(r), n))))]
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

export function shLauncher(cli: string, runtimes: string[]): string {
  return [
    '#!/bin/sh',
    '# Written by the OpenPBS Toolkit Orca plugin; rewritten each time it starts.',
    `CLI=${shq(cli)}`,
    ...runtimes.map((r) => `[ -x ${shq(r)} ] && ELECTRON_RUN_AS_NODE=1 exec ${shq(r)} "$CLI" "$@"`),
    'command -v node >/dev/null 2>&1 && exec node "$CLI" "$@"',
    'echo "opbs: found neither Orca\'s app nor node to run it; install Node 22 or newer" >&2',
    'exit 5',
    ''
  ].join('\n')
}

export function cmdLauncher(cli: string, runtimes: string[]): string {
  // `goto` rather than a parenthesised block: %* may itself contain parentheses.
  const out = ['@echo off', 'rem Written by the OpenPBS Toolkit Orca plugin.', 'setlocal', 'set ELECTRON_RUN_AS_NODE=1']
  runtimes.forEach((r, i) => out.push(`if not exist "${r}" goto next${i}`, `"${r}" "${cli}" %*`, 'exit /b %errorlevel%', `:next${i}`))
  out.push(`node "${cli}" %*`, 'exit /b %errorlevel%', '')
  return out.join('\r\n')
}
