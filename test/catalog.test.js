import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import test from "node:test"
import { promisify } from "node:util"
import { parseKeyCatalog } from "../catalog.js"

const run = promisify(execFile)
const columns = ["ID", "NAME", "STATE", "GATEWAY KEY", "LIMIT", "MODELS", "ACCOUNTS", "ACCESS"]
const first = "aaaaaaaaaaaaaaaaaaaaaaaa"
const second = "bbbbbbbbbbbbbbbbbbbbbbbb"
const third = "cccccccccccccccccccccccc"
const fourth = "dddddddddddddddddddddddd"

function table(rows) {
  const cells = [columns, ...rows]
  const widths = columns.map((_, i) => Math.max(...cells.map(row => Array.from(row[i]).length)) + 2)
  return cells.map(row => row.map((value, i) =>
    i === row.length - 1 ? value : value + " ".repeat(widths[i] - Array.from(value).length),
  ).join("")).join("\r\n") + "\r\n"
}

test("parses Unicode names and repeated spaces while omitting masked keys, models and accounts", () => {
  const output = table([
    [first, "研究  组 🚀", "enabled, issues keys", "mgp_…MASKED", '0/100 tokens today; $0.00/$5.00 total',
      "private/model", "private/account", "full"],
    [second, "备用密钥", "disabled", "…MASK", "-", "all", "all", "read-only"],
    [third, "短期  密钥", `until 12-31 14:00 (issued by ${first})`, "…MASK", "-", "all", "all", "full"],
    [fourth, "已到期", "expired", "…MASK", "0/100 tokens in all", "all", "all", "full"],
  ])
  assert.deepEqual(parseKeyCatalog(output), [
    { id: first, name: "研究  组 🚀", enabled: true, limited: true },
    { id: second, name: "备用密钥", enabled: false, limited: false },
    { id: third, name: "短期  密钥", enabled: true, limited: false },
    { id: fourth, name: "已到期", enabled: false, limited: true },
  ])
  assert.deepEqual(parseKeyCatalog(table([])), [])
})

test("rejects unknown output, inconsistent columns and duplicate IDs without echoing the table", () => {
  const row = [first, "测试", "enabled", "…MASKED", "-", "all", "all", "full"]
  for (const output of [
    "unexpected …MASKED\n",
    table([row]).replace("enabled", "paused "),
    table([row, row]),
    table([row]).replace("…MASKED", "broken layout …MASKED"),
  ]) {
    assert.throws(() => parseKeyCatalog(output), { message: "unrecognized gateway-key list output" })
  }
})

const exe = process.env.MAGPIE_TEST_EXE
test("real Magpie CLI reads only an isolated fixture ledger", { skip: !exe, timeout: 25000 }, async t => {
  const parent = await realpath(tmpdir())
  const home = await mkdtemp(join(parent, "magpie-key-catalog-"))
  t.after(async () => {
    const resolved = await realpath(home)
    assert.equal(dirname(resolved), parent)
    assert.ok(basename(resolved).startsWith("magpie-key-catalog-"))
    await rm(resolved, { recursive: true, force: true, maxRetries: 4 })
  })
  const bin = join(home, process.platform === "win32" ? "magpie.exe" : "magpie")
  const data = join(home, "data")
  await mkdir(data)
  await copyFile(exe, bin)
  if (process.platform !== "win32") await chmod(bin, 0o700)
  await writeFile(join(home, ".portable"), "")

  const fixture = JSON.stringify([
    { id: first, name: "研究  组 🚀", secret: "fixture-only-MASK", limit: { period: "day", tokens: 1000 },
      moreLimits: [{ period: "hours", hours: 5, cost: 10, models: ["test/private-model"] }] },
    { id: second, name: "备用密钥", secret: "fixture-only-OTHER" },
    { id: third, name: "禁用  密钥", secret: "fixture-only-DISABLED", off: true,
      limit: { period: "total", cost: 1 } },
  ])
  const ledger = join(data, "caller-keys.json")
  await writeFile(ledger, fixture)
  const env = Object.fromEntries(
    ["SystemRoot", "WINDIR", "PATH", "PATHEXT", "COMSPEC", "TEMP", "TMP"]
      .filter(k => process.env[k]).map(k => [k, process.env[k]]),
  )
  Object.assign(env, {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: join(home, "cache"),
    LOCALAPPDATA: home, APPDATA: home, MAGPIE_EXE: bin, MAGPIE_NO_ACCOUNTS: "1",
    MAGPIE_ADDR: "127.0.0.1:1",
  })
  const source = new URL("../catalog.js", import.meta.url).href
  const query = `import { listKeys } from ${JSON.stringify(source)};
    process.stdout.write(JSON.stringify(await listKeys()));`
  const { stdout } = await run(process.execPath, ["--input-type=module", "--eval", query], {
    env, cwd: home, windowsHide: true, timeout: 22000, encoding: "utf8",
  })
  assert.deepEqual(JSON.parse(stdout), [
    { id: first, name: "研究  组 🚀", enabled: true, limited: true },
    { id: second, name: "备用密钥", enabled: true, limited: false },
    { id: third, name: "禁用  密钥", enabled: false, limited: true },
  ])
  assert.equal(await readFile(ledger, "utf8"), fixture)
})
