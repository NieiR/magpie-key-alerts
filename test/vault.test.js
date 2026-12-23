import assert from "node:assert/strict"
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import test from "node:test"
import { loadVault, saveVault } from "../vault.js"

const document = {
  smtp: { preset: "qq", user: "fixture@example.test", pass: "fixture-only-app-code" },
  to: ["fixture-recipient@example.test"],
  keys: [{ id: "aaaaaaaaaaaaaaaaaaaaaaaa", warnAt: 85, name: "测试  🔔" }],
}
const unavailable = { message: "无法读取或保存加密配置，请检查本地配置和密钥文件。" }

async function fixture(t) {
  const parent = await realpath(tmpdir())
  const root = await mkdtemp(join(parent, "magpie-key-vault-"))
  t.after(async () => {
    const path = await realpath(root)
    assert.equal(dirname(path), parent)
    assert.ok(basename(path).startsWith("magpie-key-vault-"))
    await rm(path, { recursive: true, force: true, maxRetries: 4 })
  })
  return { root, dir: join(root, "config") }
}

test("opening an unused vault returns null without creating a directory", async t => {
  const { root, dir } = await fixture(t)
  assert.equal(await loadVault(dir), null)
  assert.deepEqual(await readdir(root), [])
})

test("round trips an entire document and changes ciphertext on each save without replacing its key", async t => {
  const { dir } = await fixture(t)
  await saveVault(dir, document)
  assert.ok(JSON.stringify(await loadVault(dir)) === JSON.stringify(document))
  assert.deepEqual((await readdir(dir)).sort(), ["vault.enc", "vault.key"])
  const keyPath = join(dir, "vault.key")
  const configPath = join(dir, "vault.enc")
  const key = await readFile(keyPath)
  const envelope = await readFile(configPath)
  assert.equal(key.length, 32)
  assert.equal(envelope.includes(document.smtp.pass), false)
  assert.equal(envelope.includes(document.to[0]), false)

  await saveVault(dir, document)
  assert.equal((await readFile(keyPath)).equals(key), true)
  assert.equal((await readFile(configPath)).equals(envelope), false)
  assert.ok(JSON.stringify(await loadVault(dir)) === JSON.stringify(document))
  assert.deepEqual((await readdir(dir)).sort(), ["vault.enc", "vault.key"])
  if (process.platform !== "win32") {
    assert.equal((await lstat(dir)).mode & 0o777, 0o700)
    assert.equal((await lstat(keyPath)).mode & 0o777, 0o600)
    assert.equal((await lstat(configPath)).mode & 0o777, 0o600)
  }
})

test("rejects damaged ciphertext without replacing it", async t => {
  const { dir } = await fixture(t)
  await saveVault(dir, document)
  const path = join(dir, "vault.enc")
  const damaged = await readFile(path)
  damaged[damaged.length - 1] ^= 1
  await writeFile(path, damaged)
  await assert.rejects(loadVault(dir), unavailable)
  await assert.rejects(saveVault(dir, { ...document, keys: [] }), unavailable)
  assert.equal((await readFile(path)).equals(damaged), true)
})

test("does not replace missing or wrong keys for an existing encrypted document", async t => {
  const { dir } = await fixture(t)
  await saveVault(dir, document)
  const configPath = join(dir, "vault.enc")
  const keyPath = join(dir, "vault.key")
  const envelope = await readFile(configPath)
  await rename(keyPath, join(dir, "test-original.key"))

  await assert.rejects(loadVault(dir), unavailable)
  await assert.rejects(saveVault(dir, document), unavailable)
  assert.equal((await readdir(dir)).includes("vault.key"), false)
  assert.equal((await readFile(configPath)).equals(envelope), true)

  const wrong = await readFile(join(dir, "test-original.key"))
  wrong[0] ^= 1
  await writeFile(keyPath, wrong, { flag: "wx", mode: 0o600 })
  await assert.rejects(loadVault(dir), unavailable)
  await assert.rejects(saveVault(dir, document), unavailable)
  assert.equal((await readFile(keyPath)).equals(wrong), true)
  assert.equal((await readFile(configPath)).equals(envelope), true)
})

test("a valid key from interrupted initialization can be reused, while an invalid one is preserved", async t => {
  const { dir } = await fixture(t)
  await mkdir(dir, { mode: 0o700 })
  const keyPath = join(dir, "vault.key")
  const invalid = Buffer.from("invalid fixture")
  await writeFile(keyPath, invalid, { mode: 0o600 })
  await assert.rejects(loadVault(dir), unavailable)
  await assert.rejects(saveVault(dir, document), unavailable)
  assert.equal((await readFile(keyPath)).equals(invalid), true)
  assert.deepEqual(await readdir(dir), ["vault.key"])

  const key = Buffer.alloc(32, 19)
  await writeFile(keyPath, key)
  assert.equal(await loadVault(dir), null)
  await saveVault(dir, document)
  assert.equal((await readFile(keyPath)).equals(key), true)
  assert.ok(JSON.stringify(await loadVault(dir)) === JSON.stringify(document))
})
