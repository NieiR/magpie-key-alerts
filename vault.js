import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { link, lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises"
import { dirname, isAbsolute, join } from "node:path"

const FORMAT = Buffer.from("magpie-key-alerts-vault-v1\0")
const ALGORITHM = "aes-256-gcm"
const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16
const PRIVATE_DIRECTORY = 0o700
const PRIVATE_FILE = 0o600

function vaultError() {
  return new Error("无法读取或保存加密配置，请检查本地配置和密钥文件。")
}

async function statIfPresent(path) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
}

function privatePermissions(info, mode) {
  return process.platform === "win32"
    || ((info.mode & 0o777) === mode && info.uid === process.getuid())
}

async function checkDirectory(dir) {
  const info = await statIfPresent(dir)
  if (!info) return false
  if (!info.isDirectory() || !privatePermissions(info, PRIVATE_DIRECTORY)) throw vaultError()
  return true
}

async function readPrivateFile(path) {
  const info = await statIfPresent(path)
  if (!info) return null
  if (!info.isFile() || !privatePermissions(info, PRIVATE_FILE)) throw vaultError()
  return readFile(path)
}

async function readKey(path) {
  const key = await readPrivateFile(path)
  if (key && key.length !== KEY_BYTES) throw vaultError()
  return key
}

async function syncDirectory(dir) {
  if (process.platform === "win32") return
  const handle = await open(dir, "r")
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function publish(path, bytes, commit) {
  const temp = path + "." + randomBytes(12).toString("hex") + ".tmp"
  const handle = await open(temp, "wx", PRIVATE_FILE)
  try {
    try {
      await handle.writeFile(bytes)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await commit(temp, path)
  } finally {
    // The key is published via a hard link. Rename consumes the other temp.
    await unlink(temp).catch(() => {})
  }
  await syncDirectory(dirname(path))
}

function decrypt(blob, key) {
  const ivStart = FORMAT.length
  const tagStart = ivStart + IV_BYTES
  const contentStart = tagStart + TAG_BYTES
  if (!key || blob.length <= contentStart || !blob.subarray(0, ivStart).equals(FORMAT)) {
    throw vaultError()
  }
  const iv = blob.subarray(ivStart, tagStart)
  const tag = blob.subarray(tagStart, contentStart)
  const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES })
  decipher.setAAD(FORMAT)
  decipher.setAuthTag(tag)
  const plain = Buffer.concat([decipher.update(blob.subarray(contentStart)), decipher.final()])
  const document = JSON.parse(plain.toString("utf8"))
  if (!document || typeof document !== "object" || Array.isArray(document)) throw vaultError()
  return document
}

function encrypt(plain, key) {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES })
  cipher.setAAD(FORMAT)
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()])
  return Buffer.concat([FORMAT, iv, cipher.getAuthTag(), encrypted])
}

export async function loadVault(dir) {
  try {
    if (!isAbsolute(dir)) throw vaultError()
    if (!await checkDirectory(dir)) return null
    const blob = await readPrivateFile(join(dir, "vault.enc"))
    const key = await readKey(join(dir, "vault.key"))
    return blob ? decrypt(blob, key) : null
  } catch {
    throw vaultError()
  }
}

export async function saveVault(dir, document) {
  try {
    if (!isAbsolute(dir)) throw vaultError()
    const plain = JSON.stringify(document)
    if (!plain?.startsWith("{")) throw vaultError()
    await mkdir(dir, { recursive: true, mode: PRIVATE_DIRECTORY })
    if (!await checkDirectory(dir)) throw vaultError()
    const configPath = join(dir, "vault.enc")
    const keyPath = join(dir, "vault.key")
    const oldBlob = await readPrivateFile(configPath)
    let key = await readKey(keyPath)
    if (oldBlob) decrypt(oldBlob, key)
    if (!key) {
      key = randomBytes(KEY_BYTES)
      // Linking publishes a complete key but fails if another file got there.
      await publish(keyPath, key, link)
    }
    await publish(configPath, encrypt(plain, key), rename)
  } catch {
    throw vaultError()
  }
}
