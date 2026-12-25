import assert from "node:assert/strict"
import { spawn, execFileSync } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { listen } from "./relay.js"

const { MAGPIE_TEST_EXE: exe, MAGPIE_TEST_HOST: host, MAGPIE_TEST_BUN: bun } = process.env
const root = fileURLToPath(new URL("../", import.meta.url))
const keyA = "aaaaaaaaaaaaaaaaaaaaaaaa"
const keyB = "bbbbbbbbbbbbbbbbbbbbbbbb"

function isolated(root) {
  const env = {}
  for (const k of ["SystemRoot", "SYSTEMROOT", "WINDIR", "PATH", "PATHEXT", "COMSPEC", "TEMP", "TMP"]) {
    if (process.env[k]) env[k] = process.env[k]
  }
  return {
    ...env, USERPROFILE: root, HOME: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: join(root, "cache"),
    LOCALAPPDATA: root, APPDATA: root, MAGPIE_EXE: exe, MAGPIE_NO_ACCOUNTS: "1",
    MAGPIE_BUN: bun, MAGPIE_ADDR: "127.0.0.1:1",
  }
}

async function exercise(env, options, verify) {
  const preload = process.env.MAGPIE_TEST_PRELOAD
  const args = preload ? ["run", "--preload", preload, host] : [host]
  const child = spawn(bun, args, { env, cwd: env.HOME, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
  // The CLI host gets pagePort 0. No service or retry loop should run there.
  let listenerWarning = false
  createInterface({ input: child.stderr }).on("line", line => {
    if (line.includes("[magpie-key-alerts] 本地配置端口")) listenerWarning = true
  })
  const closed = once(child, "close")
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let seq = 0
  async function rpc(method, params) {
    const id = ++seq
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n")
    for (;;) {
      const { value, done } = await lines.next()
      if (done) throw new Error("host exited before RPC response")
      const answer = JSON.parse(value)
      if (answer.id !== id) continue
      assert.equal(answer.error, undefined)
      return answer.result
    }
  }
  try {
    const directory = join(env.HOME, "magpie")
    const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
    const init = await rpc("init", {
      directory, authPath: join(directory, "test-empty.json"),
      plugins: [{ spec: pkg.name, target: root, gateway: join(root, pkg.magpie.hooks), options: { ...options, pagePort: 0 } }],
    })
    assert.equal(init.plugins[0].error, undefined)
    const run = await rpc("gatewayRequest", {
      operation: "begin", body: { model: "fixture" }, context: { key: { id: keyA, name: "测试甲" } },
    })
    assert.equal(run.unchanged, true)
    await rpc("gatewayRequest", { operation: "finish", id: run.id, token: run.token, success: true, reply: {} })
    await verify()
    const states = await rpc("gatewayStates", {})
    assert.equal(states[pkg.name].failures, 0)
    assert.equal(listenerWarning, false)
  } finally {
    child.stdin.end()
    const timer = setTimeout(() => child.kill(), 2000)
    await closed
    clearTimeout(timer)
  }
}

test("real Magpie host + real CLI + loopback SMTP, including a host restart", {
  skip: !(host && exe && bun), timeout: 30000,
}, async t => {
  const home = await mkdtemp(join(tmpdir(), "magpie-key-host-"))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 4 }))
  const dir = join(home, "magpie")
  await mkdir(dir)
  const env = isolated(home)
  const relay = await listen(t)
  const options = {
    smtp: { host: "127.0.0.1", port: relay.port, secure: false, from: "sender@example.test" },
    keys: [
      { id: keyA, to: ["first@example.test"] },
      { id: keyB, to: ["second@example.test"], warnAt: 90 },
    ],
  }
  await writeFile(join(dir, "caller-keys.json"), JSON.stringify([
    { id: keyA, name: "测试甲", limit: { period: "day", tokens: 1000 },
      moreLimits: [{ period: "hours", hours: 5, cost: 10, models: ["x/*"] }] },
    { id: keyB, name: "测试乙", limit: { period: "total", cost: 5 } },
  ]))
  const row = (callerKeyId, tokens, cost) => JSON.stringify({
    callerKeyId, provider: "x", model: "fixture", t: new Date().toISOString(), in: tokens, out: 0, cost, status: 200,
  }) + "\n"
  const usage = join(dir, "usage.jsonl")
  const initial = row(keyA, 800, 8) + row(keyB, 10, 5)
  await writeFile(usage, initial)
  const configFile = join(home, "fixture.json")
  await writeFile(configFile, JSON.stringify(options))
  const preview = execFileSync(process.execPath, [join(root, "check.js"), configFile], {
    env, cwd: home, windowsHide: true, encoding: "utf8",
  })
  assert.match(preview, /预警 2 个/)
  assert.match(preview, /耗尽通知 1 个/)
  assert.equal(relay.commands.length, 0)

  const recipients = () => relay.commands.filter(s => s.startsWith("RCPT TO:"))
  const waitFor = async count => {
    for (let i = 0; i < 100; i++) {
      if (relay.commands.filter(s => s === "QUIT").length === count) {
        await delay(120)
        return
      }
      await delay(80)
    }
    assert.fail("no expected SMTP delivery after isolated gateway request")
  }
  await exercise(env, options, () => waitFor(2))
  assert.deepEqual(recipients(), ["RCPT TO:<first@example.test>", "RCPT TO:<second@example.test>"])
  const contents = relay.content.join("\n").split(/(?=^From: )/m)
  const decoded = contents.map(s => Buffer.from(s.split("\n\n")[1], "base64").toString("utf8"))
  assert.match(decoded[0], /测试甲.*\n[\s\S]*每日额度预警[\s\S]*5 小时额度预警/)
  assert.doesNotMatch(decoded[0], /测试乙/)
  assert.match(decoded[1], /测试乙[\s\S]*累计额度已耗尽/)
  assert.doesNotMatch(decoded[1], /测试甲/)

  await writeFile(usage, initial + row(keyB, 1, 1) + row(keyA, 200, 0.1))
  await exercise(env, options, async () => {
    await waitFor(3)
    await delay(400)
  })
  assert.deepEqual(recipients(), ["RCPT TO:<first@example.test>", "RCPT TO:<second@example.test>", "RCPT TO:<first@example.test>"])
  const last = relay.content.join("\n").split(/(?=^From: )/m).at(-1)
  const text = Buffer.from(last.split("\n\n")[1], "base64").toString("utf8")
  assert.match(text, /每日额度已耗尽/)
  assert.doesNotMatch(text, /5 小时额度预警/)
})
