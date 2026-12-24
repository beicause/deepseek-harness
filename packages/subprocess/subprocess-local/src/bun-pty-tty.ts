/** Bun compatibility shim for node-pty's PTY master read stream. */

import { close, read } from 'node:fs'
import { createRequire } from 'node:module'
import { Readable } from 'node:stream'

const READ_SIZE = 64 * 1024
const INITIAL_RETRY_MS = 1
const MAX_RETRY_MS = 16

/** Readable over one non-blocking PTY master descriptor, retrying EAGAIN without closing. */
class BunPtyReadStream extends Readable {
  private readonly fd: number
  private pending = false
  private retryDelay = INITIAL_RETRY_MS
  private retry: ReturnType<typeof setTimeout> | undefined
  private closing = false

  constructor(fd: number) {
    super({ highWaterMark: READ_SIZE })
    this.fd = fd
  }

  override _read(): void {
    if (this.pending || this.closing) return
    this.pending = true
    this.readNext()
  }

  private readNext(): void {
    const buffer = Buffer.allocUnsafe(READ_SIZE)
    read(this.fd, buffer, 0, buffer.length, null, (error, bytesRead) => {
      this.pending = false
      if (this.closing) return
      if (error !== null) {
        if (error.code === 'EAGAIN') {
          this.scheduleRetry()
          return
        }
        if (error.code === 'EIO' || error.code === 'EBADF') {
          this.push(null)
          return
        }
        this.destroy(error)
        return
      }
      if (bytesRead === 0) {
        this.push(null)
        return
      }
      this.retryDelay = INITIAL_RETRY_MS
      this.push(buffer.subarray(0, bytesRead))
    })
  }

  private scheduleRetry(): void {
    if (this.retry !== undefined || this.closing) return
    const delay = this.retryDelay
    this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_MS)
    this.retry = setTimeout(() => {
      this.retry = undefined
      if (!this.pending) {
        this.pending = true
        this.readNext()
      }
    }, delay)
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.closing = true
    if (this.retry !== undefined) clearTimeout(this.retry)
    close(this.fd, (closeError) => {
      callback(error ?? closeError ?? null)
    })
  }
}

/**
 * Replace Bun's `tty.ReadStream` with the EAGAIN-retrying PTY reader before node-pty loads.
 * Bun emits EAGAIN and closes the descriptor on a non-blocking PTY master, which terminates
 * the child with SIGHUP; Node's stream waits for the next readable event instead.
 * @returns nothing; repeated calls keep the same reader installed.
 */
export function installBunPtyReadStream(): void {
  if (typeof (process.versions as NodeJS.ProcessVersions & { bun?: string }).bun !== 'string') return
  const tty = createRequire(import.meta.url)('node:tty') as { ReadStream?: unknown }
  if (tty.ReadStream === BunPtyReadStream) return
  tty.ReadStream = BunPtyReadStream
}
