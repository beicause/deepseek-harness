/**
 * Browser stand-in for `node:module`. `createRequire` is unreachable in the
 * configured loader path and fails loud if that assumption changes.
 */

/** Fail if browser boot reaches Node's module loader. */
export const createRequire = (): never => {
  throw new Error('node:module is not available in the browser')
}

/** Fail if browser boot reaches Node's builtin specifier check. */
export const isBuiltin = (_specifier: string): never => {
  throw /* plain-error: browser stand-in for node:module fails loudly if reached. */ new Error('node:module is not available in the browser')
}

/** Type-only peer for the vendored loader. */
export type LoadHookContext = never
