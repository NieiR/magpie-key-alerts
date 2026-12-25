import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { createSettings } from "../settings.js"
import { createHandler, listenWhenFree } from "../service.js"
import { parseOptions } from "../options.js"

const id = "111111111111111111111111"
const smtp = { preset: "qq", user: "sender@example.test" }
const settings = { enabled: true, smtp, to: ["ops@example.test"],
  keys: [{ id, warnAt: 87, exhausted: true }], intervalSeconds: 90 }
const request = { settings, version: "", appCode: "fake-auth-for-test" }
const catalog = async () => [{ id, enabled: true, limited: true, name: "测试" }]
async function temp(t) {
  const parent = await realpath(tmpdir())
  const dir = await mkdtemp(join(parent, "key-alert-page-"))
  t.after(async () => {
    const target = await realpath(dir)
    assert.equal(dirname(target), parent)
    assert.ok(basename(target).startsWith("key-alert-page-"))
    await rm(target, { recursive: true, force: true, maxRetries: 5 })
  })
  return join(dir, "private")
}

test("save, restart, retain credentials, update live monitor and pause without reflecting secrets", async t => {
  const dir = await temp(t)
  const changes = []
  const open = () => createSettings(dir, {}, cfg => changes.push(cfg), { catalog })
  const run = await open()
  assert.equal((await run("read", {})).settings, null)
  const reply = await run("save", request)
  assert.ok(reply.version)
  assert.equal(reply.hasPassword, true)
  assert.equal(JSON.stringify(reply).includes(request.appCode), false)
  assert.equal(changes.at(-1).rules.get(id).warnAt, 87)
  const reload = await open()
  assert.deepEqual(await reload("read", {}), reply)
  assert.equal(changes.at(-1).smtp.pass, request.appCode)
  const paused = await reload("save", { settings: { ...settings, enabled: false }, version: reply.version, appCode: "" })
  assert.equal(changes.at(-1), null)
  assert.equal(paused.settings.enabled, false)
  await assert.rejects(reload("save", request), { status: 409 })
  assert.equal((await (await open())("read", {})).settings.enabled, false)
  assert.equal(changes.at(-1), null)
})

test("restrict SMTP, validate rules and refuse to move a saved authorization code to a different mailbox", async t => {
  const run = await createSettings(await temp(t), {}, () => {}, { catalog })
  for (const patch of [{ smtp: { ...smtp, host: "localhost" } }, { smtp: { ...smtp, preset: "unknown" } },
    { smtp: { ...smtp, passEnv: "OTHER" } }, { keys: [{ id, warnAt: 110 }] },
    { keys: [{ id: "222222222222222222222222" }] }, { keys: [] }, { to: ["bogus"] }]) {
    await assert.rejects(run("save", { ...request, settings: { ...settings, ...patch } }), { status: 400 })
  }
  await assert.rejects(run("save", { ...request, appCode: "" }), { status: 400 })
  const { version } = await run("save", request)
  for (const patch of [{ user: "else@example.test" }, { preset: "gmail" }]) {
    await assert.rejects(run("save", { version, appCode: "", settings: { ...settings, smtp: { ...smtp, ...patch } } }),
      { status: 400 })
  }
})

test("test mail uses the saved sender only and is rate-limited", async t => {
  const sent = []
  const run = await createSettings(await temp(t), {}, () => {}, { catalog,
    deliver: async (_, to, mail) => sent.push({ to, mail }) })
  const { version } = await run("save", request)
  assert.equal(sent.length, 0)
  await run("test", { version, to: ["unrelated@example.test"] })
  assert.deepEqual(sent[0].to, [smtp.user])
  await assert.rejects(run("test", { version }), { status: 429 })
  assert.equal(sent.length, 1)
})

test("save a paused mailbox without keys or recipients, then reopen, test, edit and enable", async t => {
  const dir = await temp(t)
  const active = []
  const sent = []
  let available = []
  const open = () => createSettings(dir, {}, config => active.push(config), {
    catalog: async () => available,
    deliver: async (config, to) => {
      assert.ok(config.pass === request.appCode)
      sent.push(to)
    },
  })
  const paused = { enabled: false, smtp, keys: [], intervalSeconds: 90 }
  const save = (run, version, patch, appCode = "") => run("save", { version, settings: { ...paused, ...patch }, appCode })
  const run = await open()
  for (const [patch, code] of [
    [{}, ""],
    [{}, "invalid\r\ncode"],
    [{ smtp: { ...smtp, host: "localhost" } }, request.appCode],
    [{ smtp: { ...smtp, user: "sender@example.test\n" } }, request.appCode],
    [{ to: ["invalid"] }, request.appCode],
    [{ to: [] }, request.appCode],
    [{ intervalSeconds: 3 }, request.appCode],
  ]) {
    await assert.rejects(save(run, "", patch, code), { status: 400 })
  }
  const initial = await save(run, "", {}, request.appCode)
  assert.equal(initial.hasPassword, true)
  assert.deepEqual(initial.settings, paused)
  assert.ok(!JSON.stringify(initial).includes(request.appCode))
  assert.equal(active.at(-1), null)
  assert.deepEqual(sent, [])

  const reopened = await open()
  assert.deepEqual(await reopened("read", {}), initial)
  assert.equal(active.at(-1), null)
  await reopened("test", { version: initial.version, to: ["unrelated@example.test"] })
  await assert.rejects(reopened("test", { version: initial.version }), { status: 429 })
  assert.deepEqual(sent, [[smtp.user]])

  const edited = await save(reopened, initial.version, { intervalSeconds: 150 })
  assert.equal(edited.settings.intervalSeconds, 150)
  assert.equal(active.at(-1), null)
  await assert.rejects(save(reopened, edited.version, { enabled: true }), { status: 400 })
  await assert.rejects(save(reopened, edited.version, { enabled: true, keys: [{ id }], to: settings.to }), { status: 400 })
  assert.deepEqual(await reopened("read", {}), edited)

  available = await catalog()
  const enabled = await save(reopened, edited.version, { enabled: true, keys: settings.keys, to: settings.to })
  assert.equal(enabled.settings.enabled, true)
  assert.ok(active.at(-1).smtp.pass === request.appCode)
  assert.equal(active.at(-1).rules.get(id).warnAt, 87)
  assert.ok(!JSON.stringify(enabled).includes(request.appCode))
  assert.deepEqual(sent, [[smtp.user]])

  available = []
  await assert.rejects(save(reopened, enabled.version, { enabled: true, keys: settings.keys, to: settings.to }), { status: 400 })
})

test("CLI and legacy option parsing still requires at least one key rule", async t => {
  const legacy = { smtp, keys: [], intervalSeconds: 90 }
  assert.throws(() => parseOptions(legacy, { MAGPIE_KEY_ALERTS_SMTP_PASS: request.appCode }), /keys/)
  await assert.rejects(createSettings(await temp(t), legacy, () => {}, { catalog }), /keys/)
})

test("web 163 preset uses the same TLS endpoint for monitoring and a test", async t => {
  let active, delivery
  const run = await createSettings(await temp(t), {}, value => { active = value }, {
    catalog, deliver: async smtp => { delivery = smtp },
  })
  const sender = { preset: "163", user: "test@163.com" }
  const reply = await run("save", { ...request, settings: { ...settings, smtp: sender } })
  assert.deepEqual(reply.settings.smtp, sender)
  assert.equal(active.smtp.port, 994)
  await run("test", { version: reply.version })
  assert.deepEqual(delivery, active.smtp)
})

test("a retiring host can hold the port for ten minutes before the next monitor takes over", async () => {
  let elapsed = 0, ready = 0, retry, attempts = 0
  const messages = []
  const occupied = Object.assign(new Error("private details"), { code: "EADDRINUSE" })
  listenWhenFree(() => {
    attempts++
    if (elapsed < 600_000) throw occupied
  }, () => { ready++ }, {
    log: text => messages.push(text),
    schedule(fn, ms) {
      assert.ok(ms > 0 && ms <= 5000)
      assert.equal(retry, undefined)
      retry = () => { elapsed += ms; fn() }
      return { unref() {} }
    },
  })
  while (retry && attempts < 200) {
    assert.equal(ready, 0)
    const run = retry
    retry = undefined
    run()
  }
  assert.equal(ready, 1)
  assert.equal(retry, undefined)
  assert.ok(messages.length < 6)
  assert.doesNotMatch(messages.join(""), /private/)
})

test("dashboard previews and reopens share results while manual refresh and save recheck the catalog", async t => {
  let calls = 0, scans = 0, clock = 1000
  const run = await createSettings(await temp(t), {}, () => {}, {
    catalog: async onLimit => {
      calls++
      onLimit?.(id, "$4.50/$5.00 per week")
      return catalog()
    },
    now: () => clock,
    usageOptions: { read: async () => {
      scans++
      return { limits: [{ period: "week", reset: "2030-01-07 00:00", tokens: { capped: false },
        cost: { used: 4.5, cap: 5, left: 0.49, capped: true }, spent: false }] }
    } },
  })
  const open = fresh => run("read", { dashboard: true, fresh })
  const [first, second] = await Promise.all([open(), open()])
  assert.deepEqual(first, second)
  const summary = first.preview[id].windows[0]
  assert.equal(summary.metrics[0].percent, 90)
  assert.equal(summary.metrics[0].left, null)
  const data = await run("usage", {})
  assert.equal(data.keys[id].windows[0].metrics[0].left, 0.49)
  clock += 14_999
  assert.deepEqual((await open()).usage, data)
  assert.deepEqual([calls, scans], [1, 1])
  await open(true)
  await run("usage", {})
  assert.deepEqual([calls, scans], [2, 2])
  clock += 15_000
  await run("usage", {})
  await run("save", request)
  assert.deepEqual([calls, scans], [4, 3])
})

test("page server refuses wrong hosts, origins, grants and content types before dispatch", async () => {
  let calls = 0
  const address = "127.0.0.1:35053"
  const grant = "isolated-grant"
  const handler = createHandler({ address, grant, html: { body: "public", policy: "default-src 'none'" },
    handle: async () => { calls++; return { ok: true } } })
  const send = (patch, method = "POST", suffix = "api/save") => handler(new Request("http://" + address + "/" + suffix,
    { method, headers: { host: address, origin: "null", "x-alerts-grant": grant, "content-type": "application/json", ...patch },
      body: method === "POST" ? "{}" : undefined }))
  for (const patch of [{ host: "example.test" }, { origin: "https://example.test" }, { "x-alerts-grant": "" }]) {
    assert.equal((await send(patch)).status, 403)
  }
  assert.equal((await send({ "content-type": "text/plain" })).status, 415)
  assert.equal((await send({}, "GET", "grant.js")).status, 404)
  assert.equal((await send({}, "GET", "api/save")).status, 403)
  assert.equal((await send({ "x-alerts-grant": "" }, "POST", "api/usage")).status, 403)
  assert.equal((await send({ "x-alerts-grant": "" }, "POST", "api/test-feishu")).status, 403)
  assert.equal((await send({}, "OPTIONS")).status, 204)
  assert.equal(calls, 0)
  const result = await send({})
  assert.equal(result.status, 200)
  assert.equal(result.headers.get("access-control-allow-origin"), "null")
  assert.match(result.headers.get("cache-control"), /no-store/)
  assert.equal(calls, 1)
  assert.equal((await send({}, "POST", "api/usage")).status, 200)
  assert.equal((await send({}, "POST", "api/test-feishu")).status, 200)
})
