/** Runtime selection and argument adaptation for profile package operations. */
import { readFileSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

/** Package manager executable semantics a profile operation uses. */
export type PackageManagerBackend = 'pnpm' | 'bun'

/** Caller-selected executable and prefix arguments for package operations. */
export interface PackageManagerOptions {
  readonly command?: string
  readonly args?: readonly string[]
}

/** Executable, arguments, and backend selected for one operation. */
export interface ResolvedPackageManager {
  readonly backend: PackageManagerBackend
  readonly command: string
  readonly args: readonly string[]
}

/** Official default registry, used when Bun's configuration names none. */
const OFFICIAL_NPM_REGISTRY = 'https://registry.npmjs.org/'

/**
 * Whether this process runs under the Bun runtime.
 * @returns True when `process.versions.bun` names a Bun version.
 */
export function isBunRuntime(): boolean {
  return typeof (process.versions as NodeJS.ProcessVersions & { bun?: string }).bun === 'string'
}

/**
 * Resolve the executable and backend from an explicit selection or runtime default.
 * An explicit command (an application-owned runtime or configured executable) keeps pnpm CLI semantics;
 * without one, Bun uses Bun and Node uses pnpm.
 * @param options Explicit command and prefix arguments, when supplied.
 * @returns The selected backend, executable, and prefix arguments.
 */
export function resolvePackageManager(options?: PackageManagerOptions): ResolvedPackageManager {
  if (options?.command !== undefined) return { backend: 'pnpm', command: options.command, args: options.args ?? [] }
  const args = options?.args ?? []
  return isBunRuntime()
    ? { backend: 'bun', command: process.execPath, args }
    : { backend: 'pnpm', command: 'pnpm', args }
}

/**
 * Translate pnpm CLI arguments into equivalent Bun CLI arguments.
 * @param backend Selected package manager backend.
 * @param args Arguments including the command.
 * @returns Arguments accepted by the selected executable.
 */
export function translatePackageManagerArgs(backend: PackageManagerBackend, args: readonly string[]): string[] {
  if (backend === 'pnpm') return [...args]
  const translated: string[] = []
  let commandSeen = false
  for (const argument of args) {
    if (!commandSeen && argument === 'view') {
      translated.push('info')
      commandSeen = true
      continue
    }
    if (!commandSeen) {
      translated.push(argument)
      if (!argument.startsWith('-')) commandSeen = true
      continue
    }
    if (argument === '--save-exact') translated.push('--exact')
    else if (argument === '--config.fetch-retries=0') continue
    else if (argument.startsWith('--config.registry=')) translated.push(`--registry=${argument.slice('--config.registry='.length)}`)
    else if (argument === '--config.lockfile=false') translated.push('--no-save')
    else translated.push(argument)
  }
  return translated
}

/**
 * The profile files a package operation snapshots and restores.
 * @param backend Selected package manager backend.
 * @returns Profile-relative file names, manifest first.
 */
export function profilePackageFiles(backend: PackageManagerBackend): readonly [string, string] {
  return backend === 'bun' ? ['package.json', 'bun.lock'] : ['package.json', 'pnpm-lock.yaml']
}

/**
 * Whether a Bun package run reported blocked lifecycle scripts.
 * @param output Captured run output.
 * @returns True when Bun printed its blocked-postinstall notice.
 */
export function hasBlockedBunPostinstalls(output: string): boolean {
  return /\bBlocked \d+ postinstalls?\b/.test(output)
}

/**
 * Package names reported by `bun pm untrusted`.
 * @param output Captured untrusted-query output.
 * @returns Unique package names in report order.
 */
export function untrustedPackageNames(output: string): string[] {
  const names: string[] = []
  const pattern = /^\.\/(?:.*node_modules\/)?((?:@[^/\s]+\/)?[^/\s]+)\s+@/gm
  for (const match of output.matchAll(pattern)) {
    const name = match[1]
    if (name !== undefined && !names.includes(name)) names.push(name)
  }
  return names
}

/** Whether a manifest key is a package name that can address one node_modules path. */
function isPackageName(name: string): boolean {
  if (!/^(?:@[^/\s]+\/)?[^/\s]+$/.test(name)) return false
  return name.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

/**
 * Remove installed copies of approved packages so Bun's retry runs their lifecycle scripts.
 * Bun skips a package's scripts when its files are already installed, so an approved retry must
 * reinstall them; only package directories are removed and other node_modules entries stay.
 * @param dir Profile directory whose node_modules tree is searched.
 * @param names Approved package names; entries that are not package names are ignored.
 * @returns Resolves after matching package directories are removed.
 */
export async function clearBunApprovedPackages(dir: string, names: readonly string[]): Promise<void> {
  const wanted = new Set(names.filter(isPackageName))
  if (wanted.size === 0) return
  const pending: string[] = [join(dir, 'node_modules')]
  const seen = new Set<string>()
  while (pending.length > 0) {
    const modules = pending.pop()
    if (modules === undefined || seen.has(modules)) continue
    seen.add(modules)
    let entries
    try { entries = await readdir(modules, { withFileTypes: true }) } catch (_error) {
      // An absent or unreadable node_modules tree has no installed copy to clear.
      continue
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const path = join(modules, entry.name)
      if (entry.name.startsWith('@')) {
        if (!entry.isDirectory()) continue
        let scoped
        try { scoped = await readdir(path, { withFileTypes: true }) } catch (_error) {
          // An unreadable scope has no installed copy to clear.
          continue
        }
        for (const child of scoped) {
          if (child.name.startsWith('.')) continue
          const childPath = join(path, child.name)
          if (wanted.has(`${entry.name}/${child.name}`) && (child.isDirectory() || child.isSymbolicLink())) {
            await rm(childPath, { recursive: true, force: true })
          } else if (child.isDirectory()) {
            pending.push(join(childPath, 'node_modules'))
          }
        }
        continue
      }
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      if (wanted.has(entry.name)) {
        await rm(path, { recursive: true, force: true })
        continue
      }
      if (entry.isDirectory()) pending.push(join(path, 'node_modules'))
    }
  }
}

/** Read a UTF-8 file, treating any read failure as an absent configuration source. */
function readOptionalText(path: string): string | undefined {
  try { return readFileSync(path, 'utf8') } catch (_error) {
    // An unreadable or missing configuration file cannot name a registry.
    return undefined
  }
}

/** Decode one TOML value used by a bunfig registry entry. */
function tomlValue(input: string): string | undefined {
  const text = input.trim()
  if (text.startsWith('"')) {
    const match = /^"(?:[^"\\]|\\.)*"/.exec(text)
    if (match === null) return undefined
    try {
      const value: unknown = JSON.parse(match[0])
      return typeof value === 'string' ? value : undefined
    } catch (_error) {
      // Invalid escaping leaves the setting unreadable.
      return undefined
    }
  }
  if (text.startsWith("'")) {
    const end = text.indexOf("'", 1)
    return end < 0 ? undefined : text.slice(1, end)
  }
  const value = text.replace(/\s+#.*$/, '').trim()
  return value === '' ? undefined : value
}

/** Read the `[install]` registry from one bunfig.toml. */
function bunfigRegistry(path: string): string | undefined {
  const text = readOptionalText(path)
  if (text === undefined) return undefined
  let install = false
  let registry: string | undefined
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    if (line.startsWith('[')) {
      install = /^\[\s*install\s*\]\s*(?:#.*)?$/.test(line)
      continue
    }
    if (!install) continue
    const match = /^registry\s*=\s*(.*)$/.exec(line)
    if (match?.[1] === undefined) continue
    const value = tomlValue(match[1])
    if (value !== undefined) registry = value
  }
  return registry
}

/** Read the default registry from one .npmrc. */
function npmrcRegistry(path: string): string | undefined {
  const text = readOptionalText(path)
  if (text === undefined) return undefined
  let registry: string | undefined
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue
    const equals = line.indexOf('=')
    if (equals < 0 || line.slice(0, equals).trim().toLowerCase() !== 'registry') continue
    let value = line.slice(equals + 1).trim()
    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0]
      let end = 1
      while (end < value.length && value[end] !== quote) {
        if (quote === '"' && value[end] === '\\') end += 1
        end += 1
      }
      if (end >= value.length) continue
      value = value.slice(1, end)
    } else {
      value = value.replace(/\s+[#;].*$/, '').trim()
    }
    if (value !== '') registry = value
  }
  return registry
}

/** First non-empty environment value. */
function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value
}

/**
 * Read the registry Bun's configuration names, without executing Bun.
 * @param dir Profile directory.
 * @param environment Effective environment for the lookup.
 * @returns The configured registry URL, or null when the first configured value is not an http(s) URL.
 */
export function readBunProfileRegistry(dir: string, environment: Readonly<Record<string, string | undefined>>): string | null {
  const home = nonEmpty(environment.HOME)
  const xdg = nonEmpty(environment.XDG_CONFIG_HOME)
  const configured = nonEmpty(environment.BUN_CONFIG_REGISTRY)
    ?? nonEmpty(environment.NPM_CONFIG_REGISTRY)
    ?? nonEmpty(environment.npm_config_registry)
    ?? bunfigRegistry(join(dir, 'bunfig.toml'))
    ?? (xdg === undefined ? undefined : bunfigRegistry(join(xdg, '.bunfig.toml')))
    ?? (home === undefined ? undefined : bunfigRegistry(join(home, '.bunfig.toml')))
    ?? npmrcRegistry(join(dir, '.npmrc'))
    ?? (home === undefined ? undefined : npmrcRegistry(join(home, '.npmrc')))
    ?? OFFICIAL_NPM_REGISTRY
  return /^https?:\/\/\S+$/.test(configured) ? configured : null
}
