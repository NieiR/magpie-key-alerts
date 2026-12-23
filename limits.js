import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)

// Magpie creates a gateway key ID from 12 random bytes. This argument must
// never be a bearer token, a key name or a CLI option.
export function isKeyId(id) {
  return typeof id === "string" && /^[a-f0-9]{24}$/.test(id)
}

export async function readLimits(id, { timeout = 20_000 } = {}) {
  if (!isKeyId(id)) throw new Error("invalid key ID")
  const exe = process.env.MAGPIE_EXE || (process.platform === "win32" ? "magpie.exe" : "magpie")
  let output
  try {
    const { stdout } = await run(exe, ["gateway-key", "limit", id, "list"], {
      windowsHide: true, timeout, maxBuffer: 256 * 1024, encoding: "utf8",
    })
    output = stdout
  } catch {
    // execFile errors may include the command and both output streams.
    throw new Error("gateway-key limit failed")
  }
  return parseLimits(output, id)
}

function invalid() {
  throw new Error("unrecognized gateway-key limit output")
}

function measurement(line, type) {
  const match = type === "Tokens"
    ? /^Tokens\s+(\d+) used(?: of (\d+), (\d+) left|, no cap)(?: \(.*\))?$/.exec(line)
    : /^Cost\s+\$(\d+\.\d+) used(?: of \$(\d+\.\d+), \$(\d+\.\d+) left|, no cap) \(.*\)$/.exec(line)
  if (!match) invalid()
  const used = Number(match[1])
  const cap = Number(match[2] ?? 0)
  const left = match[3] === undefined ? null : Number(match[3])
  if (![used, cap, left ?? 0].every(Number.isFinite)) invalid()
  const unpriced = Number(/, (\d+) calls without a known price/.exec(line)?.[1] ?? 0)
  return { used, cap, left, capped: match[2] !== undefined, unpriced }
}

// The CLI reports cost to cents and the stop percentage as an integer.
// Never infer "spent" by rounding a near-limit reading up to 100%.
export function parseLimits(output, id) {
  const lines = output.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  if (lines.length === 1 && lines[0].endsWith(": no limit")) return { name: "", limits: [] }
  const header = /^Key\s+(.+) \(([0-9a-f]{24})\)$/.exec(lines.shift())
  if (!header || header[2] !== id) invalid()

  const limits = []
  while (lines.length) {
    if (/^Limit \d+\s+/.test(lines[0])) lines.shift()
    let models = ""
    if (/^Models\s/.test(lines[0])) {
      const scope = /^Models\s+(.+): only their calls count,/.exec(lines.shift())
      if (!scope) invalid()
      models = scope[1]
    }
    const window = /^Window\s+this (.+), (\d{4}-\d\d-\d\d \d\d:\d\d) – (\d{4}-\d\d-\d\d \d\d:\d\d|when the account's window resets .+) \(local time\)$/.exec(lines.shift())
    if (!window) invalid()
    const [, period, start, end] = window
    const tokens = measurement(lines.shift(), "Tokens")
    const cost = measurement(lines.shift(), "Cost")
    let stop
    if (/^Stop\s/.test(lines[0])) {
      const match = /^Stop\s+at (\d+)% of the account's window, (?:(\d+)% used as last read|whose use can't be read now .+)$/.exec(lines.shift())
      if (!match) invalid()
      stop = { cap: Number(match[1]), used: match[2] === undefined ? null : Number(match[2]) }
    }
    const state = /^State\s+(open|spent: .+)$/.exec(lines.shift())
    if (!state || (!tokens.capped && !cost.capped && !stop)) invalid()
    // Unknown account use also blocks requests. That alone is not exhaustion.
    const unknown = stop?.used === null
    const spent = state[1] !== "open" && (!unknown ||
      (tokens.capped && tokens.used >= tokens.cap) || (cost.capped && cost.used > cost.cap))
    const reset = end.startsWith("when ") ? null : end
    limits.push({ period, start, reset, models, tokens, cost, stop, spent })
  }
  if (!limits.length) invalid()
  return { name: header[1], limits }
}
