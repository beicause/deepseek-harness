/** Bun-backed module resolution used when Node's private module loader is unavailable. */
import { readFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Dict } from '@deepseek-ai/cosmokit'
import type { ModuleJob, ModuleLoaderV2, ResolveResult } from './internal.ts'

/** The Bun global APIs used by the loader shim. */
export interface BunRuntime {
  resolveSync(specifier: string, parent: string, esm?: boolean): string
}

const sourceRoot = resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const sourceRootManifest = (() => {
  try {
    const manifest = JSON.parse(readFileSync(join(sourceRoot, 'package.json'), 'utf8')) as { name?: string }
    return manifest.name === '@deepseek-ai/dsh-root' ? join(sourceRoot, 'package.json') : undefined
  } catch (_error) {
    // An installed or bundled loader has no workspace root; it resolves from the importer.
    return undefined
  }
})()

/** Empty Node ESM cache: Bun retains no module jobs, while HMR still calls Map methods on the cache. */
class EmptyLoadCache extends Map<string, Dict<ModuleJob>> {
  override get(_url: string, _type?: string): (Dict<ModuleJob> & ModuleJob) | undefined { return undefined }
  override has(_url: string, _type?: string): boolean { return false }
  override set(_url: string, _value?: string | Dict<ModuleJob>, _job?: ModuleJob): this { return this }
}

function isWithinSourceRoot(path: string): boolean {
  const relativePath = relative(sourceRoot, path)
  return relativePath === '' || (relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath))
}

function resolveBunTarget(bun: BunRuntime, specifier: string, parent: string, esm: boolean): string {
  if (sourceRootManifest !== undefined && isWithinSourceRoot(parent) && specifier.startsWith('@deepseek-ai/')) {
    try {
      const resolved = bun.resolveSync(specifier, sourceRootManifest, esm)
      if (isWithinSourceRoot(resolved)) return resolved
    } catch (_error) {
      // Specifiers outside the workspace path map fall back to the importer.
    }
  }
  return bun.resolveSync(specifier, parent, esm)
}

function isRelativeSpecifier(specifier: string): boolean {
  return specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../')
}

function bunParentPath(parentURL: string, specifier: string): string {
  const fileURL = parentURL.startsWith('file:')
  const path = fileURL ? fileURLToPath(parentURL) : parentURL
  const directory = parentURL.endsWith('/') || path.endsWith(sep)
  if (isRelativeSpecifier(specifier) && !directory) return dirname(path)
  return path
}

/**
 * Return the running Bun runtime.
 * @returns the Bun runtime, or undefined under Node.
 */
export function bunRuntime(): BunRuntime | undefined {
  if (typeof (process.versions as NodeJS.ProcessVersions & { bun?: string }).bun !== 'string') return undefined
  return (globalThis as { Bun?: BunRuntime }).Bun
}

/**
 * Resolve one specifier through Bun's resolver.
 * @param bun - Bun runtime.
 * @param specifier - module specifier to resolve.
 * @param parentURL - importer URL or path.
 * @param esm - whether to use import conditions instead of require conditions.
 * @returns the resolved URL and module format.
 */
export function resolveBunSpecifier(
  bun: BunRuntime, specifier: string, parentURL: string, esm = true,
): ResolveResult {
  if (isBuiltin(specifier)) return { url: specifier, format: 'builtin' }
  const parent = bunParentPath(parentURL, specifier)
  const resolved = resolveBunTarget(bun, specifier, parent, esm)
  if (isBuiltin(resolved)) return { url: resolved, format: 'builtin' }
  if (resolved.startsWith('file:')) return { url: resolved, format: formatForFile(fileURLToPath(resolved)) }
  if (!isAbsolute(resolved)) {
    return { url: resolved, format: resolved.startsWith('data:') ? 'module' : 'builtin' }
  }
  return { url: pathToFileURL(resolved).href, format: formatForFile(resolved) }
}

function formatForFile(path: string): ResolveResult['format'] {
  switch (extname(path).toLowerCase()) {
    case '.json': return 'json'
    case '.wasm': return 'wasm'
    case '.cjs':
    case '.cts': return 'commonjs'
    default: return 'module'
  }
}

/**
 * Create the Bun-backed module loader exposed through {@link ModuleLoader.fromInternal}.
 * @param bun - Bun runtime.
 * @returns a v2-shaped loader whose calls resolve through Bun and can be wrapped by runtime interception.
 */
export function createBunModuleLoader(bun: BunRuntime): ModuleLoaderV2 {
  const loadCache: ModuleLoaderV2['loadCache'] = new EmptyLoadCache()
  const loader: ModuleLoaderV2 = {
    version: 'v2',
    loadCache,
    async import(specifier, parentURL, importAttributes) {
      const resolved = loader.resolveSync(parentURL, { specifier, attributes: importAttributes })
      const attributes = Object.keys(importAttributes).length === 0 ? undefined : { with: importAttributes }
      return await import(/* @vite-ignore */ resolved.url, attributes)
    },
    resolveSync(parentURL, request) {
      return resolveBunSpecifier(bun, request.specifier, parentURL)
    },
    register() {
      throw new Error('Bun module loader: register is unavailable')
    },
    getOrCreateModuleJob() {
      throw new Error('Bun module loader: getOrCreateModuleJob is unavailable')
    },
    load() {
      throw new Error('Bun module loader: load is unavailable')
    },
  }
  return loader
}
