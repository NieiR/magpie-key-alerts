import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { listen } from "./relay.js"
import { sendMail, validateMail } from "../mail.js"
import { send } from "../vendor/smtp.js"

const RECIPIENTS = ["接收方 <first@example.test>", "second@example.test"]
const LOOPBACK = "127.0.0.1"

test("validates presets and rejects SMTP and header injection without echoing settings", async () => {
  assert.doesNotThrow(() => validateMail({
    preset: "QQ",
    port: "465",
    user: "sender@example.test",
    pass: "fake-password",
  }, RECIPIENTS))
  assert.doesNotThrow(() => validateMail({ host: "localhost", secure: false }, RECIPIENTS))

  const smtp = { host: LOOPBACK, secure: false }
  const invalid = [
    [{ ...smtp, host: "private.local\r\nDATA" }, RECIPIENTS, /smtp\.host/],
    [{ ...smtp, host: "private.local\n" }, RECIPIENTS, /smtp\.host/],
    [{ ...smtp, port: 65536 }, RECIPIENTS, /smtp\.port/],
    [{ ...smtp, secure: "false" }, RECIPIENTS, /smtp\.secure/],
    [{ ...smtp, from: "private@example.test\r\nBcc: extra@example.test" }, RECIPIENTS, /smtp\.from/],
    [{ ...smtp, user: "sender@example.test", pass: "fake-password" }, RECIPIENTS, /requires implicit TLS/],
    [{ ...smtp, user: "sender\0extra", pass: "fake-password" }, RECIPIENTS, /smtp\.user/],
    [{ ...smtp, secure: true, pass: "fake-password" }, RECIPIENTS, /smtp\.pass requires smtp\.user/],
    [{ preset: "constructor" }, RECIPIENTS, /smtp\.host or a supported smtp\.preset/],
    [smtp, [], /nonempty array/],
    [smtp, ["private@example.test>, <extra@example.test"], /valid mail address/],
    [smtp, ["private@example.test\r\nRCPT TO: extra@example.test"], /valid mail address/],
  ]
  for (const [config, to, pattern] of invalid) {
    assert.throws(() => validateMail(config, to), error => {
      assert.match(error.message, pattern)
      assert.doesNotMatch(error.message, /@example\.test|fake-password|private\.local/)
      return true
    })
  }
  await assert.rejects(sendMail(smtp, RECIPIENTS, {
    subject: "private subject\r\nBcc: extra@example.test",
    text: "text",
  }), { message: "Mail subject must be a single line of text" })
})

test("delivers a Chinese UTF-8 message through a plaintext loopback relay", async t => {
  const server = await listen(t)
  const subject = "额度告警，密钥用量接近预算上限 🔔".repeat(4)
  const text = "余额低于阈值\n.\n邮件正文以 UTF-8 编码。"
  // A DATA terminator inside the source text must survive as ordinary text.
  await sendMail({ host: LOOPBACK, port: server.port, secure: false }, RECIPIENTS, { subject, text })
  assert.deepEqual(server.commands, [
    "EHLO magpie",
    "MAIL FROM:<postmaster@localhost>",
    "RCPT TO:<first@example.test>",
    "RCPT TO:<second@example.test>",
    "DATA", "QUIT",
  ])
  const split = server.content.indexOf("")
  const headers = server.content.slice(0, split).join("\r\n")
  const subjectHeader = /^Subject: (.*(?:\r\n .*)*)/m.exec(headers)[1]
  const decoded = [...subjectHeader.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)]
    .map(([, part]) => Buffer.from(part, "base64").toString("utf8"))
    .join("")
  assert.equal(decoded, subject)
  assert.match(headers, /Content-Type: text\/plain; charset="utf-8"/)
  assert.match(headers, /To: =\?UTF-8\?B\?.* <first@example\.test>,\r\n second@example\.test/)
  assert.equal(Buffer.from(server.content.slice(split + 1).join(""), "base64").toString("utf8"), text)
})

test("reports the final SMTP status without returning diagnostic text or sending DATA", async t => {
  const server = await listen(t, { rcptError: "550-recipient rejected\r\n550 private@example.test fake-password\r\n" })
  const config = { host: LOOPBACK, port: server.port, secure: false }
  await assert.rejects(sendMail(config, RECIPIENTS, { subject: "Test", text: "local test" }), {
    message: "SMTP server rejected the message (550)",
  })
  assert.equal(server.commands.includes("DATA"), false)
})

test("bounds the wait for a stalled connection", async t => {
  const server = await listen(t, { silent: true })
  await assert.rejects(send({ host: LOOPBACK, port: server.port, secure: false },
    RECIPIENTS, "", { timeoutMs: 50 }), { message: "smtp reply timed out" })
})

const openssl = spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0

test("uses implicit TLS and AUTH PLAIN, and verifies certificates by default", { skip: !openssl }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-key-alerts-smtp-"))
  const key = join(dir, "key.pem")
  const cert = join(dir, "cert.pem")
  t.after(() => {
    rmSync(key, { force: true })
    rmSync(cert, { force: true })
    rmdirSync(dir)
  })
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-sha256",
    "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" })
  const transport = { key: readFileSync(key), cert: readFileSync(cert) }
  const server = await listen(t, { transport })
  const smtp = {
    preset: "qq",
    host: LOOPBACK,
    port: server.port,
    user: "test-sign-in",
    pass: "test-app-password",
    from: "Sender <sender@example.test>",
  }
  const mail = { subject: "测试", text: "测试内容" }
  await assert.rejects(sendMail(smtp, RECIPIENTS, mail), { message: "SMTP connection or delivery failed" })
  assert.deepEqual(server.commands, [])

  await sendMail({ ...smtp, insecure: true }, RECIPIENTS, mail)
  const auth = server.commands.find(command => command.startsWith("AUTH PLAIN "))
  assert.ok(auth)
  assert.deepEqual(Buffer.from(auth.slice("AUTH PLAIN ".length), "base64").toString("utf8").split("\0"),
    ["", "test-sign-in", "test-app-password"])
  assert.ok(server.commands.includes("MAIL FROM:<sender@example.test>"))
  assert.ok(server.commands.includes("QUIT"))

  const rejecting = await listen(t, { transport, authError: "535 test-app-password rejected\r\n" })
  await assert.rejects(sendMail({ ...smtp, port: rejecting.port, insecure: true }, RECIPIENTS, mail), {
    message: "SMTP server rejected the message (535)",
  })
  assert.equal(rejecting.commands.some(command => command.startsWith("MAIL FROM:")), false)
})
