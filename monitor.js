import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, isAbsolute } from "node:path"
import { makeMail, plan } from "./alerts.js"
import { readLimits } from "./limits.js"
import { sendMail } from "./mail.js"
import { sendFeishu, feishuText } from "./feishu.js"

export function stateDir(env = process.env) {
  const base = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME : join(homedir(), ".config")
  return join(base, "magpie", "key-alerts")
}

async function readSent(path) {
  let data
  try {
    data = JSON.parse(await readFile(path, "utf8"))
  } catch (error) {
    if (error.code === "ENOENT") return {}
    throw new Error("无法读取通知记录")
  }
  if (!data || typeof data !== "object" || Array.isArray(data) ||
      Object.entries(data).some(([k, v]) => !/^[a-f0-9]{64}$/.test(k) || (v !== 1 && v !== 2))) {
    throw new Error("通知记录格式错误")
  }
  return data
}

async function saveSent(path, records) {
  const temp = path + "." + process.pid + ".tmp"
  await writeFile(temp, JSON.stringify(records), { mode: 0o600 })
  await rename(temp, path)
}

// Each channel owns a ledger. Keep the original mail filename and fingerprints
// so adding or temporarily disabling either channel cannot replay the other.
async function dispatch(dir, file, rule, snapshot, destinations, cancelled, send) {
  const path = join(dir, file)
  const sent = await readSent(path)
  const { current, deliveries } = plan(rule, snapshot, sent, destinations)
  if (!deliveries.length || cancelled()) return
  await mkdir(dir, { recursive: true, mode: 0o700 })
  // Check that the state directory is writable before sending anything.
  await saveSent(path, current)
  let failed = false
  for (const { address, events } of deliveries) {
    if (cancelled()) return
    try {
      await send(address, events)
    } catch {
      failed = true
      continue
    }
    for (const event of events) current[event.key] = event.stage
    await saveSent(path, current)
  }
  if (failed) throw new Error("部分通知发送失败")
}

export async function inspect(rule, smtp, {
  dir = stateDir(), read = readLimits, deliver = sendMail, cancelled = () => false,
  feishu, post = sendFeishu,
} = {}) {
  const snapshot = await read(rule.id)
  const jobs = []
  if (smtp) {
    jobs.push(dispatch(dir, rule.id + ".json", rule, snapshot, rule.to, cancelled,
      (address, events) => deliver(smtp, [address], makeMail(rule, snapshot, events))))
  }
  if (feishu) {
    jobs.push(dispatch(dir, rule.id + ".feishu.json", rule, snapshot, [feishu.webhook], cancelled,
      (_, events) => post(feishu, feishuText(rule, snapshot, events))))
  }
  // Wait for both ledgers to settle before allowing a new scan or monitor.
  const failed = (await Promise.allSettled(jobs)).find(job => job.status === "rejected")
  if (failed) throw failed.reason
}
