// Where profile passwords are kept. Orca's encrypted secrets (the OS key store) when Orca can use
// one; on a machine where it cannot (a Linux server reached over SSH, whose login keyring stays
// locked), a plain file only this account can read, with a warning wherever it matters.
import { existsSync } from 'node:fs'
import { ensurePrivateDir, paths, readJson, writeJsonAtomic } from '../core/paths.ts'

/** The warning shown wherever a password kept in the file is saved or listed. */
export function passwordFileWarning(file = paths.passwords()): string {
  return `Orca has no usable key store on this machine, so this password is kept unencrypted in ${file}, readable only by your account. Anyone with root (administrator) access to this machine can read it.`
}

interface PasswordFile {
  version: 1
  /** profile name -> the stored value (the service's account-bound JSON) */
  passwords: Record<string, string>
}

function load(): PasswordFile {
  const f = readJson<PasswordFile | null>(paths.passwords(), null)
  return f && f.passwords && typeof f.passwords === 'object' ? f : { version: 1, passwords: {} }
}

function save(f: PasswordFile): void {
  // The folder is made private first (0700; an ACL on Windows), the file is written 0600.
  ensurePrivateDir(paths.home())
  writeJsonAtomic(paths.passwords(), f, 0o600)
}

export const filePasswords = {
  get(profile: string): string | null {
    return load().passwords[profile] ?? null
  },
  has(profile: string): boolean {
    return profile in load().passwords
  },
  set(profile: string, value: string): void {
    const f = load()
    f.passwords[profile] = value
    save(f)
  },
  delete(profile: string): void {
    if (!existsSync(paths.passwords())) return
    const f = load()
    if (!(profile in f.passwords)) return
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

/**
 * Passwords in Orca's secrets when it has a key store, else in the file. A password saved while
 * the key store works leaves no copy in the file; one Orca fails to store (the key store refuses
 * it) goes to the file instead, and that profile then shows the warning.
 */
export function passwordStore(secrets: OrcaSecrets, log: (m: string) => void = () => {}) {
  const keyring = () => secrets.keyring().catch(() => false)
  return {
    async get(profile: string): Promise<string | null> {
      if (await keyring()) {
        const v = await secrets.get(secretKey(profile)).catch(() => null)
        if (v) return v
      }
      return filePasswords.get(profile)
    },
    async set(profile: string, value: string): Promise<'keyring' | 'file'> {
      if (await keyring()) {
        try {
          await secrets.set(secretKey(profile), value)
          filePasswords.delete(profile)
          return 'keyring'
        } catch (err) {
          log(`password for ${profile}: Orca could not store it in the key store (${(err as Error).message}); keeping it in ${paths.passwords()}`)
        }
      }
      filePasswords.set(profile, value)
      return 'file'
    },
    async delete(profile: string): Promise<void> {
      await secrets.delete(secretKey(profile)).catch(() => {})
      filePasswords.delete(profile)
    },
    /** Whether a password saved now goes to Orca's key store (else to the file). */
    keyring,
    /** Whether this profile's password is in the file (so the warning applies). */
    inFile(profile: string): boolean {
      return filePasswords.has(profile)
    }
  }
}
