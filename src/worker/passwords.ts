// Where profile passwords are kept. Orca's encrypted secrets (the OS key store) when Orca can use
// one; on a machine where it cannot (a Linux server reached over SSH, whose login keyring stays
// locked), a plain file only this account can read, with a warning wherever it matters.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { ensurePrivateDir, paths, writeJsonAtomic } from '../core/paths.ts'

/** The warning shown wherever a password kept in the file is saved or listed. */
export function passwordFileWarning(file = paths.passwords()): string {
  return `Orca has no usable key store on this machine, so this password is kept unencrypted in ${file}, readable only by your account. Anyone with root (administrator) access to this machine can read it.`
}

interface PasswordFile {
  version: 1
  /** profile name -> the stored value (the service's account-bound JSON) */
  passwords: Record<string, string>
}

/** passwords.json exists but cannot be read: never overwritten, so no other profile's password is lost. */
export class PasswordFileUnreadable extends Error {}

/** The last read of the file, reused while it is unchanged (several profiles per panel refresh). */
let cached: { key: string; file: PasswordFile } | null = null

/** The file's contents; empty when it does not exist. Throws PasswordFileUnreadable when it exists but is not ours. */
function load(): PasswordFile {
  const file = paths.passwords()
  let st
  try {
    st = statSync(file)
  } catch {
    return { version: 1, passwords: Object.create(null) as Record<string, string> }
  }
  const key = `${st.mtimeMs}:${st.size}`
  if (cached?.key === key) return { version: 1, passwords: Object.assign(Object.create(null) as Record<string, string>, cached.file.passwords) }
  let f: unknown
  try {
    f = JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    throw new PasswordFileUnreadable(`${file} cannot be read (${(err as Error).message}); fix or remove it. It is not overwritten, so no stored password is lost`)
  }
  const pw = (f as PasswordFile | null)?.passwords
  if (!pw || typeof pw !== 'object' || Array.isArray(pw) || Object.values(pw).some((v) => typeof v !== 'string')) {
    throw new PasswordFileUnreadable(`${file} is not a password file this toolkit wrote; fix or remove it. It is not overwritten, so no stored password is lost`)
  }
  // A null-prototype copy: a profile named like an Object property (`constructor`) is not "present".
  const passwords = Object.assign(Object.create(null) as Record<string, string>, pw)
  cached = { key, file: { version: 1, passwords } }
  return { version: 1, passwords: Object.assign(Object.create(null) as Record<string, string>, passwords) }
}

function save(f: PasswordFile): void {
  // The folder is made private first (0700; an ACL on Windows), the file is written 0600.
  ensurePrivateDir(paths.home())
  writeJsonAtomic(paths.passwords(), { version: 1, passwords: { ...f.passwords } }, 0o600)
  cached = null
}

export const filePasswords = {
  /** Null when absent, or when the file cannot be read (the caller logs that once, on write). */
  get(profile: string): string | null {
    try {
      const pw = load().passwords
      return Object.hasOwn(pw, profile) ? pw[profile]! : null
    } catch {
      return null
    }
  },
  has(profile: string): boolean {
    try {
      return Object.hasOwn(load().passwords, profile)
    } catch {
      return false
    }
  },
  /** Throws PasswordFileUnreadable rather than replace an unreadable file. */
  set(profile: string, value: string): void {
    const f = load()
    f.passwords[profile] = value
    save(f)
  },
  /** Throws PasswordFileUnreadable rather than replace an unreadable file. */
  delete(profile: string): void {
    if (!existsSync(paths.passwords())) return
    const f = load()
    if (!Object.hasOwn(f.passwords, profile)) return
    delete f.passwords[profile]
    save(f)
  }
}

/** Orca's secrets, as the worker gets them. */
export interface OrcaSecrets {
  /** Whether Orca protects secrets with an OS key store here (`secrets.protection`). */
  keyring(): Promise<boolean>
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

const secretKey = (profile: string) => `password:${profile}`

/** How long one answer to "is there a key store" is reused (a panel refresh asks per profile). */
const KEYRING_TTL_MS = 2_000

/**
 * Passwords in Orca's secrets when it has a key store, else in the file. A password saved while
 * the key store works leaves no copy in the file; one Orca fails to store (the key store refuses
 * it) goes to the file instead, its key-store copy is removed, and that profile then shows the
 * warning. A file copy always wins over a key-store one: it is the newer of the two.
 */
export function passwordStore(secrets: OrcaSecrets, log: (m: string) => void = () => {}) {
  let known: { at: number; answer: Promise<boolean> } | null = null
  const keyring = (): Promise<boolean> => {
    if (known && Date.now() - known.at < KEYRING_TTL_MS) return known.answer
    known = { at: Date.now(), answer: secrets.keyring().catch(() => false) }
    return known.answer
  }
  return {
    async get(profile: string): Promise<string | null> {
      // The file copy first: it exists only when the last save could not use the key store.
      const inFile = filePasswords.get(profile)
      if (inFile) return inFile
      if (await keyring()) return secrets.get(secretKey(profile)).catch(() => null)
      return null
    },
    async set(profile: string, value: string): Promise<'keyring' | 'file'> {
      if (await keyring()) {
        try {
          await secrets.set(secretKey(profile), value)
          filePasswords.delete(profile)
          return 'keyring'
        } catch (err) {
          if (err instanceof PasswordFileUnreadable) throw err
          log(`password for ${profile}: Orca could not store it in the key store (${(err as Error).message}); keeping it in ${paths.passwords()}`)
        }
      }
      filePasswords.set(profile, value)
      // An older copy left in the key store must not be sent instead of this one.
      await secrets.delete(secretKey(profile)).catch(() => {})
      return 'file'
    },
    /** Removes both copies. A key-store failure is passed on (not hidden) while a key store is in use. */
    async delete(profile: string): Promise<void> {
      filePasswords.delete(profile)
      if (await keyring()) {
        try {
          await secrets.delete(secretKey(profile))
        } catch (err) {
          log(`password for ${profile}: could not remove it from the key store (${(err as Error).message})`)
          throw err
        }
      } else await secrets.delete(secretKey(profile)).catch(() => {})
    },
    /** Whether a password saved now goes to Orca's key store (else to the file). */
    keyring,
    /** Whether this profile's password is in the file (so the warning applies). */
    inFile(profile: string): boolean {
      return filePasswords.has(profile)
    }
  }
}
