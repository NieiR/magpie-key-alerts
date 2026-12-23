import assert from "node:assert/strict"
import http from "node:http"
import test from "node:test"
import { readToday } from "../today.js"

const ID = "aaaaaaaaaaaaaaaaaaaaaaaa"
const SECOND = "bbbbbbbbbbbbbbbbbbbbbbbb"
const FAILURE = { message: "无法读取本机 Magpie 的今日用量" }

function env(t, key, value) {
  const previous = process.env[key]
  process.env[key] = value
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
}

async function listen(t, handler, host = "127.0.0.1") {
  const server = http.createServer(handler)
  const sockets = new Set()
  server.on("connection", socket => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, host, resolve)
  })
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => server.close(resolve))
  })
  const address = host.includes(":") ? `[${host}]` : host
  return `${address}:${server.address().port}`
}

test("reads a local summary directly with only caller-key totals", async t => {
  let requested
  let proxyRequests = 0
  const proxy = await listen(t, (_req, res) => { proxyRequests++; res.end() })
  env(t, "HTTP_PROXY", `http://${proxy}`)
  env(t, "http_proxy", `http://${proxy}`)
  const restoreProxy = http.setGlobalProxyFromEnv?.({ HTTP_PROXY: `http://${proxy}` })
  if (restoreProxy) t.after(restoreProxy)
  env(t, "MAGPIE_ADDR", await listen(t, (req, res) => {
    requested = { method: req.method, url: req.url, headers: req.headers }
    res.end(JSON.stringify({
      period: "today",
      callerKeys: [
        { id: SECOND, callerKeyId: ID, input: 10, output: 20, cost: 0.42, unpriced: 2,
          cache_read: 40, cache_write: 80, callerKeyName: "测试" },
        { callerKeyId: SECOND, input: 0, output: 5, cost: 0, unpriced: 1 },
      ],
      providerKeys: [{ id: "cccccccccccccccccccccccc", input: 500 }],
    }))
  }))
  assert.deepEqual(await readToday(), new Map([
    [ID, { tokens: 30, cost: 0.42, unpriced: 2 }],
    [SECOND, { tokens: 5, cost: 0, unpriced: 1 }],
  ]))
  assert.equal(requested.method, "GET")
  assert.equal(requested.url, "/v1/magpie/usage?period=today")
  for (const header of ["authorization", "proxy-authorization", "x-api-key", "cookie"]) {
    assert.equal(requested.headers[header], undefined)
  }
  assert.equal(proxyRequests, 0)
})

test("returns an empty map for a valid empty IPv6 loopback summary", async t => {
  const address = await listen(t, (_req, res) => res.end('{"callerKeys":[]}'), "::1")
  env(t, "MAGPIE_ADDR", address.replace("[::1]", "[0:0:0:0:0:0:0:1]"))
  assert.deepEqual(await readToday(), new Map())
})

test("rejects invalid endpoint forms before making any request", async t => {
  const address = await listen(t, (_req, res) => res.end('{"callerKeys":[]}'))
  const port = address.slice(address.lastIndexOf(":") + 1)
  env(t, "MAGPIE_ADDR", address)
  for (const value of [`0.0.0.0:${port}`, `localhost:${port}`, `192.0.2.1:${port}`,
    `http://${address}`, `user@${address}`, `${address}/`, `${address}\n`, "127.0.0.1:0"]) {
    process.env.MAGPIE_ADDR = value
    await assert.rejects(readToday(), FAILURE)
  }
})

test("does not follow redirects and hides response bodies on errors", async t => {
  let hits = 0
  const target = await listen(t, (_req, res) => { hits++; res.end('{"callerKeys":[]}') })
  env(t, "MAGPIE_ADDR", await listen(t, (_req, res) => {
    res.writeHead(302, { location: `http://${target}/private` })
    res.end("fixture-only response material")
  }))
  await assert.rejects(readToday(), FAILURE)
  assert.equal(hits, 0)
})

test("rejects a malformed accounting result and enforces the streaming size limit", async t => {
  let malformed = true
  env(t, "MAGPIE_ADDR", await listen(t, (_req, res) => {
    if (malformed) {
      res.end(JSON.stringify({ callerKeys: [{ callerKeyId: ID, input: -1, output: 2, cost: 0, unpriced: 0 }] }))
    } else {
      res.write(Buffer.alloc(8 * 1024 * 1024, 32))
      res.end('{"callerKeys":[]}')
    }
  }))
  await assert.rejects(readToday(), FAILURE)
  malformed = false
  await assert.rejects(readToday(), FAILURE)
})

test("bounds a stalled response", { timeout: 8000 }, async t => {
  env(t, "MAGPIE_ADDR", await listen(t, (_req, res) => {
    res.writeHead(200)
    res.write('{"callerKeys":[')
  }))
  await assert.rejects(readToday(), FAILURE)
})
