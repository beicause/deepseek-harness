/** Runtime identification for Node-only module-loader capabilities. */

/**
 * Whether this process runs under Bun.
 * @returns `true` when `process.versions` carries Bun's `bun` version.
 */
export function isBunRuntime(): boolean {
  return typeof Reflect.get(process.versions, 'bun') === 'string'
}
