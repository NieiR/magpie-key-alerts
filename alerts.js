import { createHash } from "node:crypto"

function ratio(limit) {
  const { tokens, cost, stop } = limit
  return Math.max(
    tokens.cap ? tokens.used / tokens.cap : 0,
    cost.cap ? cost.used / cost.cap : 0,
    stop?.cap && stop.used !== null ? stop.used / stop.cap : 0,
  )
}

function stageFor(rule, limit) {
  if (limit.spent) return rule.exhausted ? 2 : 0
  if (rule.warnAt && ratio(limit) >= rule.warnAt / 100) return 1
  return 0
}

function fingerprint(parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex")
}

// Scope, start and period identify the budget even if a different limit
// is removed. Keep recipients independent so a failed send can retry alone.
export function plan(rule, snapshot, sent = {}, destinations = rule.to) {
  const current = {}
  const deliveries = []
  for (const address of destinations) {
    const events = []
    for (const limit of snapshot.limits) {
      const scope = limit.models.toLowerCase().split(", ").sort()
      const key = fingerprint([rule.id, address, limit.period, limit.start, scope])
      if (sent[key]) current[key] = sent[key]
      const stage = stageFor(rule, limit)
      if (stage > (current[key] ?? 0)) events.push({ key, stage, limit })
    }
    if (events.length) deliveries.push({ address, events })
  }
  return { current, deliveries }
}

const periods = { day: "每日", week: "每周", month: "每月", total: "累计" }
export function periodName(period) {
  // Account window names in the CLI contain the upstream login.
  if (period.endsWith(" window")) return "跟随订阅账号的额度周期"
  return periods[period] ?? period.replace(/(\d+)-hour cycle/, "每 $1 小时").replace(/(\d+)-day cycle/, "每 $1 天")
}

function showUsage(name, used, cap) {
  return name + "　" + used + " / " + cap
}

function block({ limit, stage }) {
  const { period, start, reset, models, tokens, cost, stop } = limit
  const title = periodName(period) + "额度" + (stage === 2 ? "已耗尽" : "预警")
  const lines = [title + (models ? "（仅限 " + models + "）" : "")]
  if (tokens.capped) lines.push(showUsage("Token", tokens.used.toLocaleString("en-US"), tokens.cap.toLocaleString("en-US")))
  if (cost.capped) lines.push(showUsage("预估费用", "$" + cost.used.toFixed(2), "$" + cost.cap.toFixed(2)))
  if (stop && stop.used !== null) lines.push(showUsage("账号用量 / 停用线", stop.used + "%", stop.cap + "%"))
  lines.push("开始时间　" + start)
  lines.push("重置时间　" + (period === "total" ? "需手动重置" : reset ?? "暂时未知"))
  return lines.join("\n")
}

export function makeMail(rule, snapshot, events) {
  const name = snapshot.name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim()
  const spent = events.some(e => e.stage === 2)
  const headline = spent ? "网关额度耗尽" : "网关额度预警"
  const lines = ["网关密钥　" + name + "（ID 尾号 " + rule.id.slice(-6) + "）"]
  if (events.some(e => e.stage === 1)) lines.push("预警阈值　" + rule.warnAt + "%")
  lines.push("", events.map(block).join("\n\n"), "", "时间以网关所在机器的本地时间为准。")
  return { subject: "[Magpie] " + headline + " · " + name, text: lines.join("\n") }
}
