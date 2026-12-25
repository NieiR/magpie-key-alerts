import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { isKeyId } from "./limits.js"

const run = promisify(execFile)
const HEADER = /^ID {2,}NAME {2,}STATE {2,}GATEWAY KEY {2,}LIMIT {2,}MODELS {2,}ACCOUNTS {2,}ACCESS *$/
const STATE = /^(enabled|disabled|expired|until \d{2}-\d{2} \d{2}:\d{2})(?:, issues keys| \(issued by [a-f0-9]{24}\))?$/

function invalid() {
  throw new Error("unrecognized gateway-key list output")
}

export function parseKeyCatalog(output, onLimit) {
  const [header, ...rows] = output.trimEnd().split(/\r?\n/)
  if (!HEADER.test(header)) invalid()
  const nameAt = header.indexOf("NAME")
  const stateAt = header.indexOf("STATE")
  const maskAt = header.indexOf("GATEWAY KEY")
  const limitAt = header.indexOf("LIMIT")
  const modelsAt = header.indexOf("MODELS")
  const seen = new Set()

  return rows.map(line => {
    // Go's tabwriter aligns Unicode code points, including CJK and emoji.
    const columns = Array.from(line)
    const cell = (from, to) => columns.slice(from, to).join("").trim()
    if (columns.length <= modelsAt
      || ![nameAt, stateAt, maskAt, limitAt, modelsAt].every(at =>
        columns[at - 1] === " " && columns[at - 2] === " ")) invalid()

    const id = cell(0, nameAt)
    const name = cell(nameAt, stateAt)
    const state = STATE.exec(cell(stateAt, maskAt))?.[1]
    const limit = cell(limitAt, modelsAt)
    if (!isKeyId(id) || seen.has(id) || !state || !limit) invalid()
    seen.add(id)
    if (limit !== "-") onLimit?.(id, limit)
    return { id, name, enabled: state === "enabled" || state.startsWith("until "), limited: limit !== "-" }
  })
}

export async function listKeys(onLimit) {
  const exe = process.env.MAGPIE_EXE || (process.platform === "win32" ? "magpie.exe" : "magpie")
  let output
  try {
    const { stdout } = await run(exe, ["gateway-key", "list"], {
      windowsHide: true, timeout: 20_000, maxBuffer: 256 * 1024, encoding: "utf8",
    })
    output = stdout
  } catch {
    // Child-process errors can contain the full table and diagnostic text.
    throw new Error("gateway-key list failed")
  }
  return parseKeyCatalog(output, onLimit)
}
