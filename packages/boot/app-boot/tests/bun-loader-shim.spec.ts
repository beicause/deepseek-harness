/** Bun resolver shim behaviors: workspace fallbacks, parent normalization, formats, and attributes. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createBunModuleLoader, resolveBunSpecifier, type BunRuntime } from '@deepseek-ai/cordis-plugin-loader'

const repositoryRoot = resolve(import.meta.dirname, '../../../..')
const sourceRootManifest = join(repositoryRoot, 'package.json')

interface ResolveCall {
  specifier: string
  parent: string
  esm: boolean
}

function fakeRuntime(outcome: (call: ResolveCall) => string) {
  const calls: ResolveCall[] = []
  const runtime: BunRuntime = {
    resolveSync(specifier, parent, esm = true) {
      const call = { specifier, parent, esm }
      calls.push(call)
      return outcome(call)
    },
  }
  return { runtime, calls }
}

describe('Bun loader shim', () => {
  it('uses the workspace manifest only for importers inside the source root and keeps results inside it', () => {
    const workspaceTarget = join(repositoryRoot, 'packages/util/values/src/index.ts')
    const profileTarget = '/profiles/demo/node_modules/@deepseek-ai/dsh-foo/index.js'
    const innerParent = pathToFileURL(join(repositoryRoot, 'packages/ptc-runtime/ptc-runtime-node/src/execution.ts')).href
    const { runtime, calls } = fakeRuntime(call => call.parent === sourceRootManifest ? workspaceTarget : profileTarget)
    expect(resolveBunSpecifier(runtime, '@deepseek-ai/dsh-foo', innerParent)).toEqual({
      url: pathToFileURL(workspaceTarget).href,
      format: 'module',
    })
    expect(calls[0]).toEqual({ specifier: '@deepseek-ai/dsh-foo', parent: sourceRootManifest, esm: true })

    calls.length = 0
    const outside = pathToFileURL('/profiles/demo/app.mjs').href
    expect(resolveBunSpecifier(runtime, '@deepseek-ai/dsh-foo', outside)).toEqual({
      url: pathToFileURL(profileTarget).href,
      format: 'module',
    })
    expect(calls).toEqual([{ specifier: '@deepseek-ai/dsh-foo', parent: fileURLToPath(outside), esm: true }])
  })

  it('falls back to the importer when the workspace result leaves the source root or fails', () => {
    const importerTarget = join(repositoryRoot, 'packages/util/values/src/index.ts')
    const innerParent = pathToFileURL(join(repositoryRoot, 'packages/api/gateway/src/index.ts')).href
    let callCount = 0
    const { runtime, calls } = fakeRuntime((call) => {
      callCount += 1
      if (call.parent === sourceRootManifest) {
        if (calls.length === 1) return '/profiles/demo/node_modules/@deepseek-ai/dsh-foo/index.js'
        throw new Error('not in manifest')
      }
      return importerTarget
    })
    expect(resolveBunSpecifier(runtime, '@deepseek-ai/dsh-foo', innerParent).url)
      .toBe(pathToFileURL(importerTarget).href)
    expect(resolveBunSpecifier(runtime, '@deepseek-ai/dsh-foo', innerParent).url)
      .toBe(pathToFileURL(importerTarget).href)
    expect(callCount).toBe(4)
  })

  it('uses a directory parent for relative specifiers and keeps the importer for bare specifiers', () => {
    const { runtime, calls } = fakeRuntime(() => join(repositoryRoot, 'packages/util/values/src/index.ts'))
    const importerTarget = pathToFileURL(join(repositoryRoot, 'packages/util/values/src/index.ts')).href
    const packageDir = join(tmpdir(), 'dsh-bun-loader-pkg')
    const importerPath = join(packageDir, 'importer.ts')
    const importerUrl = pathToFileURL(importerPath).href
    const directoryUrl = new URL('./', importerUrl).href
    resolveBunSpecifier(runtime, './local.ts', importerUrl)
    expect(calls.at(-1)?.parent).toBe(packageDir)
    expect(resolveBunSpecifier(runtime, './local.ts', directoryUrl).url).toBe(importerTarget)
    expect(calls.at(-1)?.parent).toBe(fileURLToPath(directoryUrl))
    resolveBunSpecifier(runtime, 'some-package', importerPath)
    expect(calls.at(-1)?.parent).toBe(importerPath)
    resolveBunSpecifier(runtime, './local.ts', importerPath)
    expect(calls.at(-1)?.parent).toBe(packageDir)
  })

  it('reports builtin, URL, and extension formats without rewriting non-file specifiers', () => {
    const { runtime, calls } = fakeRuntime((call) => {
      switch (call.specifier) {
        case 'file-module': return join(repositoryRoot, 'packages/util/values/src/index.ts')
        case 'file-json': return join(repositoryRoot, 'package.json')
        case 'file-wasm': return join(repositoryRoot, 'fixture.wasm')
        case 'file-cjs': return join(repositoryRoot, 'fixture.cjs')
        case 'bun:test': return 'bun:test'
        case 'data:text/javascript,export default 1': return 'data:text/javascript,export default 1'
        default: throw new Error(`unexpected ${call.specifier}`)
      }
    })
    expect(resolveBunSpecifier(runtime, 'node:path', '/work/app.mjs')).toEqual({ url: 'node:path', format: 'builtin' })
    expect(calls).toHaveLength(0)
    expect(resolveBunSpecifier(runtime, 'file-module', '/work/app.mjs').format).toBe('module')
    expect(resolveBunSpecifier(runtime, 'file-json', '/work/app.mjs').format).toBe('json')
    expect(resolveBunSpecifier(runtime, 'file-wasm', '/work/app.mjs').format).toBe('wasm')
    expect(resolveBunSpecifier(runtime, 'file-cjs', '/work/app.mjs').format).toBe('commonjs')
    expect(resolveBunSpecifier(runtime, 'bun:test', '/work/app.mjs')).toEqual({ url: 'bun:test', format: 'builtin' })
    expect(resolveBunSpecifier(runtime, 'data:text/javascript,export default 1', '/work/app.mjs')).toEqual({
      url: 'data:text/javascript,export default 1',
      format: 'module',
    })
  })

  it('imports resolved modules with import attributes', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-bun-loader-'))
    try {
      const modulePath = join(directory, 'module.mjs')
      const jsonPath = join(directory, 'data.json')
      writeFileSync(modulePath, 'export default 7\n')
      writeFileSync(jsonPath, '{"value":42}\n')
      const { runtime, calls } = fakeRuntime(call => call.specifier === 'json' ? jsonPath : modulePath)
      const loader = createBunModuleLoader(runtime)
      const parent = pathToFileURL(join(directory, 'entry.mjs')).href
      const imported = await loader.import('fixture-module', parent, {}) as { default: number }
      expect(imported.default).toBe(7)
      const loaded = await loader.import('json', parent, { type: 'json' }) as { default: { value: number } }
      expect(loaded.default).toEqual({ value: 42 })
      expect(calls.some(call => call.specifier === 'json' && call.esm)).toBe(true)
      expect(loader.resolveSync(parent, { specifier: 'fixture-module', attributes: {} }).format).toBe('module')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
