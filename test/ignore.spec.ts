// What a push leaves out: gitignore's rules for .opbsignore, rsync's for .aspireignore.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_IGNORE, parseIgnore } from '../src/core/ignore.ts'

const check = (text: string, syntax: 'gitignore' | 'rsync', out: string[], kept: string[]) => {
  const r = parseIgnore(text, syntax)
  const is = (p: string) => r.ignores(p.replace(/\/$/, ''), p.endsWith('/'))
  for (const p of out) assert.ok(is(p), `${p} should be ignored by ${JSON.stringify(text)}`)
  for (const p of kept) assert.ok(!is(p), `${p} should be sent under ${JSON.stringify(text)}`)
}

test('gitignore syntax', () => {
  check('*.pyc\n# note\n\nbuild/\n/top\ndocs/*.pdf', 'gitignore', ['a.pyc', 'x/y/a.pyc', 'build/', 'x/build/', 'top', 'docs/a.pdf'], ['a.py', 'build', 'x/top', 'x/docs/a.pdf', 'docs/x/a.pdf', '# note'])
  check('**/cache\na/**/z\nlog/**', 'gitignore', ['cache', 'x/y/cache', 'a/z', 'a/b/c/z', 'log/x'], ['log/', 'xa/z'])
  check('*.sif\n!keep.sif', 'gitignore', ['a.sif'], ['keep.sif', 'x/keep.sif'])
  check('f[0-9].t?t\n[!a]b\n\\#x\nspace\\ ', 'gitignore', ['f1.txt', 'cb', '#x', 'space '], ['fx.txt', 'ab', 'f1.tt'])
  check('a+b(1).txt', 'gitignore', ['a+b(1).txt'], ['aab1.txt'])
})

test('rsync syntax: an inner slash floats, and the first match decides', () => {
  check('tmp/ray_*\n__pycache__/\n*.py[cod]', 'rsync', ['tmp/ray_1', 'x/tmp/ray_2', 'a/__pycache__/', 'm.pyo'], ['tmp/x', 'm.py'])
  check('+ keep.log\n- *.log', 'rsync', ['a.log'], ['keep.log'])
})

test('history and the toolkit\'s own folder never go; the built-in list covers the usual junk', () => {
  check('!.git\n!.opbs', 'gitignore', ['.git/', 'sub/.git', '.opbs/'], ['.gitignore'])
  check(DEFAULT_IGNORE, 'gitignore', ['.venv/', 'a/node_modules/', 'results/', 'x.pyc'], ['src/env.py', 'model.sif', '.env', '.python-version'])
})
