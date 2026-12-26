import vm from 'node:vm'
import { expect, it } from 'vitest'
import { stripTypeScriptPreservingPositions } from '../src/type-strip.ts'

function stripFailure(source: string): { message: string; code: string | undefined } {
  try {
    stripTypeScriptPreservingPositions(source)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    const code: unknown = Reflect.get(error, 'code')
    return { message: error.message, code: typeof code === 'string' ? code : undefined }
  }
  throw new Error('Expected TypeScript stripping to reject the source')
}

it('erases type-only syntax without moving any character', () => {
  const source = [
    'import type { Model } from "model"',
    'import { type Role, User } from "user"',
    'interface Account { readonly id: number; name?: string }',
    'type Key = "a" | "b"',
    'export declare const version: string',
    'const user = new User<Role>() as unknown as Account',
    'const key = user.id! satisfies number',
    'function find<T extends Account>(account?: T): T | undefined { return account }',
  ].join('\n')
  const stripped = stripTypeScriptPreservingPositions(source)
  expect(stripped).toHaveLength(source.length)
  expect(stripped.split('\n')).toHaveLength(source.split('\n').length)
  expect(stripped).not.toContain('interface Account')
  expect(stripped).not.toContain('type Key')
  expect(stripped).not.toContain('declare')
  expect(stripped).toContain('import {            User } from "user"')
  expect(stripped).toContain('const user = new User')
  expect(stripped).toContain('const key = user.id')
  expect(stripped).toContain('function find')
  expect(stripped).toContain('{ return account }')
})

it('erases type arguments in extends clauses and preserves the remaining clause', () => {
  expect(stripTypeScriptPreservingPositions('class A<T> extends B<C> implements D<E>, F {}'))
    .toBe('class A    extends B                       {}')
  expect(stripTypeScriptPreservingPositions('class A extends mixin<T>(Base) {}'))
    .toBe('class A extends mixin   (Base) {}')
})

it('keeps fixed-prefix slicing safe for function-body programs', async () => {
  const prefix = 'async function __dsh_program__() {\n'
  const suffix = '\n}'
  const program = 'const value: number = 2\nreturn value'
  const stripped = stripTypeScriptPreservingPositions(prefix + program + suffix)
  expect(stripped).toHaveLength((prefix + program + suffix).length)
  const body = stripped.slice(prefix.length, stripped.length - suffix.length)
  const run: unknown = vm.runInNewContext(`(${prefix}${body}${suffix})()`, {})
  await expect(Promise.resolve(run)).resolves.toBe(2)
})

it('preserves source lines for evaluation error locations', () => {
  const source = [
    'const a: number = 1',
    'const b: string = "x"',
    '',
    "throw new Error('failure')",
  ].join('\n')
  const stripped = stripTypeScriptPreservingPositions(source)
  let failure: unknown
  try {
    new vm.Script(stripped, { filename: 'program.ts' }).runInThisContext()
  } catch (error) {
    failure = error
  }
  expect(failure).toBeInstanceOf(Error)
  expect(String(Reflect.get(failure as Error, 'stack'))).toContain('program.ts:4')
})

it('leaves using declarations and decorators to runtime semantics', async () => {
  const usingSource = '(async () => { using resource: { [Symbol.dispose](): void } = { [Symbol.dispose]() { globalThis.__dshDisposed = true } }; return 1 })()'
  const stripped = stripTypeScriptPreservingPositions(usingSource)
  expect(stripped).toHaveLength(usingSource.length)
  expect(stripped).toContain('using resource')
  const sandbox: { __dshDisposed: boolean } = { __dshDisposed: false }
  await expect(vm.runInNewContext(stripped, sandbox)).resolves.toBe(1)
  expect(sandbox.__dshDisposed).toBe(true)

  const decorated = '@sealed class Service {\n  @logged method(@inject value: number): void {}\n}'
  const decoratedStripped = stripTypeScriptPreservingPositions(decorated)
  expect(decoratedStripped).toHaveLength(decorated.length)
  expect(decoratedStripped).toBe('@sealed class Service {\n  @logged method(@inject value        )       {}\n}')
  expect(decoratedStripped).not.toContain('bun:wrap')
})

const unsupported = 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX'
const invalid = 'ERR_INVALID_TYPESCRIPT_SYNTAX'

it('erases type-only namespace declarations', () => {
  expect(stripTypeScriptPreservingPositions('namespace N { export interface X {} }')).toBe('                                     ')
})

it.each([
  ['enum A { X }', unsupported, 'TypeScript enum is not supported in strip-only mode'],
  ['namespace N { export const x = 1 }', unsupported, 'TypeScript namespace declaration is not supported in strip-only mode'],
  ['module N { export interface X {} }', unsupported, '`module` keyword is not supported. Use `namespace` instead.'],
  ['import x = require("y")', unsupported, 'TypeScript import equals declaration is not supported in strip-only mode'],
  ['export = x', unsupported, 'TypeScript export assignment is not supported in strip-only mode'],
  ['const x = <number>y', unsupported, 'The angle-bracket syntax for type assertions'],
  ['class A { constructor(private x: number) {} }', unsupported, 'TypeScript parameter property is not supported in strip-only mode'],
  ['class A { abstract m(): void }', invalid, 'Abstract methods can only appear within an abstract class.'],
  ['class A { override m(): void {} }', invalid, "This member cannot have an 'override' modifier because its containing class does not extend another class."],
  ['for (const x: number of xs) {}', invalid, "The left-hand side of a 'for...of' statement cannot use a type annotation"],
  ['for await (const x: number of xs) {}', invalid, "The left-hand side of a 'for...of' statement cannot use a type annotation"],
  ['for (const x: number in o) {}', invalid, "The left-hand side of a 'for...of' statement cannot use a type annotation"],
  ['return 1', invalid, 'Return statement is not allowed here'],
  ['const x: = 1', invalid, 'Type expected.'],
])('%s', (source, code, message) => {
  const failure = stripFailure(source)
  expect(failure.code).toBe(code)
  expect(failure.message).toContain(message)
})
