import { periodName } from "./alerts.js"
import { readLimits } from "./limits.js"
import { readToday } from "./today.js"

function metric(kind, { cap, used, left, unpriced = 0 }) {
  const ratio = used === null || !cap ? null : used / cap
  return { kind, used, cap, left, percent: ratio === null ? null : ratio * 100, unpriced }
}

export function describeLimit({ period, reset, models, tokens, cost, stop, spent }) {
  // The CLI prints dates in the local zone of this process. Send an instant,
  // never a timezone-less string for the browser to reinterpret.
  const manual = period === "total"
  const end = !manual && reset ? Date.parse(reset.replace(" ", "T") + ":00") : NaN
  const metrics = []
  if (tokens.capped) metrics.push(metric("tokens", tokens))
  if (cost.capped) metrics.push(metric("cost", cost))
  if (stop) metrics.push(metric("stop", { ...stop,
    left: stop.used === null ? null : Math.max(0, stop.cap - stop.used) }))
  // Never put the account login from the raw period in a page response.
  const account = / (\d+[hdw]) window$/.exec(period)
  const label = account ? "账号周期 " + account[1] :
    /^(?:day|week|month|total|\d+-(?:hour|day) cycle)$/.test(period) ? periodName(period) : "订阅周期"
  return { label, models, manual, resetAt: Number.isFinite(end) ? end : null, metrics, spent }
}

// Only read the IDs from the gateway's own catalog. The page does not need
// any SMTP settings, upstream accounts, or CLI diagnostics to show usage.
export function createUsageReader(catalog, { read = readLimits, today = readToday, now = Date.now } = {}) {
  let pending
  async function collect() {
    const keys = await catalog()
    const result = {}
    const limited = keys.filter(k => k.limited)
    const unlimited = keys.filter(k => !k.limited)
    async function daily() {
      if (!unlimited.length) return
      let totals
      try { totals = await today() } catch {}
      for (const { id } of unlimited) {
        const usage = totals?.get(id) ?? { tokens: 0, cost: 0, unpriced: 0 }
        result[id] = { today: totals ? usage : null }
      }
    }

    // Bound subprocess fanout even if several administrators open the page.
    let next = 0
    async function worker() {
      while (next < limited.length) {
        const { id } = limited[next++]
        try {
          const { limits } = await read(id, { timeout: 8000 })
          result[id] = limits.length ? { windows: limits.map(describeLimit) } : null
        } catch { result[id] = null }
      }
    }
    await Promise.all([daily(), worker(), worker()])
    return { keys: result, updatedAt: now() }
  }
  return function usage() {
    if (!pending) pending = collect().finally(() => { pending = undefined })
    return pending
  }
}
