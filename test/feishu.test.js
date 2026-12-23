import test from "node:test"
import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { sendFeishu, validWebhook, feishuText } from "../feishu.js"
import { createSettings } from "../settings.js"
import { inspect } from "../monitor.js"
import { createMonitor } from "../key-alerts.hooks.js"

const webhook = "https://open.feishu.cn/open-apis/bot/v2/hook/dummy-local-feishu-bot-01"
const secret = "signing-value-for-isolated-tests"
const id = "aabbccddeeff123456789abc"
const rule = { id, warnAt: 80, exhausted: true, to: ["team@example.test"] }
const catalog = async () => [{ id, name: "项目组", enabled: true, limited: true }]
const limit = { period: "week", start: "2026-12-21 00:00", reset: "2026-12-28 00:00",
  models: "", tokens: { used: 822, cap: 1000, capped: true }, cost: { used: 12.57, cap: 15, capped: true } }

async function temporary(t) {
  const path = await mkdtemp(join(tmpdir(), "magpie-feishu-test-"))
  t.after(() => rm(path, { recursive: true, force: true, maxRetries: 5 }))
  return path
}

test("V2 text delivery uses signed seconds, optional keyword, no redirect and explicit acknowledgement", async () => {
  let captured
  const request = async (url, options) => {
    captured = { url, options, ...JSON.parse(options.body) }
    return Response.json({ code: 0 })
  }
  const now = () => 1700000000999
  await sendFeishu({ webhook, secret, keyword: "通知" }, "试发", { request, now })
  assert.equal(captured.url, webhook)
  assert.equal(captured.options.redirect, "error")
  assert.equal(captured.options.method, "POST")
  assert.equal(captured.msg_type, "text")
  assert.equal(captured.content.text, "通知 试发")
  assert.equal(captured.timestamp, "1700000000")
  assert.equal(captured.sign, createHmac("sha256", "1700000000\n" + secret).update("").digest("base64"))
  assert.ok(!captured.options.body.includes(secret))
  await sendFeishu({ webhook }, "试发", { request })
  assert.ok(!("sign" in captured || "timestamp" in captured))
  await sendFeishu({ webhook }, "试发", { request: async () => Response.json({ StatusCode: 0 }) })
})

test("only official HTTPS hooks are callable and failure text never echoes requests or provider content", async () => {
  for (const url of [webhook + "?token=1", webhook + "#secret", webhook + "/more", webhook.replace("https", "http"),
    webhook.replace(".cn", ".cn.invalid"), webhook.replace("open.", "a@open."), webhook.replace("v2", "v1"),
    webhook.replace("open.feishu.cn", "127.0.0.1"), webhook + "\n", "file:///local"]) {
    assert.equal(validWebhook(url), false)
  }
  let called = false
  await assert.rejects(sendFeishu({ webhook: "http://localhost" }, "x", { request: () => { called = true } }))
  assert.equal(called, false)
  for (const request of [async () => { throw new Error(webhook) },
    async () => Response.json({ code: 0 }, { status: 500 }), async () => new Response("invalid json"),
    async () => Response.json({}), async () => Response.json({ code: 19021, StatusCode: 0, msg: secret })]) {
    await assert.rejects(sendFeishu({ webhook, secret }, "x", { request }),
      e => !e.message.includes(secret) && !e.message.includes(webhook))
  }
  for (const [code, label] of [[19021, /签名/], [19022, /白名单/], [19024, /关键词/]]) {
    await assert.rejects(sendFeishu({ webhook }, "x", { request: async () => Response.json({ code }) }), label)
  }
})

test("group text reports usage, threshold and reset without exposing account, recipient, ID or mentions", () => {
  const text = feishuText(rule, { name: '演示<at user_id="all">全部</at>' }, [
    { limit, stage: 1 },
    { limit: { ...limit, period: "codex/private@example.test 5h window", reset: null, stop: { used: 85, cap: 80 } }, stage: 2 },
  ])
  assert.match(text, /Magpie 额度提醒.*额度耗尽/)
  assert.match(text, /80%/)
  assert.match(text, /82\.2%.*剩余 178/)
  assert.match(text, /剩余 \$2\.43/)
  assert.match(text, /下次重置 2026-12-28/)
  assert.match(text, /跟随订阅账号/)
  assert.doesNotMatch(text, /example\.test|aabbccdd|<at /)
})

test("old mail ledger survives switching channels, failures retry independently and resets rearm both", async t => {
  const dir = await temporary(t)
  let snapshot = { name: "演示", limits: [limit] }
  let mail = 0, groups = 0, refuseMail = false, refuseGroup = true
  const run = (email = true, hook = webhook) => inspect(rule, email ? {} : null, {
    dir, read: async () => snapshot, feishu: hook ? { webhook: hook } : undefined,
    deliver: async () => { if (refuseMail) throw new Error(); mail++ },
    post: async () => { if (refuseGroup) throw new Error(); groups++ },
  })
  await run(true, null)
  await assert.rejects(run())
  refuseGroup = false
  await run(false)
  await run()
  assert.deepEqual([mail, groups], [1, 1])
  snapshot = { ...snapshot, limits: [{ ...limit, spent: true }] }
  refuseMail = true
  await assert.rejects(run())
  refuseMail = false
  await run()
  await run()
  assert.deepEqual([mail, groups], [2, 2])
  const ledger = await readFile(join(dir, id + ".feishu.json"), "utf8")
  assert.doesNotMatch(ledger, /dummy|feishu|example|演示/)
  await run(true, webhook + "-other")
  assert.deepEqual([mail, groups], [2, 3])
  snapshot = { ...snapshot, limits: [{ ...limit, start: "2026-12-28 00:00" }] }
  await run()
  assert.deepEqual([mail, groups], [3, 4])
})

test("Feishu-only setup, hook delivery, version checks, suspended tests, encrypted restart and removal", async t => {
  const path = await temporary(t)
  let active, now = 0
  const sent = []
  const open = () => createSettings(path, {}, config => { active = config }, {
    catalog, post: async (target, text) => sent.push({ target, text }), now: () => now,
  })
  const run = await open()
  const settings = { enabled: false, mailEnabled: false, feishuEnabled: false, feishuKeyword: "通知", keys: [] }
  const draft = { version: "", settings, webhook, signed: true, secret }
  const initial = await run("save", draft)
  assert.equal(active, null)
  assert.equal(sent.length, 0)
  assert.ok(initial.hasWebhook && initial.hasSecret && !initial.hasPassword)
  const disk = await readFile(join(path, "vault.enc"))
  for (const value of [secret, webhook]) {
    assert.ok(!disk.includes(value))
    assert.ok(!JSON.stringify(initial).includes(value))
  }
  const reload = await open()
  assert.deepEqual(await reload("read", {}), initial)
  const { version } = initial
  await assert.rejects(reload("test-feishu", { version: "" }), { status: 409 })
  await assert.rejects(reload("test", { version }), { status: 400 })
  await reload("test-feishu", { version, webhook: webhook + "-unrelated" })
  assert.deepEqual(sent[0].target, { webhook, keyword: "通知", secret })
  assert.match(sent[0].text, /测试消息/)
  await assert.rejects(reload("test-feishu", { version }), { status: 429 })
  now += 60000
  await reload("test-feishu", { version })
  assert.equal(sent.length, 2)
  await assert.rejects(reload("save", { version, settings, webhook: webhook + "-changed" }), { status: 400 })
  const current = await reload("save", { version, settings: {
    ...settings, enabled: true, feishuEnabled: true, keys: [{ id, warnAt: 80 }],
  } })
  assert.equal(active.smtp, null)
  assert.equal(active.feishu.webhook, webhook)
  let check
  const monitor = createMonitor(active, {
    schedule: fn => { check = fn }, cancel: () => {},
    check: (r, smtp, opts) => inspect(r, smtp, {
      ...opts, dir: path, read: async () => ({ name: "团队", limits: [limit] }),
      post: async (target, text) => sent.push({ target, text }),
    }),
  })
  await check()
  monitor.stop()
  assert.equal(sent.length, 3)
  assert.match(sent[2].text, /用量预警/)
  assert.equal(sent[2].target.secret, secret)
  const cleared = await reload("save", { version: current.version, settings, removeFeishu: true })
  assert.ok(!cleared.hasSecret && !cleared.hasWebhook)
  await assert.rejects(reload("test-feishu", { version: cleared.version }), { status: 400 })
})

test("upgrading keeps saved mail credentials and recipients, validates channel combinations and masks test errors", async t => {
  const path = await temporary(t)
  let active
  const open = () => createSettings(path, {}, cfg => { active = cfg }, {
    catalog, post: async () => { throw new Error(webhook) },
  })
  const run = await open()
  const settings = { enabled: true, smtp: { preset: "qq", user: "sender@example.test" }, keys: [rule] }
  const prior = await run("save", { settings, version: "", appCode: "local-test-mail" })
  const reload = await open()
  assert.equal(active.feishu, undefined)
  const version = prior.version
  const both = { ...settings, mailEnabled: true, feishuEnabled: true }
  const params = { version, settings: both, appCode: "", webhook }
  for (const patch of [{ webhook: "http://127.0.0.1/" }, { webhook: "" }, { signed: true },
    { settings: { ...both, mailEnabled: false, feishuEnabled: false } },
    { settings: { ...both, feishuEnabled: 1 } }, { settings: { ...both, webhook } },
    { settings: { ...both, feishuKeyword: "abc\ndef" } }]) {
    await assert.rejects(reload("save", { ...params, ...patch }), { status: 400 })
  }
  const added = await reload("save", params)
  assert.equal(active.smtp.pass, "local-test-mail")
  assert.equal(active.feishu.webhook, webhook)
  await assert.rejects(reload("test-feishu", { version: added.version }),
    e => e.status === 502 && !e.message.includes(webhook))
  const only = await reload("save", { version: added.version,
    settings: { ...both, mailEnabled: false, keys: [{ id }] } })
  assert.equal(active.smtp, null)
  assert.deepEqual(only.settings.keys[0].to, rule.to)
  const mail = await reload("save", { version: only.version, appCode: "",
    settings: { ...only.settings, mailEnabled: true, feishuEnabled: false } })
  assert.equal(active.smtp.pass, "local-test-mail")
  assert.deepEqual(active.rules.get(id).to, rule.to)
  assert.equal(active.feishu, undefined)
  assert.ok(mail.hasWebhook)
})
