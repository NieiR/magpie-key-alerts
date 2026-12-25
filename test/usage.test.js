import assert from "node:assert/strict"
import test from "node:test"
import { parseLimits } from "../limits.js"
import { createUsageReader, describeLimit, previewLimits } from "../usage.js"

const id = "1".repeat(24)
const sample = (period = "day", stop = "", end = "2026-12-24 00:00") => parseLimits([
  "Key   Private (" + id + ")",
  "Window   this " + period + ", 2026-12-23 00:00 – " + end + " (local time)",
  "Tokens   1250 used of 1000, 0 left (input, output and cache writes)",
  "Cost     $2.00 used of $5.00, $2.99 left (estimate at Usage prices, 7 calls without a known price not in it)",
  stop && "Stop     at 80% of the account's window, " + stop,
  "State   spent: requests are refused until the limit is reset or raised",
].filter(Boolean).join("\n"), id).limits[0]

test("preview accepts only complete common windows and never infers exhaustion from rounded usage", () => {
  const { windows } = previewLimits("$5.00/$5.00 per week; 120/100 tokens $1.00/$2.50 per day (spent until 12-26 00:00)")
  assert.deepEqual(windows.map(w => [w.label, w.spent, w.preview]), [["每周",false,true],["每日",true,true]])
  assert.equal(windows[0].metrics[0].left, null)
  assert.equal(windows[1].metrics[0].left, 0)
  assert.equal(previewLimits("0/100 tokens in total").windows[0].manual, true)
  for (const text of ["$1.00/$5.00 per week; private@example.com", "0/10 tokens per day on private/model",
    "1/10 tokens every 5 hours", "9007199254740992/100 tokens per day", "per week", "10%/20% of the account per x"]) {
    assert.equal(previewLimits(text), undefined)
  }
})

test("the first response includes fast daily totals without waiting for slow detailed limits", async () => {
  const other = "b".repeat(24)
  let finish
  const read = createUsageReader(async onLimit => {
    onLimit(id, "0/10 tokens per day")
    return [{ id, limited: true }, { id: other, limited: false }]
  }, {
    read: () => new Promise(resolve => { finish = resolve }),
    today: async () => new Map([[other, { tokens: 17, cost: 0.02, unpriced: 0 }]]),
  })
  const { preview } = await read.open()
  assert.equal(preview[other].today.tokens, 17)
  assert.equal(preview[id].windows[0].metrics[0].used, 0)
  finish({ limits: [sample()] })
  assert.equal((await read()).keys[id].windows[0].metrics[0].used, 1250)
})

test("failed catalog is retried and a cached result never crosses the reported reset", async () => {
  const reset = new Date(2026,11,24).valueOf()
  let clock = reset - 1000, calls = 0
  const read = createUsageReader(async () => {
    if (++calls === 1) throw new Error("offline")
    return [{ id, limited: true }]
  }, { now: () => clock, read: async () => ({ limits: [sample()] }) })
  await assert.rejects(read.open(), /offline/)
  await read()
  await read()
  assert.equal(calls, 2)
  clock = reset
  await read()
  assert.equal(calls, 3)
})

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
