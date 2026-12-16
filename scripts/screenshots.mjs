// Pictures of the plugin from made-up data (src/panel/demo.ts, scripts/chat-demo.html): no real
// cluster, host or account is involved. The README uses images/chat-demo.gif and
// images/dashboard.png; the rest go to images/screenshots/ (git-ignored), for store listings.
//
//   node scripts/screenshots.mjs dashboard   # the dashboard, in headless Chrome
//   node scripts/screenshots.mjs panel       # the sidebar panel, via `orca plugin shot --scenario`
//   node scripts/screenshots.mjs chat        # images/chat-demo.gif from scripts/chat-demo.html (needs ffmpeg)
//
// Panel shots draw inside Orca's window, so minimize Orca first (Orca refuses otherwise).
// Run `npm run build` first so dist/dashboard.js is current.
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const out = join(root, 'images/screenshots')
mkdirSync(out, { recursive: true })
const what = process.argv[2] ?? 'dashboard'

const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

if (what === 'chat') {
  // One PNG per step of the conversation, then a GIF that holds each for its own time.
  const page = join(root, 'scripts/chat-demo.html')
  const dom = execFileSync(CHROME, ['--headless=new', '--disable-gpu', '--virtual-time-budget=500', '--dump-dom', `file://${page}#step=0`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  const holds = JSON.parse(/<title>(.*?)<\/title>/s.exec(dom)[1])
  const dir = mkdtempSync(join(tmpdir(), 'opbs-chat-'))
  try {
    const list = []
    holds.forEach((ms, i) => {
      const png = join(dir, `${String(i).padStart(3, '0')}.png`)
      execFileSync(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=2', '--window-size=900,560', '--default-background-color=00000000', '--virtual-time-budget=500', `--screenshot=${png}`, `file://${page}#step=${i}`], { stdio: 'ignore' })
      list.push(`file '${png}'`, `duration ${ms / 1000}`)
    })
    list.push(list.at(-2)) // the concat demuxer drops the last duration otherwise
    writeFileSync(join(dir, 'frames.txt'), list.join('\n') + '\n')
    const gif = join(root, 'images/chat-demo.gif')
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', join(dir, 'frames.txt'), '-vf', 'scale=1350:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=full[p];[b][p]paletteuse=dither=none', '-loop', '0', gif], { stdio: 'inherit' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
} else if (what === 'panel') {
  for (const s of ['jobs', 'cluster', 'facts', 'events', 'profiles']) {
    execFileSync('orca', ['plugin', 'shot', '.', '--scenario', s, '--width', '360', '--theme', 'dark', '--out', join(out, `panel-${s}.png`)], { cwd: root, stdio: 'inherit' })
  }
} else {
  const dir = mkdtempSync(join(tmpdir(), 'opbs-shot-'))
  try {
    // A stand-in for the `orca` object Orca gives editor frames, answering from the demo data.
    const stub = `
      import { demoState, demoSnapshot } from './src/panel/demo.ts'
      const state = demoState()
      const store = new Map()
      const answers = {
        'state.get': () => state,
        'snapshot.get': () => demoSnapshot(),
        // No focused project: the dashboard opens on all of them.
        'orca.current': () => null,
        refresh: () => state,
        'log.tail': () => ({ source: 'none', path: null, text: '', jobId: '', state: null })
      }
      globalThis.orca = {
        plugin: { request: async (m) => answers[m]?.(), on: () => ({ dispose() {} }) },
        storage: { get: async (k) => store.get(k), set: async (k, v) => void store.set(k, v), onDidChange: () => ({ dispose() {} }) },
        document: { get: async () => ({ text: '' }) }
      }
    `
    await build({
      stdin: { contents: `${stub}\nawait import('./dist/dashboard.js')`, resolveDir: root, loader: 'ts' },
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      outfile: join(dir, 'page.js'),
      logLevel: 'warning'
    })
    // Each shot: the page, then a press on the button or tab with this text once it has drawn.
    const shots = [
      { name: 'dashboard-jobs', press: 'All', height: 470 },
      { name: 'dashboard-cluster', press: 'Cluster', height: 760 }
    ]
    // Orca passes a theme to editor frames as --orca-* tokens; this is Solarized dark, as in the chat.
    const theme = ':root{--orca-background:#002b36;--orca-foreground:#eee8d5;--orca-card:#073642;--orca-muted:#073642;--orca-muted-foreground:#839496;--orca-accent:#0e4a57;--orca-border:#0e4a57;--orca-input:#0e4a57;--orca-ring:#2aa198;--orca-primary:#2aa198;--orca-primary-foreground:#002b36;--orca-destructive:#dc322f}'
    for (const shot of shots) {
      const html = join(dir, `${shot.name}.html`)
      const press = `setTimeout(() => [...document.querySelectorAll('button,[role=tab]')].find((b) => b.textContent.trim().startsWith(${JSON.stringify(shot.press)}))?.click(), 800)`
      writeFileSync(html, `<!doctype html><html class="dark"><head><meta charset="utf-8"><style>${theme}</style></head><body><script type="module" src="page.js"></script><script>${press}</script></body></html>`)
      execFileSync(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=2', `--window-size=1280,${shot.height}`, '--virtual-time-budget=4000', '--allow-file-access-from-files', `--screenshot=${join(out, `${shot.name}.png`)}`, `file://${html}`], { stdio: 'ignore' })
    }
    copyFileSync(join(out, 'dashboard-jobs.png'), join(root, 'images/dashboard.png'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
console.log(what === 'chat' ? 'wrote images/chat-demo.gif' : `wrote ${what} screenshots to images/screenshots/${what === 'dashboard' ? ' and images/dashboard.png' : ''}`)
