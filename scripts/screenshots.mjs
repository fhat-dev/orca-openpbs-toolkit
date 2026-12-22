// Pictures of the plugin from made-up data (src/panel/demo.ts, scripts/chat-demo.html): no real
// cluster, host or account is involved. The README uses images/chat-demo.gif and
// images/dashboard.png; the Orca plugin directory uses images/store/ (the manifest's `cover`
// and `screenshots`); anything else goes to images/screenshots/ (git-ignored).
//
//   node scripts/screenshots.mjs dashboard   # images/dashboard.png, in headless Chrome
//   node scripts/screenshots.mjs store       # images/store/: cover and screenshots (Solarized light), from scripts/store/
//   node scripts/screenshots.mjs panel       # the sidebar panel in Orca's light theme, via `orca plugin shot --scenario`
//   node scripts/screenshots.mjs chat        # images/chat-demo.gif from scripts/chat-demo.html (needs ffmpeg)
//
// Panel shots draw inside Orca's window, so minimize Orca first (Orca refuses otherwise). The
// store's sidebar picture is made from them, so run `panel` before `store`.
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

// The live log the store's log screenshot shows (a made-up fine-tuning run).
const TRAIN_LOG = [
  '[opbs] 48231.pbs1 on gpu-n014: 4 GPUs, 64 CPUs, started 09:14',
  'loading llama-3-8b from /scratch/alice/models',
  'dataset: 1.2M examples, 3 epochs, 4800 steps',
  ...Array.from({ length: 22 }, (_, i) => {
    const loss = (1.86 - i * 0.0068 + ((i * 7) % 5) * 0.004).toFixed(3)
    return `epoch 1/3  step ${550 + i * 50}/4800  loss ${loss}  2.3${(i * 3) % 4} it/s`
  }),
  'eval   epoch 1  loss 1.712  ppl 5.54',
  'saved  /scratch/alice/llama-ft/ckpt-epoch1',
  ...Array.from({ length: 8 }, (_, i) => `epoch 2/3  step ${1650 + i * 50}/4800  loss ${(1.56 - i * 0.005).toFixed(3)}  2.33 it/s`)
].join('\n') + '\n'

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
    execFileSync('orca', ['plugin', 'shot', '.', '--scenario', s, '--width', '360', '--theme', 'light', '--out', join(out, `panel-${s}.png`)], { cwd: root, stdio: 'inherit' })
  }
} else {
  const dir = mkdtempSync(join(tmpdir(), 'opbs-shot-'))
  try {
    // A stand-in for the `orca` object Orca gives editor frames, answering from the demo data.
    const stub = `
      import { demoState, demoSnapshot } from './src/panel/demo.ts'
      const state = demoState()
      const store = new Map()
      const LOG = ${JSON.stringify(TRAIN_LOG)}
      const log = { source: 'live', path: '/scratch/alice/.opbs/live/48231.pbs1.log', size: LOG.length, text: '', jobId: '48231.pbs1', state: 'R' }
      const answers = {
        'state.get': () => state,
        'snapshot.get': () => demoSnapshot(),
        // No focused project: the dashboard opens on all of them.
        'orca.current': () => null,
        refresh: () => state,
        'log.tail': (p) => p.fromEnd ? { ...log, data: btoa(LOG), bytes: LOG.length } : { ...log, bytes: 0 }
      }
      globalThis.orca = {
        plugin: { request: async (m, p) => answers[m]?.(p ?? {}), on: () => ({ dispose() {} }) },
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
    // Each shot: the page, then presses (a button or tab whose text starts with `text`, or a
    // table row that contains `row`) once it has drawn; then a capture at width × height × scale.
    // The store's pictures are drawn in Solarized light, then framed by scripts/store/ (a headline
    // over an enlarged crop, as the directory's cards show them small).
    const store = join(root, 'images/store')
    mkdirSync(store, { recursive: true })
    const light = true // every picture is Solarized light now; the dark tokens stay for a dark variant
    const shots = what === 'store'
      ? [
          { file: join(dir, 'log.png'), press: [{ text: 'All' }, { row: 'llama-ft-lr3e-5' }], width: 1180, height: 760, scale: 2 },
          { file: join(dir, 'cluster.png'), press: [{ text: 'Cluster' }], width: 1180, height: 760, scale: 2 }
        ]
      : [{ file: join(root, 'images/dashboard.png'), press: [{ text: 'All' }], width: 1280, height: 470, scale: 2 }]
    // Orca passes a theme to editor frames as --orca-* tokens and a `dark` class; these are
    // Solarized light (every picture, as the chat demo) and dark.
    const theme = light
      ? ':root{--orca-background:#fcfbf7;--orca-foreground:#073642;--orca-card:#ffffff;--orca-muted:#f4f2ec;--orca-muted-foreground:#657b83;--orca-accent:#f1efe9;--orca-border:#e7e4dc;--orca-input:#dcd8ce;--orca-ring:#2aa198;--orca-primary:#1f8a82;--orca-primary-foreground:#fcfbf7;--orca-destructive:#dc322f}'
      : ':root{--orca-background:#002b36;--orca-foreground:#eee8d5;--orca-card:#073642;--orca-muted:#073642;--orca-muted-foreground:#839496;--orca-accent:#0e4a57;--orca-border:#0e4a57;--orca-input:#0e4a57;--orca-ring:#2aa198;--orca-primary:#2aa198;--orca-primary-foreground:#002b36;--orca-destructive:#dc322f}'
    for (const [i, shot] of shots.entries()) {
      const html = join(dir, `shot${i}.html`)
      const press = `
        const steps = ${JSON.stringify(shot.press)}
        const find = (s) => s.row
          ? [...document.querySelectorAll('tr')].find((r) => r.textContent.includes(s.row))
          : [...document.querySelectorAll('button,[role=tab]')].find((b) => b.textContent.trim().startsWith(s.text))
        steps.forEach((s, i) => setTimeout(() => find(s)?.click(), 800 + i * 500))`
      writeFileSync(html, `<!doctype html><html${light ? '' : ' class="dark"'}><head><meta charset="utf-8"><style>${theme}</style></head><body><script type="module" src="page.js"></script><script>${press}</script></body></html>`)
      execFileSync(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', `--force-device-scale-factor=${shot.scale}`, `--window-size=${shot.width},${shot.height}`, '--virtual-time-budget=5000', '--allow-file-access-from-files', `--screenshot=${shot.file}`, `file://${html}`], { stdio: 'ignore' })
    }
    if (what === 'store') {
      // The framed pictures, 1600 × 1000: the cover is drawn whole; each screenshot is a headline
      // and a line over one capture. The sidebar's come from `panel` (Orca's light theme).
      const frame = (title, line, body) =>
        `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="file://${join(root, 'scripts/store/frame.css')}"></head><body><h1>${title}</h1><p>${line}</p>${body}</body></html>`
      const img = (f, cls = 'shot') => `<div class="${cls}"><img src="file://${f}"></div>`
      const pages = [
        { file: 'cover.png', src: join(root, 'scripts/store/cover.html') },
        { file: 'log.png', html: frame('Every job, with a live log', 'State, resources and walltime for each job, and the log of the one you pick, as it is written.', img(join(dir, 'log.png'))) },
        { file: 'cluster.png', html: frame('Where a job will land', 'Free GPUs and CPUs per node pool, queue limits and backlog, and reservations.', img(join(dir, 'cluster.png'))) },
        { file: 'sidebar.png', html: frame('The sidebar keeps watch', 'Your jobs, the cluster’s rules and job events, beside your code.', `<div class="row">${['jobs', 'facts', 'events'].map((v) => img(join(out, `panel-${v}.png`), 'panel')).join('')}</div>`) }
      ]
      for (const pg of pages) {
        let src = pg.src
        if (!src) writeFileSync((src = join(dir, pg.file.replace('.png', '.html'))), pg.html)
        execFileSync(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=2', '--window-size=800,500', '--allow-file-access-from-files', `--screenshot=${join(store, pg.file)}`, `file://${src}`], { stdio: 'ignore' })
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
console.log({ chat: 'wrote images/chat-demo.gif', panel: 'wrote images/screenshots/panel-*.png', store: 'wrote images/store/' }[what] ?? 'wrote images/dashboard.png')
