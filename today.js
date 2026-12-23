import { Agent, get } from "node:http"
import { isIP } from "node:net"
import { isKeyId } from "./limits.js"

const MAX_BYTES = 8 * 1024 * 1024
const TIMEOUT_MS = 5000

function failed() {
  return new Error("无法读取本机 Magpie 的今日用量")
}

function endpoint() {
  const address = process.env.MAGPIE_ADDR ?? "127.0.0.1:3425"
  const match = /^(\[[a-f\d:]+\]|[\d.]+):(\d{1,5})$/i.exec(address)
  if (!match || match[0] !== address) throw failed()
  const [, host, rawPort] = match
  const port = Number(rawPort)
  if (port < 1 || port > 65535) throw failed()
  if (isIP(host) === 4 && host.startsWith("127.")) return { hostname: host, port }
  if (host.startsWith("[") && new URL(`http://${host}`).hostname === "[::1]") {
    return { hostname: "::1", port }
  }
  throw failed()
}

async function summary(address) {
  // A dedicated direct agent keeps this request independent of global proxies.
  const agent = new Agent({ keepAlive: false, proxyEnv: {} })
  try {
    return await new Promise((resolve, reject) => {
      const request = get({
        ...address,
        agent,
        path: "/v1/magpie/usage?period=today",
        headers: { accept: "application/json", "accept-encoding": "identity" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }, response => {
        response.on("error", reject)
        response.on("aborted", () => reject(failed()))
        if (response.statusCode !== 200 || Number(response.headers["content-length"]) > MAX_BYTES) {
          reject(failed())
          response.destroy()
          return
        }
        const chunks = []
        let bytes = 0
        response.on("data", chunk => {
          if (bytes + chunk.length > MAX_BYTES) {
            reject(failed())
            response.destroy()
            return
          }
          bytes += chunk.length
          chunks.push(chunk)
        })
        response.on("end", () => resolve(Buffer.concat(chunks, bytes)))
      })
      request.on("error", reject)
    })
  } finally {
    agent.destroy()
  }
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0
}

export async function readToday() {
  try {
    const { callerKeys, period } = JSON.parse(await summary(endpoint()))
    if (!Array.isArray(callerKeys) || (period !== undefined && period !== "today")) throw failed()
    const usage = new Map()
    for (const { callerKeyId, input, output, cost, unpriced } of callerKeys) {
      if (typeof callerKeyId !== "string") throw failed()
      // Historical rows can carry identifiers that are no longer selectable.
      if (callerKeyId.length !== 24 || !isKeyId(callerKeyId)) continue
      // The Usage page's Totals.Tokens() counts input plus output, cache aside.
      const tokens = input + output
      if (!isCount(input) || !isCount(output) || !isCount(tokens) || !isCount(unpriced)
        || !Number.isFinite(cost) || cost < 0 || usage.has(callerKeyId)) throw failed()
      usage.set(callerKeyId, { tokens, cost, unpriced })
    }
    return usage
  } catch {
    throw failed()
  }
}
