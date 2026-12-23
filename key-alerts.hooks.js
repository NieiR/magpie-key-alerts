import { inspect } from "./monitor.js"
import { parseOptions } from "./options.js"

// The hook never awaits a process, notification or disk. One worker drains a queue
// of key IDs, coalescing a burst without postponing a check indefinitely.
export function createMonitor({ rules, smtp, feishu, intervalSeconds }, {
  check = inspect, now = Date.now, schedule = setTimeout, cancel = clearTimeout,
  log = message => console.warn("[magpie-key-alerts] " + message),
} = {}) {
  const interval = intervalSeconds * 1000
  const due = new Map()
  const nextAllowed = new Map()
  let busy = false
  let timer
  let wakeAt = Infinity
  let stopped = false

  function arm() {
    if (stopped || busy) return
    let earliest = Infinity
    let id
    for (const [key, at] of due) {
      const time = Math.max(at, nextAllowed.get(key) ?? 0)
      if (time < earliest) {
        id = key
        earliest = time
      }
    }
    if (earliest >= wakeAt) return
    cancel(timer)
    wakeAt = earliest
    timer = schedule(() => run(id), Math.max(0, earliest - now()))
    timer?.unref?.()
  }

  async function run(id) {
    busy = true
    wakeAt = Infinity
    due.delete(id)
    let delay = 15_000
    try {
      await check(rules.get(id), smtp, { feishu, cancelled: () => stopped })
    } catch {
      delay = interval
      log("密钥尾号 " + id.slice(-6) + " 检查或投递失败，将在下一轮重试。请核对额度、状态目录和通知渠道。")
    } finally {
      const end = now()
      nextAllowed.set(id, end + delay)
      due.set(id, Math.min(due.get(id) ?? Infinity, end + interval))
      busy = false
      arm()
    }
  }

  function notify(id) {
    if (!rules.has(id) || stopped) return
    // Magpie appends the usage row at the end of a request.
    due.set(id, Math.min(due.get(id) ?? Infinity, now() + 1500))
    arm()
  }

  for (const id of rules.keys()) due.set(id, now() + 1500)
  arm()
  return { notify, stop() { stopped = true; cancel(timer) } }
}

let monitor
let initialized = false
let pending = Promise.resolve()

// Finish any delivery already in progress before a replacement
// monitor reads the same delivery records.
function serializedCheck(rule, smtp, opts) {
  const task = pending.then(() => opts.cancelled() ? undefined : inspect(rule, smtp, opts))
  pending = task.catch(() => {})
  return task
}
export function replaceMonitor(config) {
  initialized = true
  monitor?.stop()
  monitor = config ? createMonitor(config, { check: serializedCheck }) : undefined
}

export function onRequest(_body, ctx) {
  if (initialized) return
  initialized = true
  if (!ctx?.options?.keys) return
  try {
    const { pagePort, ...legacy } = ctx.options
    replaceMonitor(parseOptions(legacy))
  } catch (error) {
    console.warn("[magpie-key-alerts] 配置无效，未启动通知。", error.message)
  }
}

export function onResponse(_reply, ctx) {
  monitor?.notify(ctx?.key?.id)
}
