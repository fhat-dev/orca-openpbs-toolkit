// Regenerates the README screenshots in images/screenshots/ from the made-up cluster in
// src/panel/demo.ts (no real cluster, host or account is involved).
//
//   node scripts/screenshots.mjs dashboard   # the dashboard, in headless Chrome
//   node scripts/screenshots.mjs panel       # the sidebar panel, via `orca plugin shot --scenario`
//
// Panel shots draw inside Orca's window, so minimize Orca first (Orca refuses otherwise).
// Run `npm run build` first so dist/dashboard.js is current.
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const out = join(root, 'images/screenshots')
mkdirSync(out, { recursive: true })
const what = process.argv[2] ?? 'dashboard'

if (what === 'panel') {
  for (const s of ['jobs', 'cluster', 'facts', 'events', 'profiles']) {
    execFileSync('orca', ['plugin', 'shot', '.', '--scenario', s, '--width', '360', '--theme', 'dark', '--out', join(out, `panel-${s}.png`)], { cwd: root, stdio: 'inherit' })
  }
} else {
  const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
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
    for (const shot of shots) {
      const html = join(dir, `${shot.name}.html`)
      const press = `setTimeout(() => [...document.querySelectorAll('button,[role=tab]')].find((b) => b.textContent.trim().startsWith(${JSON.stringify(shot.press)}))?.click(), 800)`
      writeFileSync(html, `<!doctype html><html class="dark"><head><meta charset="utf-8"></head><body><script type="module" src="page.js"></script><script>${press}</script></body></html>`)
      execFileSync(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=2', `--window-size=1280,${shot.height}`, '--virtual-time-budget=4000', '--allow-file-access-from-files', `--screenshot=${join(out, `${shot.name}.png`)}`, `file://${html}`], { stdio: 'ignore' })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
console.log(`wrote ${what} screenshots to images/screenshots/`)
