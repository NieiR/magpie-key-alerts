import { isKeyId } from "./limits.js"
import { validateMail } from "./mail.js"

function fields(value, allowed, label) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) {
    throw new Error(label + " 格式错误或包含未知字段")
  }
}

function recipients(to) {
  if (!Array.isArray(to) || !to.length || to.some(s => typeof s !== "string" || /[\r\n<>]/.test(s))) {
    throw new Error("to 需要填写非空的邮箱地址数组")
  }
  return [...new Set(to.map(s => s.trim()))]
}

function parseSmtp(input, env) {
  fields(input.smtp, ["host", "port", "preset", "user", "passEnv", "from", "secure"], "smtp")
  const { passEnv = "MAGPIE_KEY_ALERTS_SMTP_PASS", ...smtp } = input.smtp
  if (smtp.user != null) {
    if (typeof passEnv !== "string" || !/^[A-Za-z_][A-Za-z_0-9]*$/.test(passEnv) || !Object.hasOwn(env, passEnv) || !env[passEnv]) {
      throw new Error("请检查 smtp.passEnv 指定的 SMTP 密码环境变量")
    }
    smtp.pass = env[passEnv]
  } else if (!smtp.from || input.smtp.passEnv !== undefined) {
    throw new Error("免认证 SMTP 需要填写 from 并移除 passEnv")
  }
  if (input.to !== undefined) validateMail(smtp, recipients(input.to))
  else if (!input.keys.length) validateMail(smtp, [smtp.user ?? smtp.from])
  return smtp
}

export function parseOptions(input, env = process.env, { allowEmptyRules = false, mailEnabled = true } = {}) {
  fields(input, ["smtp", "to", "keys", "intervalSeconds"], "插件选项")
  const { intervalSeconds = 120, keys } = input
  if (!Number.isInteger(intervalSeconds) || intervalSeconds < 30 || intervalSeconds > 3600) {
    throw new Error("intervalSeconds 必须是 30 到 3600 的整数")
  }
  if (!Array.isArray(keys) || (!allowEmptyRules && !keys.length)) {
    throw new Error("keys 需要至少一条规则")
  }
  const smtp = mailEnabled ? parseSmtp(input, env) : null

  const rules = new Map()
  for (const [i, key] of keys.entries()) {
    const label = "keys[" + i + "]"
    fields(key, ["id", "warnAt", "exhausted", "to"], label)
    const { id, warnAt = 80, exhausted = true, to = input.to } = key
    if (!isKeyId(id) || rules.has(id)) throw new Error(label + " 需要唯一的 24 位小写十六进制密钥 ID")
    if (warnAt !== false && (!Number.isInteger(warnAt) || warnAt < 1 || warnAt > 99)) {
      throw new Error(label + " 的 warnAt 必须为 1 到 99 的整数或 false")
    }
    if (typeof exhausted !== "boolean" || (!exhausted && !warnAt)) {
      throw new Error(label + " 至少需要启用预警或耗尽通知之一")
    }
    const addresses = mailEnabled ? recipients(to) : []
    if (mailEnabled) validateMail(smtp, addresses)
    rules.set(id, { id, warnAt, exhausted, to: addresses })
  }
  return { smtp, intervalSeconds, rules }
}
