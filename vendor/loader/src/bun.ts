/** Bun-backed module resolution used when Node's private module loader is unavailable. */
import { existsSync, readFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Dict } from '@deepseek-ai/cosmokit'
import type { ModuleJob, ModuleLoaderV2, ResolveResult } from './internal.ts'

/** The Bun global APIs used by the loader shim. */
export interface BunRuntime {
  resolveSync(specifier: string, parent: string, esm?: boolean): string
}

const sourceRoot = resolve(fileURLToPath(new URL('../../../', import.meta.url)))
let sourceRootManifest: string | undefined | null = null

/** Empty Node ESM cache: Bun retains no module jobs, while HMR still calls Map methods on the cache. */
class EmptyLoadCache extends Map<string, Dict<ModuleJob>> {
  override get(_url: string, _type?: string): (Dict<ModuleJob> & ModuleJob) | undefined { return undefined }
  override has(_url: string, _type?: string): boolean { return false }
  override set(_url: string, _value?: string | Dict<ModuleJob>, _job?: ModuleJob): this { return this }
}

function workspaceManifest(): string | undefined {
  if (sourceRootManifest !== null) return sourceRootManifest
  try {
    const manifest = JSON.parse(readFileSync(join(sourceRoot, 'package.json'), 'utf8')) as { name?: string }
    sourceRootManifest = manifest.name === '@deepseek-ai/dsh-root' ? join(sourceRoot, 'package.json') : undefined
  } catch (_error) {
    // An installed or bundled loader has no workspace root; it resolves from the importer.
    sourceRootManifest = undefined
  }
  return sourceRootManifest
}

function resolveBunTarget(bun: BunRuntime, specifier: string, parent: string, esm: boolean): string {
  if (specifier.startsWith('@deepseek-ai/')) {
    const manifest = workspaceManifest()
    if (manifest !== undefined) {
      try {
        const resolved = bun.resolveSync(specifier, manifest, esm)
        if (resolved.startsWith(`${sourceRoot}${sep}`)) return resolved
      } catch (_error) {
        // Specifiers outside the workspace path map fall back to the importer.
      }
    }
  }
  return bun.resolveSync(specifier, parent, esm)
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
  const parent = parentURL.startsWith('file:') ? fileURLToPath(parentURL) : parentURL
  const resolved = resolveBunTarget(bun, specifier, parent, esm)
  if (isBuiltin(resolved)) return { url: resolved, format: 'builtin' }
  return { url: pathToFileURL(resolved).href, format: 'module' }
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
      return await import(/* @vite-ignore */ resolved.url)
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
