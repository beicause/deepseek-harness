/** Runtime selection, argument translation, and Bun configuration for profile package operations. */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import {
  clearBunApprovedPackages, hasBlockedBunPostinstalls, isBunRuntime, profilePackageFiles, readBunProfileRegistry,
  resolvePackageManager, translatePackageManagerArgs, untrustedPackageNames,
} from '../src/package-manager.ts'

/** Run a check with a simulated Bun version, restoring the real process versions afterwards. */
function withBun<T>(value: string | undefined, check: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(process.versions, 'bun')
  if (value === undefined) Reflect.deleteProperty(process.versions, 'bun')
  else Object.defineProperty(process.versions, 'bun', { value, configurable: true, enumerable: true, writable: true })
  try { return check() } finally {
    if (descriptor === undefined) Reflect.deleteProperty(process.versions, 'bun')
    else Object.defineProperty(process.versions, 'bun', descriptor)
  }
}

it('selects Bun only as the default runtime, and keeps explicit commands on pnpm semantics', () => {
  withBun('1.5.0', () => {
    expect(isBunRuntime()).toBe(true)
    expect(resolvePackageManager()).toEqual({ backend: 'bun', command: process.execPath, args: [] })
    expect(resolvePackageManager({ args: ['--smol'] })).toEqual({ backend: 'bun', command: process.execPath, args: ['--smol'] })
    expect(resolvePackageManager({ command: '/app/node', args: ['/app/pnpm.mjs'] }))
      .toEqual({ backend: 'pnpm', command: '/app/node', args: ['/app/pnpm.mjs'] })
  })
  expect(isBunRuntime()).toBe(false)
  expect(resolvePackageManager()).toEqual({ backend: 'pnpm', command: 'pnpm', args: [] })
  expect(resolvePackageManager({ command: '/custom/pnpm', args: ['--x'] }))
    .toEqual({ backend: 'pnpm', command: '/custom/pnpm', args: ['--x'] })
})

it('translates pnpm arguments into Bun equivalents and leaves pnpm arguments untouched', () => {
  const install = ['add', '@scope/example@^1', '--save-exact', '--registry=https://registry.example/']
  expect(translatePackageManagerArgs('pnpm', install)).toEqual(install)
  expect(translatePackageManagerArgs('bun', install))
    .toEqual(['add', '@scope/example@^1', '--exact', '--registry=https://registry.example/'])
  expect(translatePackageManagerArgs('bun', [
    'view', 'example@^1', 'name', 'version', '--json', '--config.registry=https://mirror.example/', '--config.fetch-retries=0',
  ])).toEqual(['info', 'example@^1', 'name', 'version', '--json', '--registry=https://mirror.example/'])
  expect(translatePackageManagerArgs('bun', ['install', '--config.lockfile=false', '--config.fetch-retries=0']))
    .toEqual(['install', '--no-save'])
  expect(translatePackageManagerArgs('bun', ['remove', 'example', '--config.registry=https://mirror.example/']))
    .toEqual(['remove', 'example', '--registry=https://mirror.example/'])
  // Only the command position changes; a field named like a command is preserved.
  expect(translatePackageManagerArgs('bun', ['view', 'view', '--json', 'view'])).toEqual(['info', 'view', '--json', 'view'])
})

it('uses each runtime lockfile for restore and repair', () => {
  expect(profilePackageFiles('pnpm')).toEqual(['package.json', 'pnpm-lock.yaml'])
  expect(profilePackageFiles('bun')).toEqual(['package.json', 'bun.lock'])
})

it('recognizes Bun blocked-postinstall output and reads package names from untrusted reports', () => {
  expect(hasBlockedBunPostinstalls('Saved lockfile\nBlocked 1 postinstall. Run bun pm untrusted for details.\n')).toBe(true)
  expect(hasBlockedBunPostinstalls('Blocked 2 postinstalls. Run bun pm untrusted for details.\n')).toBe(true)
  expect(hasBlockedBunPostinstalls('installed example@1.0.0\n')).toBe(false)
  const report = [
    './node_modules/example @1.0.0',
    ' » [postinstall]: echo done',
    './node_modules/parent/node_modules/@scope/native @2.0.0',
    './node_modules/example @1.0.0',
  ].join('\n')
  expect(untrustedPackageNames(report)).toEqual(['example', '@scope/native'])
})

it('reads Bun registry configuration in Bun precedence order', () => {
  const root = mkdtempSync(join(tmpdir(), 'bun-registry-'))
  const home = join(root, 'home')
  const profile = join(root, 'profile')
  const xdg = join(root, 'xdg')
  for (const dir of [home, profile, xdg]) mkdirSync(dir, { recursive: true })
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const env = { HOME: home, XDG_CONFIG_HOME: xdg }
  expect(readBunProfileRegistry(profile, env)).toBe('https://registry.npmjs.org/')

  writeFileSync(join(profile, '.npmrc'), 'registry="https://project-npmrc.example/path/" ; comment\n')
  expect(readBunProfileRegistry(profile, env)).toBe('https://project-npmrc.example/path/')
  writeFileSync(join(home, '.npmrc'), 'registry=https://home-npmrc.example/\n')
  expect(readBunProfileRegistry(profile, env)).toBe('https://project-npmrc.example/path/')
  writeFileSync(join(home, '.bunfig.toml'), '[install]\nregistry = "https://home-bunfig.example/" # comment\n')
  expect(readBunProfileRegistry(profile, env)).toBe('https://home-bunfig.example/')
  writeFileSync(join(xdg, '.bunfig.toml'), "[install]\nregistry = 'https://xdg.example/'\n")
  expect(readBunProfileRegistry(profile, env)).toBe('https://xdg.example/')
  writeFileSync(join(profile, 'bunfig.toml'), '# profile settings\n[install]\nregistry = "https://project-bunfig.example/"\n')
  expect(readBunProfileRegistry(profile, env)).toBe('https://project-bunfig.example/')

  expect(readBunProfileRegistry(profile, { ...env, NPM_CONFIG_REGISTRY: 'https://npm-env.example/' })).toBe('https://npm-env.example/')
  expect(readBunProfileRegistry(profile, {
    ...env, NPM_CONFIG_REGISTRY: 'https://npm-env.example/', npm_config_registry: 'https://lower-env.example/',
  })).toBe('https://npm-env.example/')
  expect(readBunProfileRegistry(profile, {
    ...env, NPM_CONFIG_REGISTRY: 'https://npm-env.example/', BUN_CONFIG_REGISTRY: 'https://bun-env.example/',
  })).toBe('https://bun-env.example/')
  expect(readBunProfileRegistry(profile, { ...env, BUN_CONFIG_REGISTRY: 'not-a-registry' })).toBeNull()
})

it('ignores an unset XDG_CONFIG_HOME and invalid registry values', () => {
  const root = mkdtempSync(join(tmpdir(), 'bun-registry-'))
  const home = join(root, 'home')
  const profile = join(root, 'profile')
  const xdg = join(root, 'xdg')
  for (const dir of [home, profile, xdg]) mkdirSync(dir, { recursive: true })
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  writeFileSync(join(xdg, '.bunfig.toml'), "[install]\nregistry = 'https://xdg.example/'\n")
  expect(readBunProfileRegistry(profile, { HOME: home })).toBe('https://registry.npmjs.org/')
  writeFileSync(join(home, '.npmrc'), 'registry=https://home.example/ # ignored comment\n')
  expect(readBunProfileRegistry(profile, { HOME: home })).toBe('https://home.example/')
  writeFileSync(join(profile, '.npmrc'), 'registry=not a url\n')
  expect(readBunProfileRegistry(profile, { HOME: home })).toBeNull()
})

it('clears approved Bun package copies at every node_modules depth without touching other packages', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bun-approved-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const dir = join(root, 'profile')
  const modules = join(dir, 'node_modules')
  for (const relative of ['native', '@scope/other', 'parent/node_modules/child', 'parent/node_modules/keep', '@scope/keep']) {
    mkdirSync(join(modules, relative), { recursive: true })
  }
  writeFileSync(join(modules, 'native', 'index.js'), 'export {}\n')
  mkdirSync(join(root, 'outside'), { recursive: true })
  writeFileSync(join(root, 'outside', 'keep'), 'outside\n')

  await clearBunApprovedPackages(dir, ['native', '@scope/other', 'child', '../outside', '@scope/', '', 'missing'])

  expect(existsSync(join(modules, 'native'))).toBe(false)
  expect(existsSync(join(modules, '@scope/other'))).toBe(false)
  expect(existsSync(join(modules, 'parent/node_modules/child'))).toBe(false)
  expect(existsSync(join(modules, 'parent/node_modules/keep'))).toBe(true)
  expect(existsSync(join(modules, '@scope/keep'))).toBe(true)
  expect(existsSync(join(root, 'outside', 'keep'))).toBe(true)
})
