import { createHmac } from "node:crypto"
import { periodName } from "./alerts.js"

// Never treat a browser-supplied hook as a general-purpose HTTP target.
export function validWebhook(url) {
  return typeof url === "string" && /^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]{16,128}$/.test(url)
}

function plain(value) {
  // A text message can still contain Feishu's <at ...> markup.
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replaceAll("<", "＜").replaceAll(">", "＞").trim()
}

function usage(label, { used, cap }, format) {
  const pct = cap ? (used / cap * 100).toFixed(2).replace(/\.?0+$/, "") : "—"
  return label + "　" + format(used) + " / " + format(cap) + "（" + pct + "%），剩余 " + format(Math.max(0, cap - used))
}

export function feishuText(rule, snapshot, events) {
  const spent = events.some(e => e.stage === 2)
  const lines = ["[Magpie 额度提醒] " + (spent ? "额度耗尽" : "用量预警") + " · " + plain(snapshot.name).slice(0, 100),
    "密钥尾号 " + rule.id.slice(-6) + (events.some(e => e.stage === 1) ? "　预警阈值 " + rule.warnAt + "%" : "")]
  for (const { limit, stage } of events) {
    const { tokens, cost, stop, period, models, reset } = limit
    lines.push("", plain(periodName(period)) + (stage === 2 ? " · 已耗尽" : " · 已达预警线") +
      (models ? "（" + plain(models).slice(0, 120) + "）" : ""))
    if (tokens.capped) lines.push(usage("Token", tokens, n => n.toLocaleString("en-US")))
    if (cost.capped) lines.push(usage("预估费用", cost, n => "$" + n.toFixed(2)))
    if (stop && stop.used !== null) lines.push("账号用量 " + stop.used + "%，停用线 " + stop.cap + "%，剩余 " + Math.max(0, stop.cap - stop.used) + " 个百分点")
    lines.push(period === "total" ? "需手动重置" : reset ? "下次重置 " + reset + "（网关时间）" : "重置时间暂时未知")
  }
  return lines.join("\n")
}

const errors = new Map([
  [19001, "飞书 Webhook 无效或已失效，请检查机器人地址。"],
  [19021, "飞书签名校验失败，请检查签名密钥和网关系统时间。"],
  [19022, "飞书拒绝了网关的出口 IP，请检查机器人白名单。"],
  [19024, "未匹配飞书机器人的安全关键词，请检查自定义关键词。"],
])
export class FeishuError extends Error {}

export async function sendFeishu({ webhook, secret, keyword }, message, { request = fetch, now = Date.now } = {}) {
  if (!validWebhook(webhook)) throw new FeishuError("请填写飞书自定义机器人 Webhook 地址。")
  const text = (keyword ? plain(keyword) + " " : "") + message
  const payload = { msg_type: "text", content: { text: text.length > 5800 ? text.slice(0, 5760) + "\n更多窗口请在 Magpie 查看。" : text } }
  if (secret) {
    payload.timestamp = String(Math.floor(now() / 1000))
    payload.sign = createHmac("sha256", payload.timestamp + "\n" + secret).digest("base64")
  }
  let data
  try {
    const response = await request(webhook, {
      method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" },
      redirect: "error", credentials: "omit", signal: AbortSignal.timeout(8000), body: JSON.stringify(payload),
    })
    if (!response.ok) throw new Error()
    data = await response.json()
  } catch {
    // Fetch errors and remote responses may contain the full URL.
    throw new FeishuError("飞书请求失败，请检查机器人地址和网关网络。")
  }
  const code = data?.code ?? data?.StatusCode
  if (code !== 0) throw new FeishuError(errors.get(code) ?? "飞书未确认接收，请检查机器人设置和发送频率。")
}
