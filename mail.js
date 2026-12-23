import { isIP } from "node:net"
import { resolveSmtp, send } from "./vendor/smtp.js"
import { message } from "./vendor/message.js"

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u
const DOT_ATOM = /^[a-z\d!#$%&'*+\/=?^_`{|}~-]+(?:\.[a-z\d!#$%&'*+\/=?^_`{|}~-]+)*$/i
const HOST_LABEL = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i

function isHostname(value) {
  return value.length <= 253
    && !CONTROL.test(value)
    && value.replace(/\.$/, "").split(".").every(label => HOST_LABEL.test(label))
}

function normalizeAddress(value, field) {
  const invalid = () => new Error(`${field} must contain a valid mail address`)
  if (typeof value !== "string" || CONTROL.test(value)) throw invalid()

  const match = /^(?:([^<>]*)<([^<>]+)>|([^<>]+))$/u.exec(value.trim())
  if (!match) throw invalid()
  const address = (match[2] ?? match[3]).trim()
  const at = address.lastIndexOf("@")
  const local = address.slice(0, at)
  if (at < 1 || local.length > 64 || address.length > 254
    || !DOT_ATOM.test(local) || !isHostname(address.slice(at + 1))) throw invalid()

  const display = match[1]?.trim()
  if (!display) return address
  const name = /^"([^"]+)"$/u.exec(display)?.[1] ?? display
  if (name.length > 254 || /["\\]/u.test(name)) throw invalid()
  return `${name} <${address}>`
}

function validatedConfig(smtp, to) {
  if (!smtp || typeof smtp !== "object" || Array.isArray(smtp)) {
    throw new Error("smtp must be a configuration object")
  }
  const { host, port, preset, secure, insecure, user, pass, from } = smtp
  if (preset != null && (typeof preset !== "string" || CONTROL.test(preset))) {
    throw new Error("smtp.preset must be a string")
  }
  if (host != null && (typeof host !== "string" || CONTROL.test(host) || (!isIP(host) && !isHostname(host)))) {
    throw new Error("smtp.host must be a hostname or IP address")
  }
  if (port != null && ((typeof port !== "number" && typeof port !== "string")
    || (typeof port === "string" && (!/^\d+$/.test(port) || CONTROL.test(port)))
    || !Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535)) {
    throw new Error("smtp.port must be an integer between 1 and 65535")
  }
  if (secure != null && typeof secure !== "boolean") {
    throw new Error("smtp.secure must be a boolean")
  }
  if (insecure != null && typeof insecure !== "boolean") {
    throw new Error("smtp.insecure must be a boolean")
  }
  if (user != null && (typeof user !== "string" || !user.trim() || CONTROL.test(user))) {
    throw new Error("smtp.user must be a nonempty sign-in name")
  }
  if (pass != null && (typeof pass !== "string" || CONTROL.test(pass))) {
    throw new Error("smtp.pass must be a valid string")
  }
  if (pass != null && user == null) throw new Error("smtp.pass requires smtp.user")

  const resolved = resolveSmtp({ host, port, preset, secure })
  if (!resolved.host) throw new Error("smtp.host or a supported smtp.preset is required")
  if (user != null && !resolved.secure) throw new Error("SMTP authentication requires implicit TLS")
  if (!Array.isArray(to) || to.length === 0) {
    throw new Error("to must be a nonempty array of mail addresses")
  }

  return {
    smtp: {
      ...resolved, user, pass, insecure,
      from: normalizeAddress(from ?? user ?? "postmaster@localhost", "smtp.from"),
    },
    to: Array.from(to, address => normalizeAddress(address, "to")),
  }
}

export function validateMail(smtp, to) {
  validatedConfig(smtp, to)
}

export async function sendMail(smtp, to, mail) {
  const config = validatedConfig(smtp, to)
  const { subject, text } = mail ?? {}
  if (typeof subject !== "string" || CONTROL.test(subject)) {
    throw new Error("Mail subject must be a single line of text")
  }
  if (typeof text !== "string") throw new Error("Mail text must be a string")

  const body = message({ from: config.smtp.from, to: config.to, subject, body: text })
  try {
    await send(config.smtp, config.to, body)
  } catch (error) {
    const detail = error instanceof Error ? error.message : ""
    if (detail === "smtp reply timed out") throw new Error("SMTP send timed out")
    const line = detail.slice(detail.lastIndexOf("\n") + 1)
    const code = /^([45]\d{2})(?: |$)/.exec(line)?.[1]
    if (code) throw new Error(`SMTP server rejected the message (${code})`)
    throw new Error("SMTP connection or delivery failed")
  }
}
