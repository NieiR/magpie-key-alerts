import assert from "node:assert/strict"
import test from "node:test"
import { parseLimits } from "../limits.js"
import { createUsageReader, describeLimit } from "../usage.js"

const id = "1".repeat(24)
const sample = (period = "day", stop = "", end = "2026-12-24 00:00") => parseLimits([
  "Key   Private (" + id + ")",
  "Window   this " + period + ", 2026-12-23 00:00 – " + end + " (local time)",
  "Tokens   1250 used of 1000, 0 left (input, output and cache writes)",
  "Cost     $2.00 used of $5.00, $2.99 left (estimate at Usage prices, 7 calls without a known price not in it)",
  stop && "Stop     at 80% of the account's window, " + stop,
  "State   spent: requests are refused until the limit is reset or raised",
].filter(Boolean).join("\n"), id).limits[0]

test("preserves reported balances, overruns, multiple cycles, scope and local reset time", () => {
  const day = describeLimit({ ...sample(), models: "openai/*" })
  assert.equal(day.label, "每日")
  assert.equal(day.models, "openai/*")
  assert.equal(day.spent, true)
  assert.equal(day.resetAt, new Date(2026,11,24,0,0).valueOf())
  assert.deepEqual(day.metrics.map(m => [m.kind, m.used, m.cap, m.left, m.percent, m.unpriced]), [
    ["tokens", 1250, 1000, 0, 125, 0],
    ["cost", 2, 5, 2.99, 40, 7],
  ])
  assert.equal(describeLimit(sample("total")).resetAt, null)
  assert.equal(describeLimit(sample("total")).manual, true)
  assert.equal(describeLimit(sample("5-hour cycle")).label, "每 5 小时")
})

test("account stop and usage are distinct, unreadable values stay unknown, no account identifiers leak", () => {
  const account = "provider/private@example.test 5h window"
  const known = describeLimit(sample(account, "64% used as last read"))
  assert.deepEqual(known.metrics[2], { kind:"stop", used:64, cap:80, left:16, percent:80, unpriced:0 })
  const unknown = describeLimit(sample(account, "whose use can't be read now (refused until it can)",
    "when the account's window resets (not readable now)"))
  assert.equal(unknown.manual, false)
  assert.equal(unknown.resetAt, null)
  for (const prop of ["used","left","percent"]) assert.equal(unknown.metrics[2][prop], null)
  assert.doesNotMatch(JSON.stringify([known, unknown]), /provider|private@example/)
})

test("concurrent reads share one scan, contain individual errors and do not query unlimited budgets", async () => {
  const catalog = [1,2,3,4,5].map(n => ({ id: String(n).repeat(24), limited: n <= 3, enabled: n !== 1 }))
  let active = 0, peak = 0, calls = 0, daily = 0
  const read = createUsageReader(async () => catalog, {
    read: async key => {
      calls++
      peak = Math.max(peak, ++active)
      await new Promise(resolve => setTimeout(resolve, 5))
      active--
      if (key === catalog[2].id) throw new Error("private failure")
      return { name: "private name", limits: [sample(), sample("week")] }
    },
    today: async () => {
      daily++
      return new Map([[catalog[3].id, { tokens: 8, cost: 0.42, unpriced: 0 }]])
    },
  })
  const [a, b] = await Promise.all([read(), read()])
  assert.deepEqual(a, b)
  assert.equal(calls, 3)
  assert.equal(peak, 2)
  assert.equal(daily, 1)
  assert.deepEqual(a.keys[id].windows.map(w => w.label), ["每日","每周"])
  assert.equal(a.keys[catalog[2].id], null)
  assert.equal(a.keys[catalog[3].id].today.tokens, 8)
  assert.equal(a.keys[catalog[4].id].today.tokens, 0)
  assert.doesNotMatch(JSON.stringify(a), /private/)
  await read()
  assert.equal(calls, 6)
})

test("failure of today's summary is not displayed as zero and leaves budget windows available", async () => {
  const read = createUsageReader(async () => [{ id, limited:true }, { id:"x", limited:false }], {
    read: async () => ({ limits:[sample()] }), today:async () => { throw new Error("offline") },
  })
  const { keys } = await read()
  assert.equal(keys[id].windows.length, 1)
  assert.equal(keys.x.today, null)
})
