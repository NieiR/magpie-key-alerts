// Plain-text MIME assembly from Magpie Community Mail Watch.
// See LICENSE and UPSTREAM.md.

export function message({ from, to, subject, body, now = new Date() }) {
  const id = `<${now.getTime()}.${Math.random().toString(36).slice(2)}@magpie-mail-watch>`
  const date = now.toUTCString().replace("GMT", "+0000")
  const head = [
    `From: ${addr(from)}`,
    `To: ${to.map(addr).join(",\r\n ")}`,
    `Subject: ${word(subject ?? "")}`,
    `Date: ${date}`,
    `Message-ID: ${id}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="utf-8"',
    "Content-Transfer-Encoding: base64",
    "",
  ]
  return head.join("\r\n") + "\r\n" + b64(body ?? "") + "\r\n"
}

function b64(text) {
  return Buffer.from(text, "utf8").toString("base64").replace(/(.{76})/g, "$1\r\n")
}

function addr(a) {
  const s = String(a ?? "").replace(/[\r\n]+/g, " ").trim()
  if (!s) return "<postmaster@localhost>"
  const m = /^(.*)<([^>]*)>\s*$/.exec(s)
  if (!m) return s
  const name = m[1].trim()
  const box = m[2].trim()
  if (!name) return `<${box}>`
  if (/[^\x20-\x7e]/.test(name)) return `${word(name)} <${box}>`
  const quoted = name.replace(/^"|"$/g, "")
  const shown = /[@[\],;:()]/.test(quoted) ? `"${quoted}"` : quoted
  return `${shown} <${box}>`
}

// Each RFC 2047 encoded word must decode on its own. Chunk by whole
// code points, at most 45 UTF-8 bytes per block.
function word(s) {
  const v = String(s ?? "").replace(/[\r\n]+/g, " ")
  if (v.length <= 72 && !/[^\x20-\x7e]/.test(v)) return v
  const parts = []
  let cur = ""
  for (const ch of v) {
    if (cur && Buffer.byteLength(cur + ch, "utf8") > 45) {
      parts.push(Buffer.from(cur, "utf8").toString("base64"))
      cur = ""
    }
    cur += ch
  }
  if (cur) parts.push(Buffer.from(cur, "utf8").toString("base64"))
  return parts.map((p) => "=?UTF-8?B?" + p + "?=").join("\r\n ")
}
