// The --max-log sink: the workload writes into a pipe and only the runner writes
// output.log. The file keeps the first `limit` bytes plus a rolling tail, with a line
// between them counting what was dropped. Positions here are positions in the workload's
// whole output, so --notify-on and checkpoints also work on bytes the file no longer has.
import { execFileSync } from 'node:child_process'
import { closeSync, constants, ftruncateSync, mkdtempSync, openSync, rmSync, writeSync } from 'node:fs'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const TAIL_KEEP_BYTES = 64 * 1024
const LINE_HOLD_BYTES = 16 * 1024
// After the command and its process group are gone only an escaped descendant can still
// hold the pipe open; it must not delay the terminal message forever.
const DRAIN_MS = 1000

export const truncationLine = (dropped) => `\n[bg-task: log truncated by --max-log, ${dropped} bytes dropped here]\n`

// A named pipe, not stdio: 'pipe': Node's is a socket, which breaks `> /dev/stderr` on
// Linux, and two of them would lose the order of stdout and stderr. Made in the local
// temp dir because shared storage may not support FIFOs.
function openPipe() {
  const dir = mkdtempSync(join(tmpdir(), 'bg-task-pipe-'))
  try {
    const path = join(dir, 'log')
    execFileSync('mkfifo', ['-m', '600', path], { stdio: 'ignore' })
    const readFd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    return { readFd, writeFd: openSync(path, 'w') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// `onLines` receives every byte exactly once, cut at line ends where possible.
export function createCappedLog(path, limit, { onLines = () => {}, onError = () => {} } = {}) {
  const { readFd, writeFd } = openPipe()
  const file = openSync(path, 'w')
  const ring = []          // the latest output, at least TAIL_KEEP_BYTES of it
  let ringStart = 0        // position of ring[0]
  let total = 0
  let head = 0             // bytes of the beginning already in the file
  let dirty = false
  let held = Buffer.alloc(0)
  let failed = false

  // A full disk must not kill the runner: keep draining so the command keeps running.
  const write = (buf, at) => {
    try {
      for (let done = 0; done < buf.length;) done += writeSync(file, buf, done, buf.length - done, at + done)
      return true
    } catch (e) {
      if (!failed) { failed = true; onError(e) }
      return false
    }
  }

  const slice = (from, to) => {
    const parts = []
    let at = ringStart
    for (const chunk of ring) {
      if (at < to && at + chunk.length > from) parts.push(chunk.subarray(Math.max(0, from - at), to - at))
      at += chunk.length
    }
    return Buffer.concat(parts)
  }

  const releaseLines = () => {
    if (held.length) onLines(held)
    held = Buffer.alloc(0)
  }

  const append = (chunk) => {
    if (head < limit && head === total) {
      const part = chunk.subarray(0, limit - head)
      if (write(part, head)) head += part.length
    }
    ring.push(chunk)
    total += chunk.length
    while (total - ringStart - ring[0].length >= TAIL_KEEP_BYTES) ringStart += ring.shift().length
    if (total > head) dirty = true
    held = Buffer.concat([held, chunk])
    const cut = held.lastIndexOf(0x0a) + 1
    if (cut) {
      onLines(held.subarray(0, cut))
      held = held.subarray(cut)
    }
    if (held.length > LINE_HOLD_BYTES) releaseLines()
  }

  const dropped = () => Math.max(0, total - TAIL_KEEP_BYTES - head)

  const persist = () => {
    if (!dirty) return
    const lost = dropped()
    const data = Buffer.concat([
      Buffer.from(lost ? truncationLine(lost) : ''),
      slice(head + lost, total),
    ])
    if (!write(data, head)) return
    try { ftruncateSync(file, head + data.length) } catch { /* reported by the next write */ }
    dirty = false
  }

  const reader = new Socket({ fd: readFd, readable: true, writable: false })
  const ended = new Promise((resolve) => reader.once('close', resolve))
  reader.on('data', append)
  reader.on('error', onError)

  return {
    writeFd,
    append,
    persist,
    releaseLines,
    get total() { return total },
    get dropped() { return dropped() },
    tail: (bytes) => slice(Math.max(0, total - bytes), total).toString('utf8'),
    // Same result shape as the runner's deltaOf.
    delta(fromOffset, cap, end = Infinity) {
      const size = Math.min(total, end)
      if (size <= fromOffset) return { text: '', truncated: false, size }
      const start = Math.max(fromOffset, size - cap)
      return { text: slice(start, size).toString('utf8'), truncated: start > fromOffset, size, start }
    },
    async close() {
      const timer = setTimeout(() => reader.destroy(), DRAIN_MS)
      await ended
      clearTimeout(timer)
      releaseLines()
      persist()
      closeSync(file)
    },
  }
}
