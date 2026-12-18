// Bundles the worker and the CLI (ssh2 included) into dist/. Panels need no build.
import { build } from 'esbuild'

const common = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  legalComments: 'none',
  // ssh2's optional native helpers: absent, and ssh2 falls back to pure JS.
  external: ['cpu-features', '*.node', 'orca', 'orca/*'],
  // CommonJS deps (ssh2) call require() for Node built-ins and read __dirname at load time
  // (ssh2/lib/agent.js); give the ESM bundle real ones.
  banner: {
    js:
      "import { createRequire as __cr } from 'node:module'; import { fileURLToPath as __fu } from 'node:url'; import { dirname as __dn } from 'node:path';" +
      ' const require = __cr(import.meta.url); const __filename = __fu(import.meta.url); const __dirname = __dn(__filename);'
  },
  logLevel: 'warning'
}

await build({ ...common, entryPoints: ['src/worker/main.ts'], outfile: 'dist/worker.mjs' })
await build({ ...common, entryPoints: ['src/cli/opbs.ts'], outfile: 'dist/opbs.mjs', banner: { js: '#!/usr/bin/env node\n' + common.banner.js } })
// The dashboard runs in Orca's editor frame (a browser): Preact and our pure modules only.
await build({
  entryPoints: ['src/dashboard/main.tsx'],
  outfile: 'dist/dashboard.js',
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  jsx: 'automatic',
  jsxImportSource: 'preact',
  minify: true,
  legalComments: 'none',
  logLevel: 'warning'
})
// The stand-in for `orca` when the dashboard runs as a web page (src/worker/webdash.ts).
await build({
  entryPoints: ['src/web/shim.ts'],
  outfile: 'dist/webshim.js',
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  minify: true,
  legalComments: 'none',
  logLevel: 'warning'
})
console.log('built dist/worker.mjs, dist/opbs.mjs, dist/dashboard.js and dist/webshim.js')
