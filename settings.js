import { randomUUID } from "node:crypto"
import { parseOptions } from "./options.js"
import { listKeys } from "./catalog.js"
import { createUsageReader } from "./usage.js"
import { loadVault, saveVault } from "./vault.js"
import { sendMail } from "./mail.js"
import { sendFeishu, validWebhook, FeishuError } from "./feishu.js"
import { PRESETS } from "./vendor/smtp.js"

export class PageError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function requireValue(ok, message) {
  if (!ok) throw new PageError(400, message)
}

function shape(o, fields) {
  return o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).every(k => fields.includes(k))
}

// Use NetEase's alternate implicit TLS submission port for the web preset.
// Keep custom servers and legacy Mail Watch settings unchanged.
function webSmtp(smtp) {
  return smtp.preset === "163" ? { ...smtp, port: 994 } : smtp
}

function runtime({ settings, appCode, feishu }) {
  const { enabled, mailEnabled = true, feishuEnabled = false, feishuKeyword, ...config } = settings
  if (mailEnabled) config.smtp = webSmtp(config.smtp)
  const parsed = parseOptions(config, { MAGPIE_KEY_ALERTS_SMTP_PASS: appCode },
    { allowEmptyRules: !enabled, mailEnabled })
  if (feishuEnabled) {
    if (!validWebhook(feishu?.webhook)) throw new Error("飞书机器人配置无效")
    parsed.feishu = { ...feishu, keyword: feishuKeyword }
  }
  return enabled ? parsed : null
}

// Robot credentials are siblings of settings inside the encrypted document.
// Only presence flags are exposed to the browser, even after a successful save.
function robot(body, saved, settings) {
  const { webhook = "", secret = "", signed = !!saved?.feishu?.secret, removeFeishu = false } = body
  requireValue(typeof webhook === "string" && typeof secret === "string" &&
    typeof signed === "boolean" && typeof removeFeishu === "boolean", "请检查飞书机器人设置。")
  if (removeFeishu) {
    requireValue(!settings.feishuEnabled && !webhook && !secret, "请先关闭飞书群通知，再移除机器人。")
    delete settings.feishuKeyword
    return
  }
  const url = webhook.trim() || saved?.feishu?.webhook
  if (!url && !settings.feishuEnabled && !signed && !secret && !settings.feishuKeyword) return
  requireValue(validWebhook(url), "请填写飞书自定义机器人提供的完整 Webhook 地址。")
  const same = url === saved?.feishu?.webhook
  const key = signed ? secret.trim() || (same && saved.feishu.secret) : ""
  requireValue(!signed || (key && key.length <= 256 && !/[\s\x00-\x1f\x7f]/u.test(key)),
    "开启签名校验或更换机器人后，请填写对应的签名密钥。")
  requireValue(signed || !secret, "填写密钥前请打开签名校验。")
  return { webhook: url, ...(key ? { secret: key } : {}) }
}

function validated(body, saved, catalog) {
  requireValue(shape(body.settings, ["enabled", "intervalSeconds", "smtp", "to", "keys",
    "mailEnabled", "feishuEnabled", "feishuKeyword"]), "请检查提醒设置。")
  const settings = { ...body.settings }
  const { enabled, mailEnabled = true, feishuEnabled = false, feishuKeyword = "", smtp, keys } = settings
  requireValue([enabled, mailEnabled, feishuEnabled].every(v => typeof v === "boolean"), "请检查通知渠道。")
  requireValue(!enabled || mailEnabled || feishuEnabled, "请至少启用一种通知渠道。")
  requireValue(typeof feishuKeyword === "string" && feishuKeyword.length <= 40 &&
    !/[\x00-\x1f\x7f<>\u2028\u2029]/u.test(feishuKeyword), "飞书关键词请使用 40 字以内的单行文本。")
  if (saved?.feishu && !Object.hasOwn(settings, "feishuEnabled")) {
    throw new PageError(409, "请刷新页面后再保存通知设置。")
  }
  const document = { settings, version: randomUUID(), feishu: robot(body, saved, settings) }
  requireValue(Array.isArray(keys), "请检查所选密钥。")
  if (mailEnabled) {
    requireValue(shape(smtp, ["preset", "user"]) && typeof smtp.preset === "string" &&
      Object.hasOwn(PRESETS, smtp.preset), "请选择支持的邮箱服务。")
    requireValue(typeof smtp.user === "string" && /^[^\s<>@]+@[^\s<>@]+$/.test(smtp.user), "请填写正确的发件邮箱。")
    requireValue(typeof body.appCode === "string" && body.appCode.length <= 1024, "请检查授权码。")
    const same = saved?.settings.smtp?.user === smtp.user && saved.settings.smtp.preset === smtp.preset
    document.appCode = body.appCode || (same && saved.appCode)
    requireValue(document.appCode && document.appCode.trim(), "首次设置或更改发件邮箱时，请重新输入授权码。")
  } else {
    // Retain the last verified mail settings while sending to Feishu only.
    delete settings.smtp
    delete settings.to
    if (saved?.settings.smtp) {
      settings.smtp = saved.settings.smtp
      document.appCode = saved.appCode
      if (saved.settings.to) settings.to = saved.settings.to
    }
    const previousTo = new Map(saved?.settings.keys.map(k => [k.id, k.to]))
    settings.keys = keys.map(rule => {
      requireValue(shape(rule, ["id", "warnAt", "exhausted", "to"]), "请检查所选密钥。")
      const { to, ...rest } = rule
      const prior = previousTo.get(rule.id)
      return prior ? { ...rest, to: prior } : rest
    })
  }
  const available = new Set(catalog.filter(k => k.enabled && k.limited).map(k => k.id))
  const previous = new Set(saved?.settings.keys.map(k => k.id))
  for (const rule of keys) {
    requireValue(rule && (available.has(rule.id) || previous.has(rule.id)), "所选密钥已不可用或没有设置额度，请刷新后重试。")
  }
  requireValue(!settings.enabled || keys.some(rule => available.has(rule.id)), "请至少选择一把已启用且已设额度的密钥。")
  let parsed
  try {
    parsed = runtime(document)
  } catch {
    throw new PageError(400, "请检查发件邮箱、收件人、预警阈值和检查间隔。每把密钥需至少启用一种提醒。")
  }
  return { document, parsed }
}

export async function createSettings(dir, legacy, activate, {
  catalog = listKeys, deliver = sendMail, post = sendFeishu, now = Date.now, usageOptions,
} = {}) {
  let saved = await loadVault(dir)
  if (saved) activate(runtime(saved))
  else if (legacy?.keys) activate(parseOptions(legacy))
  else activate(null)

  function view() {
    const prior = legacy?.keys ? {
      enabled: true, smtp: { user: legacy.smtp?.user ?? "", preset: legacy.smtp?.preset ?? "qq" },
      to: legacy.to ?? [], keys: legacy.keys, intervalSeconds: legacy.intervalSeconds ?? 120,
    } : null
    return { version: saved?.version ?? "", hasPassword: Boolean(saved?.appCode),
      hasWebhook: Boolean(saved?.feishu?.webhook), hasSecret: Boolean(saved?.feishu?.secret),
      settings: saved?.settings ?? prior, legacy: !saved && Boolean(prior) }
  }

  async function keys(onLimit) {
    try { return await catalog(onLimit) }
    catch { throw new PageError(503, "暂时无法读取网关密钥，请稍后刷新。") }
  }

  const usage = createUsageReader(keys, { now, ...usageOptions })
  let changing = false
  let testAt = -Infinity, robotTestAt = -Infinity
  return async function handle(action, body) {
    if (action === "read") {
      const data = body?.dashboard === true ? await usage.open(body.fresh === true) : { catalog: await keys() }
      return { ...data, ...view() }
    }
    if (action === "usage") return usage()
    if (!body || body.version !== (saved?.version ?? "")) {
      throw new PageError(409, "配置已在别处更新，请重新加载页面后再操作。")
    }
    if (changing) throw new PageError(409, "正在处理上一次操作，请稍后再试。")
    changing = true
    try {
      if (action === "test-feishu") {
        requireValue(saved?.feishu?.webhook, "请先保存飞书机器人地址。")
        if (now() - robotTestAt < 60_000) throw new PageError(429, "飞书测试消息每分钟最多发送一次，请稍后重试。")
        robotTestAt = now()
        try {
          await post({ ...saved.feishu, keyword: saved.settings.feishuKeyword },
            "[Magpie 额度提醒] 飞书通知测试\n机器人已连接。这是一条测试消息，无需处理。")
        } catch (error) {
          throw new PageError(502, error instanceof FeishuError ? error.message : "测试失败，请核对飞书机器人和网络设置。")
        }
        return { ok: true }
      }
      if (action === "test") {
        requireValue(saved?.settings.smtp && saved.appCode, "请先保存发件邮箱设置。")
        if (now() - testAt < 60_000) throw new PageError(429, "测试邮件每分钟最多发送一次，请稍后重试。")
        testAt = now()
        const smtp = { ...webSmtp(saved.settings.smtp), pass: saved.appCode }
        try {
          await deliver(smtp, [smtp.user], { subject: "[Magpie] 额度提醒测试",
            text: "这是一封测试邮件，发件邮箱已成功连接。实际额度通知将按每把网关密钥的收件人设置发送。" })
        } catch {
          throw new PageError(502, "测试发送失败，请核对邮箱服务、SMTP 授权码和服务器网络。")
        }
        return { ok: true }
      }
      if (action !== "save") throw new PageError(404, "不支持的操作。")
      const current = await keys()
      const { document, parsed } = validated(body, saved, current)
      await saveVault(dir, document)
      saved = document
      activate(parsed)
      return { ...view(), catalog: current }
    } finally {
      changing = false
    }
  }
}
