import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { makeMail, plan } from "../alerts.js"
import { createMonitor } from "../key-alerts.hooks.js"
import { parseLimits } from "../limits.js"
import { inspect } from "../monitor.js"
import { parseOptions } from "../options.js"

const id = "1234567890abcdef12345678"
const other = "aaaaaaaaaaaaaaaaaaaaaaaa"
const a = "a@example.test"
const b = "b@example.test"
const config = {
  smtp: { host: "localhost", secure: false, from: "me@example.test" },
  to: [a],
  keys: [{ id }, { id: other, warnAt: 90, to: [b, b] }],
}
const rule = parseOptions(config).rules.get(id)

function windowText({ period = "day", used = 800, cost = "2.00", scope, stop = "", spent = false } = {}) {
  return [
    scope && "Models   " + scope + ": only their calls count, and only requests for them are refused once it is spent",
    "Window   this " + period + ", 2026-12-23 00:00 – 2026-12-24 00:00 (local time)",
    "Tokens   " + used + " used of 1000, " + Math.max(0, 1000 - used) + " left (input, output and cache writes)",
    "Cost     $" + cost + " used of $10.00, $0.00 left (estimate at Usage prices)",
    stop && "Stop     " + stop,
    spent ? "State    spent: requests are refused until 2026-12-24 00:00" : "State    open",
  ].filter(Boolean).join("\r\n")
}

function sample(...windows) {
  return parseLimits("Key    研发 A (" + id + ")\n" + windows.map((w, i) =>
    (windows.length > 1 ? "Limit " + (i+1) + "  sample\n" : "") + windowText(w)).join("\n\n"), id)
}

test("per-key thresholds, separate recipients and switches", () => {
  const { rules } = parseOptions(config)
  const snapshot = sample({ used: 800 })
  assert.deepEqual(plan(rule, snapshot).deliveries.map(d => d.address), [a])
  assert.equal(plan(rules.get(other), snapshot).deliveries.length, 0)
  assert.deepEqual(plan(rules.get(other), sample({ used: 950 })).deliveries.map(d => d.address), [b])
  assert.equal(plan({ ...rule, warnAt: false }, snapshot).deliveries.length, 0)
  const exhausted = sample({ used: 1020, spent: true })
  assert.equal(plan({ ...rule, exhausted: false }, exhausted).deliveries.length, 0)
  assert.equal(plan(rule, exhausted).deliveries[0].events[0].stage, 2)
})

test("rejects duplicate IDs, credentials as IDs, typos, unsafe addresses and missing secrets", () => {
  for (const keys of [[{ id }, { id }], [{ id: "sk-magpie-invalid" }], [{ id: "--help" }],
    [{ id, to: [] }], [{ id, to: ["a@x\r\nBcc: other@example.test"] }], [{ id, warnAt: 100 }],
    [{ id, warnAt: 0 }], [{ id, warnAT: 70 }], [{ id, warnAt: false, exhausted: false }]]) {
    assert.throws(() => parseOptions({ ...config, keys }))
  }
  const gmail = { preset: "gmail", user: a, passEnv: "TEST_SMTP_PASS" }
  assert.throws(() => parseOptions({ ...config, smtp: gmail }, {}), /passEnv/)
  assert.throws(() => parseOptions({ ...config, smtp: { ...gmail, pass: "secret" } }, {}), /smtp/)
  const result = parseOptions({ ...config, smtp: gmail }, { TEST_SMTP_PASS: "example" })
  assert.equal(result.smtp.pass, "example")
  assert.equal(gmail.pass, undefined)
})

test("limits parser rejects partial, changed, or mismatched data", () => {
  assert.deepEqual(parseLimits("Dev: no limit\n", id).limits, [])
  const header = "Key  Dev (" + id + ")\n"
  assert.throws(() => parseLimits(header + windowText(), other))
  assert.throws(() => parseLimits(header + windowText().replace("State", "Something"), id))
  assert.throws(() => parseLimits(header + windowText().split("Cost")[0], id))
  assert.throws(() => parseLimits(header + windowText().replace("1000,", "NaN,"), id))
  const noCost = windowText().replace(/Cost .+/, "Cost    $3.00 used, no cap (estimate)")
  assert.equal(parseLimits(header + noCost, id).limits[0].cost.capped, false)
})

test("cost-only, model scope and multiple windows combine, without inferring exhaustion from cents", () => {
  const snapshot = sample({ used: 0, cost: "8.00" }, { used: 500, cost: "10.00", scope: "openai/*" },
    { used: 1000, period: "total", spent: true }, { used: 760, cost: "7.99", period: "5-hour cycle" })
  const { events } = plan(rule, snapshot).deliveries[0]
  assert.deepEqual(events.map(e => e.stage), [1, 1, 2])
  assert.equal(new Set(events.map(e => e.key)).size, 3)
  const mail = makeMail(rule, snapshot, events)
  assert.match(mail.subject, /网关额度耗尽.*研发 A/)
  assert.match(mail.text, /仅限 openai\/\*/)
  assert.match(mail.text, /\$8\.00 \/ \$10\.00/)
  assert.match(mail.text, /需手动重置/)
  assert.match(mail.text, /2026-12-24 00:00/)
  assert.doesNotMatch(mail.text, /1234567890abcdef|5 小时/)
})

test("account window stop is relative to its configured cap; unknown account usage is not exhaustion", () => {
  const account = { period: "codex/private@example.test 5h window", used: 0 }
  const prefix = "at 80% of the account's window, "
  const known = sample({ ...account, stop: prefix + "64% used as last read" })
  const events = plan(rule, known).deliveries[0].events
  assert.equal(events[0].stage, 1)
  assert.doesNotMatch(makeMail(rule, known, events).text, /private@example/)
  const unknown = { ...account, stop: prefix + "whose use can't be read now (refused until it can)", spent: true }
  assert.equal(plan(rule, sample(unknown)).deliveries.length, 0)
  assert.equal(plan(rule, sample({ ...unknown, used: 1100 })).deliveries[0].events[0].stage, 2)
})

test("persists only successful recipients, retries independently, re-arms after reset", async t => {
  const dir = await mkdtemp(join(tmpdir(), "key-alert-state-"))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }))
  let snapshot = sample({})
  const log = []
  let failOnce = true
  const run = () => inspect({ ...rule, to: [a, b] }, {}, {
    dir, read: async () => snapshot,
    deliver: async (_, recipients, mail) => {
      assert.equal(recipients.length, 1)
      if (recipients[0] === a && failOnce) {
        failOnce = false
        throw new Error("test rejection")
      }
      log.push([recipients[0], mail.subject.includes("耗尽") ? 2 : 1])
    },
  })
  await assert.rejects(run())
  await run()
  await run()
  assert.deepEqual(log, [[b, 1], [a, 1]])
  snapshot = sample({ used: 1010, spent: true })
  await run()
  await run()
  snapshot = sample({ used: 900 })
  await run()
  assert.deepEqual(log.slice(2), [[a, 2], [b, 2]])
  snapshot.limits[0].start = "2026-12-24 00:00"
  await run()
  assert.deepEqual(log.slice(4), [[a, 1], [b, 1]])
  const path = join(dir, id + ".json")
  const state = await readFile(path, "utf8")
  assert.doesNotMatch(state, /@|研发/)
  assert.equal(Object.keys(JSON.parse(state)).length, 2)
  await writeFile(path, "broken")
  await assert.rejects(run(), /通知记录/)
  assert.equal(log.length, 6)
})

test("bursts coalesce, a busy scan stays serialized, failures back off, idle keys poll", async () => {
  let now = 0
  let pending
  const calls = []
  const logs = []
  let monitor
  const configOne = parseOptions({ ...config, keys: [{ id }], intervalSeconds: 30 })
  monitor = createMonitor(configOne, {
    check: async key => {
      calls.push([now, key.id])
      if (calls.length === 1) monitor.notify(id)
      if (calls.length === 2) throw new Error("private fault")
    },
    log: message => logs.push(message),
    now: () => now,
    schedule: (fn, ms) => { pending = { fn, at: now + ms }; return 1 },
    cancel: () => { pending = undefined },
  })
  const next = async () => { now = pending.at; await pending.fn() }
  monitor.notify(other)
  now = 100
  monitor.notify(id)
  await next()
  monitor.notify(id)
  await next()
  monitor.notify(id)
  await next()
  await next()
  assert.deepEqual(calls, [[1500, id], [16500, id], [46500, id], [76500, id]])
  assert.equal(logs.length, 1)
  assert.doesNotMatch(logs[0], /private fault/)
  monitor.stop()
  assert.equal(pending, undefined)
})
