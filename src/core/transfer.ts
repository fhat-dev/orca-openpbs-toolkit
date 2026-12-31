// Sending a project folder to the cluster: what is in it, and the small commands the cluster
// runs to receive it. No connection here (src/worker/push.ts drives one).
//
// A file counts as unchanged when its size and modification time (whole seconds) match, as in
// rsync. Cluster side: sh, tar, and perl without modules (RHEL packages even File::Find apart).
import { createHash } from 'node:crypto'
import { open, readFile, readdir, lstat, readlink } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { DEFAULT_IGNORE, parseIgnore, type IgnoreRules } from './ignore.ts'

export interface Entry {
  /** Relative, `/`-separated. */
  path: string
  type: 'file' | 'dir' | 'link'
  size: number
  /** Whole seconds, as the cluster will hold it. */
  mtime: number
  /** As read, to notice a change while sending. */
  mtimeMs: number
  mode: number
  /** Changed moments ago: always sent (see scanProject). */
  recent?: boolean
  target?: string
}

export interface Scan {
  root: string
  /** Folders before what they contain. */
  entries: Entry[]
  files: number
  bytes: number
  /** Which rules applied: a file name, or `built-in list`. */
  ignoreFrom: string
  warnings: string[]
}

export async function loadIgnore(root: string): Promise<{ rules: IgnoreRules; from: string }> {
  for (const [name, syntax] of [['.opbsignore', 'gitignore'], ['.aspireignore', 'rsync']] as const) {
    let text: string
    try {
      text = await readFile(join(root, name), 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw err
    }
    return { rules: parseIgnore(text, syntax), from: name }
  }
  return { rules: parseIgnore(DEFAULT_IGNORE), from: 'built-in list' }
}

/** Names that usually hold credentials: sent (a job may need them) but always named. */
const SENSITIVE = /^(\.env(\..+)?|\.netrc|\.pypirc|id_(rsa|dsa|ecdsa|ed25519)|.*\.(pem|p12|pfx)|credentials\.json)$/i

export async function scanProject(root: string, now = Date.now()): Promise<Scan> {
  const { rules, from } = await loadIgnore(root)
  const entries: Entry[] = []
  const warnings: string[] = []
  const sensitive: string[] = []
  let files = 0
  let bytes = 0
  const walk = async (rel: string): Promise<void> => {
    const names = (await readdir(join(root, rel))).sort()
    for (const name of names) {
      const path = rel ? `${rel}/${name}` : name
      const full = join(root, path)
      let st = await lstat(full)
      if (rules.ignores(path, st.isDirectory())) continue
      if (/[\u0000\ufffd]/.test(name)) throw new Error(`cannot send ${JSON.stringify(path)}: its name is not valid UTF-8; rename it or ignore it`)
      // Changed so recently that another edit could fall in the same second and look the same:
      // sent whatever the cluster has, and held a second older there, so the next push sends it
      // once more. A large file is worth a short wait instead: an image pushed right after its
      // build would otherwise be uploaded twice.
      let recent = st.mtimeMs > now - 2000 ? 1 : 0
      if (recent && st.isFile() && st.size >= LARGE) {
        await new Promise((r) => setTimeout(r, Math.min(2100, Math.max(0, st.mtimeMs + 2100 - Date.now()))))
        st = await lstat(full)
        recent = st.mtimeMs > Date.now() - 2000 ? 1 : 0
      }
      const mode = process.platform === 'win32' ? (st.isDirectory() ? 0o755 : 0o644) : st.mode & 0o777
      const base = { path, mtime: Math.max(0, Math.floor(st.mtimeMs / 1000) - recent), mtimeMs: st.mtimeMs, mode, ...(recent ? { recent: true } : {}) }
      if (st.isDirectory()) {
        entries.push({ ...base, type: 'dir', size: 0 })
        await walk(path)
      } else if (st.isSymbolicLink()) {
        const target = (await readlink(full)).replace(/\\/g, '/')
        const lands = posix.normalize(posix.join(posix.dirname(path), target))
        if (posix.isAbsolute(target) || /^[A-Za-z]:/.test(target) || lands === '..' || lands.startsWith('../')) warnings.push(`${path} links outside the project (${target}); only the link is sent, so it may point nowhere on the cluster`)
        entries.push({ ...base, type: 'link', size: 0, target })
      } else if (st.isFile()) {
        entries.push({ ...base, type: 'file', size: st.size })
        files++
        bytes += st.size
        if (SENSITIVE.test(name)) sensitive.push(path)
      } else warnings.push(`${path} is not a regular file; not sent`)
    }
  }
  await walk('')
  if (sensitive.length) warnings.push(`may hold credentials and will be copied to the cluster: ${sensitive.slice(0, 5).join(', ')}${sensitive.length > 5 ? ` and ${sensitive.length - 5} more` : ''} (add to .opbsignore to keep them here)`)
  return { root, entries, files, bytes, ignoreFrom: from, warnings }
}

/** Same project contents, same digest. */
export function scanDigest(s: Pick<Scan, 'entries'>): string {
  const h = createHash('sha256')
  for (const e of s.entries) if (e.type !== 'dir') h.update(`${e.type}\0${e.path}\0${e.size}\0${e.mtimeMs}\0${e.mode}\0${e.target ?? ''}\0`)
  return h.digest('hex')
}

export class ChangedWhileSending extends Error {
  constructor(path: string) {
    super(`${path} changed while it was being sent; nothing half-sent was put in place. Push again.`)
  }
}

// ---------------------------------------------------------------- tar

function header(name: string, o: { mode: number; size: number; mtime: number; type: string; link?: string }): Buffer {
  const b = Buffer.alloc(512)
  const oct = (v: number, at: number, len: number) => b.write(v.toString(8).padStart(len - 1, '0') + '\0', at, 'latin1')
  b.write(name, 0, 100, 'utf8')
  oct(o.mode, 100, 8)
  oct(0, 108, 8)
  oct(0, 116, 8)
  oct(o.size, 124, 12)
  oct(o.mtime, 136, 12)
  b.fill(0x20, 148, 156)
  b.write(o.type, 156, 'latin1')
  if (o.link) b.write(o.link, 157, 100, 'utf8')
  b.write('ustar\x0000', 257, 'latin1')
  let sum = 0
  for (const x of b) sum += x
  b.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'latin1')
  return b
}

const pad = (n: number) => Buffer.alloc((512 - (n % 512)) % 512)

function paxRecord(key: string, value: string): Buffer {
  const body = Buffer.byteLength(` ${key}=${value}\n`)
  let len = body + String(body).length
  if (String(len).length !== String(body).length) len = body + String(len).length
  return Buffer.from(`${len} ${key}=${value}\n`)
}

/** One entry's header blocks: plain ustar, with a pax header when a name is long or not ASCII. */
export function tarHeader(e: Entry): Buffer {
  const plain = (s: string) => s.length <= 99 && /^[\x20-\x7e]*$/.test(s)
  // `./` keeps a name such as `-x` or `@y` from being read as anything else.
  const name = `./${e.path}`
  const pax: Buffer[] = []
  if (!plain(name)) pax.push(paxRecord('path', name))
  if (e.target !== undefined && !plain(e.target)) pax.push(paxRecord('linkpath', e.target))
  const own = header(plain(name) ? name : 'pax', { mode: e.mode, size: e.size, mtime: e.mtime, type: e.type === 'link' ? '2' : '0', link: e.target === undefined ? undefined : plain(e.target) ? e.target : 'pax' })
  if (!pax.length) return own
  const body = Buffer.concat(pax)
  return Buffer.concat([header('pax', { mode: 0o644, size: body.length, mtime: e.mtime, type: 'x' }), body, pad(body.length), own])
}

/** The given files and links as a tar stream; each file is checked against the scan as it is read. */
export async function* tarStream(root: string, entries: Entry[]): AsyncGenerator<Buffer> {
  for (const e of entries) {
    if (e.type === 'link') {
      yield tarHeader(e)
      continue
    }
    const f = await open(join(root, e.path), 'r')
    let data: Buffer
    try {
      data = await f.readFile()
      const st = await f.stat()
      if (data.length !== e.size || st.mtimeMs !== e.mtimeMs) throw new ChangedWhileSending(e.path)
    } finally {
      await f.close()
    }
    yield tarHeader(e)
    if (data.length) yield data
    const p = pad(e.size)
    if (p.length) yield p
  }
  yield Buffer.alloc(1024)
}

/** A file's bytes from `offset` on, hashing the whole file (the part before `offset` too). */
export async function* fileStream(root: string, e: Entry, offset: number, done: (sha256: string) => void): AsyncGenerator<Buffer> {
  const h = createHash('sha256')
  const f = await open(join(root, e.path), 'r')
  try {
    let at = 0
    while (at < e.size) {
      const { bytesRead, buffer } = await f.read(Buffer.allocUnsafe(Math.min(1 << 18, e.size - at)), 0, undefined, at)
      if (!bytesRead) break
      const chunk = buffer.subarray(0, bytesRead)
      h.update(chunk)
      const skip = Math.max(0, offset - at)
      at += bytesRead
      if (skip < bytesRead) yield chunk.subarray(skip)
    }
    const st = await f.stat()
    if (at !== e.size || st.size !== e.size || st.mtimeMs !== e.mtimeMs) throw new ChangedWhileSending(e.path)
  } finally {
    await f.close()
  }
  done(h.digest('hex'))
}

// ---------------------------------------------------------------- cluster side

/**
 * match BASE NEW MODE: reads `D path` and `F size mtime mode path` records (NUL-ended), makes the
 * folders, and prints the record number of every file BASE already has. With NEW, those files are
 * put there too: hard links, or copies when MODE is `copy`.
 * commit STAGE DEST: moves each path read from STAGE into DEST, replacing whole files at once.
 * place PART DEST MODE MTIME: the same for one large file.
 */
export const PERL_HELPER = String.raw`
use strict; my ($op,@a)=@ARGV; $/="\0"; $|=1; binmode STDIN; binmode STDOUT;
sub fail { print STDERR "opbs: $_[0]: $!\n"; exit 9 }
sub put { my ($f,$t)=@_; return if rename $f,$t; return if system("cp","-pP","--",$f,$t)==0 && unlink $f; fail("cannot write $t") }
if ($op eq "match") {
  my ($base,$new,$mode)=@a; my $to = $new ne "" ? $new : $base; my $i=-1;
  while (my $r=<STDIN>) { chomp $r; $i++;
    if ($r =~ /\AD (.*)\z/s) { my $d="$to/$1"; -d $d or mkdir $d,0755 or fail("cannot create $d"); next }
    $r =~ /\AF (\d+) (\d+) (\d+) (.*)\z/s or next; my ($s,$t,$m,$p)=($1,$2,$3,$4);
    next if $base eq ""; my @s=lstat "$base/$p"; next unless @s && -f _ && $s[7]==$s && $s[9]==$t;
    if ($new eq "") { chmod $m,"$base/$p" if ($s[2]&0777)!=$m }
    elsif ($mode eq "copy") { if (system("cp","-p","--","$base/$p","$new/$p")!=0) { unlink "$new/$p"; next } chmod $m,"$new/$p" }
    else { next if ($s[2]&0777)!=$m; link "$base/$p","$new/$p" or next }
    print "$i\n" }
} elsif ($op eq "commit") {
  my ($stage,$dest)=@a; while (my $p=<STDIN>) { chomp $p; put("$stage/$p","$dest/$p") }
} elsif ($op eq "place") {
  my ($part,$dest,$m,$t)=@a; chmod $m,$part; utime $t,$t,$part; put($part,$dest) }
`.trim()

export function matchRecords(entries: Entry[]): Buffer {
  return Buffer.from(entries.map((e) => (e.type === 'dir' ? `D ${e.path}\0` : e.type === 'file' && !e.recent ? `F ${e.size} ${e.mtime} ${e.mode} ${e.path}\0` : `-\0`)).join(''))
}

/** Files at least this large go one by one, and can resume. */
export const LARGE = 32 * 1024 * 1024

/** The name of a large file's partial copy: the same file, unchanged, finds it again. */
export function partialName(e: Entry): string {
  return createHash('sha256').update(`${e.path}\0${e.size}\0${e.mtimeMs}`).digest('hex').slice(0, 32)
}

export const SNAPSHOT_NAME = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/
