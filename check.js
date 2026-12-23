import { readFile } from "node:fs/promises"
import { parseOptions } from "./options.js"
import { readLimits } from "./limits.js"
import { plan } from "./alerts.js"

async function main() {
  const file = process.argv[2]
  if (process.argv.length !== 3) {
    console.error("用法　node check.js --example 或 node check.js options.json")
    return 1
  }
  if (file === "--example") {
    console.log((await readFile(new URL("./options.example.json", import.meta.url), "utf8")).trim())
    return 0
  }
  let options
  try {
    options = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""))
  } catch {
    console.error("无法读取配置，请检查文件路径和 JSON 格式。")
    return 1
  }
  let config
  try {
    config = parseOptions(options)
  } catch (error) {
    console.error("配置无效。", error.message)
    return 1
  }
  console.log("仅预览当前额度，忽略历史通知记录，不会连接 SMTP 或写入状态。")
  let code = 0
  for (const rule of config.rules.values()) {
    const label = "密钥尾号 " + rule.id.slice(-6)
    try {
      const snapshot = await readLimits(rule.id)
      const { deliveries } = plan(rule, snapshot)
      const events = deliveries[0]?.events ?? []
      const spent = events.filter(e => e.stage === 2).length
      if (!snapshot.limits.length) {
        console.error(label, "没有设置额度上限。")
        code = 1
        continue
      }
      console.log(label, snapshot.limits.length + " 个窗口，预警 " + (events.length - spent) +
        " 个，耗尽通知 " + spent + " 个，预计发送 " + deliveries.length + " 封。")
    } catch {
      console.error(label, "读取失败，请检查密钥 ID、Magpie 路径和 gateway-key limit 输出格式。")
      code = 1
    }
  }
  return code
}

process.exitCode = await main()
