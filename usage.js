import { setTimeout as delay } from "node:timers/promises"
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

// The list already contains usage for common, unscoped limits. Only accept
// whole, known rows. Never forward the raw column (it can contain a login).
// The detailed CLI has the actual remaining cents, reset and unpriced calls.
export function previewLimits(text) {
  const windows = []
  for (const part of text.split("; ")) {
    const match = /^(?:(\d+)\/(\d+) tokens )?(?:\$(\d+\.\d{2})\/\$(\d+\.\d{2}) )?(?:per (day|week|month)|in (total))( \(spent until \d\d-\d\d \d\d:\d\d\))?$/.exec(part)
    if (!match) return
    const [, count, max, dollars, price, period, total, spent] = match
    const metrics = []
    if (count) {
      const used = Number(count), cap = Number(max)
      if (!Number.isSafeInteger(used) || !Number.isSafeInteger(cap) || !cap) return
      metrics.push(metric("tokens", { used, cap, left: Math.max(0, cap - used) }))
    }
    if (dollars) {
      const used = Number(dollars), cap = Number(price)
      if (!Number.isFinite(used) || !Number.isFinite(cap) || !cap) return
      metrics.push(metric("cost", { used, cap, left: null }))
    }
    if (!metrics.length) return
    windows.push({ label: periodName(period || total), models: "", manual: !!total,
      resetAt: null, metrics, spent: !!spent, preview: true })
  }
  return { windows }
}

// Only read the IDs from the gateway's own catalog. The page does not need
// any SMTP settings, upstream accounts, or CLI diagnostics to show usage.
export function createUsageReader(catalog, { read = readLimits, today = readToday, now = Date.now } = {}) {
  let pending, cached
  async function collect(keys, batch) {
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
        if (totals) batch.preview[id] = result[id]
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
    if (unlimited.length) batch.daily = daily()
    await Promise.all([batch.daily, worker(), worker()])
    return { keys: result, updatedAt: now() }
  }
  // The opening request and its follow-up share one scan. Start the slow
  // detail reads while the browser is still receiving the first response.
  function scan(fresh) {
    if (pending) return pending
    if (!fresh && cached && now() < cached.until) return cached
    cached = undefined
    const preview = {}
    const batch = { preview }
    batch.catalog = Promise.resolve().then(() => catalog((id, text) => {
      const data = previewLimits(text)
      if (data) preview[id] = data
    }))
    batch.details = batch.catalog.then(keys => collect(keys, batch))
    pending = batch
    batch.details.then(data => {
      pending = undefined
      batch.result = data
      batch.until = data.updatedAt + 15_000
      for (const value of Object.values(data.keys)) {
        if (!value || value.today === null) return
        for (const win of value.windows ?? []) {
          if (win.resetAt !== null) batch.until = Math.min(batch.until, win.resetAt)
        }
      }
      cached = batch
    }, () => { pending = undefined })
    return batch
  }
  function usage() { return scan(false).details }
  usage.open = async fresh => {
    const batch = scan(fresh)
    const catalog = await batch.catalog
    // Include fast loopback totals in the first paint, but don't let a
    // stalled usage endpoint hold up the keys with limits.
    if (!batch.result && batch.daily) await Promise.race([batch.daily, delay(80)])
    return batch.result ? { catalog, usage: batch.result } : { catalog, preview: batch.preview }
  }
  return usage
}
