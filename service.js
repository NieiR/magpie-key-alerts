import { randomBytes, randomUUID } from "node:crypto"
import { readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createSettings, PageError } from "./settings.js"
import { replaceMonitor } from "./key-alerts.hooks.js"

const port = 35053
const host = "127.0.0.1"
const base = fileURLToPath(new URL(".", import.meta.url))

async function page() {
  const [html, css, js] = await Promise.all(["index.html", "app.css", "app.js"].map(
    file => readFile(join(base, "ui", file), "utf8")))
  const nonce = randomBytes(18).toString("base64")
  const body = html.replace("/*STYLE*/", () => css).replace("/*SCRIPT*/", () => js).replace("NONCE", nonce)
  return { body, policy: "default-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; " +
    "script-src 'nonce-" + nonce + "'; style-src 'unsafe-inline'; connect-src 'self'" }
}

export function createHandler({ address, grant, html, handle }) {
  return async request => {
    const h = request.headers
    const path = new URL(request.url).pathname
    const headers = new Headers({
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    })
    const fail = (status, error) => Response.json({ error }, { headers, status })
    if (h.get("host") !== address || (h.has("origin") && h.get("origin") !== "null")) {
      return fail(403, "请从 Magpie 打开此页面。")
    }
    if (request.method === "GET" && path === "/") {
      headers.set("Content-Type", "text/html; charset=utf-8")
      headers.set("Content-Security-Policy", html.policy)
      return new Response(html.body, { headers })
    }
    if (!/^\/api\/(read|usage|save|test|test-feishu)$/.test(path)) return fail(404, "无此接口。")
    // A sandboxed frame has an opaque origin. Never rely on null Origin
    // alone. The capability comes from Magpie's page, not this listener.
    if (h.get("origin") !== "null") return fail(403, "请从 Magpie 打开此页面。")
    headers.set("Access-Control-Allow-Origin", "null")
    if (request.method === "OPTIONS") {
      headers.set("Access-Control-Allow-Methods", "POST")
      headers.set("Access-Control-Allow-Headers", "content-type, x-alerts-grant")
      return new Response(null, { status: 204, headers })
    }
    if (request.method !== "POST" || !grant || h.get("x-alerts-grant") !== grant) {
      return fail(403, "页面已过期，请刷新 Magpie。")
    }
    if (h.get("content-type")?.split(";")[0] !== "application/json") return fail(415, "格式错误。")
    let body
    try { body = await request.json() }
    catch { return fail(400, "无法识别请求。") }
    try {
      return Response.json(await handle(path.slice(5), body), { headers })
    } catch (error) {
      if (error instanceof PageError) return fail(error.status, error.message)
      return fail(500, "配置暂时不可用，请检查插件运行状态。")
    }
  }
}

export default async function init({ directory }, options = {}) {
  // Non-serving Magpie CLI processes get an ephemeral service port.
  const { pagePort, ...legacy } = options ?? {}
  if (pagePort != null && Number(pagePort) !== port) return {}
  const dir = join(directory, "key-alerts", "private")
  const html = await page()
  const grant = randomBytes(32).toString("hex")
  let handle
  const fetch = createHandler({ address: host + ":" + port, grant, html,
    handle: (...args) => {
      if (!handle) throw new PageError(503, "配置正在加载，请稍后刷新。")
      return handle(...args)
    } })
  // A host being replaced can hold the port briefly while draining.
  async function bind(attempt) {
    try {
      Bun.serve({ hostname: host, port, fetch, development: false, reusePort: false,
        maxRequestBodySize: 65536, idleTimeout: 45 })
    } catch {
      if (attempt < 30) setTimeout(() => void bind(attempt + 1), 1000).unref()
      else console.warn("[magpie-key-alerts] 本地配置端口不可用。")
      return
    }
    try {
      // Only the Magpie-served bootstrap can read this file. Never serve
      // it on the loopback API or put it in the release archive.
      const temp = join(base, "page", "grant." + randomUUID() + ".tmp")
      await writeFile(temp, "window.alertsGrant=" + JSON.stringify(grant) + ";\n", { mode: 0o600, flag: "wx" })
      await rename(temp, join(base, "page", "grant.js"))
      handle = await createSettings(dir, legacy, replaceMonitor)
    } catch {
      console.warn("[magpie-key-alerts] 无法初始化配置，请检查插件目录和本机加密配置。")
    }
  }
  await bind(0)
  return {}
}
