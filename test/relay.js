import net from "node:net"
import tls from "node:tls"

const LOOPBACK = "127.0.0.1"

export async function listen(t, { transport, authError, rcptError, silent } = {}) {
  const received = { commands: [], content: [] }
  const sockets = new Set()
  const onConnect = socket => {
    sockets.add(socket)
    socket.on("error", () => {})
    socket.on("close", () => sockets.delete(socket))
    if (silent) return
    let pending = ""
    let readingBody = false
    socket.write("220 mock relay\r\n")
    socket.setEncoding("utf8")
    socket.on("data", chunk => {
      pending += chunk
      let end
      while ((end = pending.indexOf("\r\n")) !== -1) {
        const line = pending.slice(0, end)
        pending = pending.slice(end + 2)
        if (readingBody) {
          if (line === ".") {
            readingBody = false
            socket.write("250 queued\r\n")
          } else {
            received.content.push(line)
          }
          continue
        }
        received.commands.push(line)
        if (line.startsWith("EHLO ")) {
          socket.write("250-mock relay\r\n250 AUTH PLAIN\r\n")
        } else if (line.startsWith("AUTH PLAIN ")) {
          socket.write(authError ?? "235 accepted\r\n")
        } else if (line.startsWith("MAIL FROM:")) {
          socket.write("250 sender accepted\r\n")
        } else if (line.startsWith("RCPT TO:")) {
          socket.write(rcptError ?? "250 recipient accepted\r\n")
        } else if (line === "DATA") {
          readingBody = true
          socket.write("354 continue\r\n")
        } else if (line === "QUIT") {
          socket.end("221 bye\r\n")
        } else {
          socket.write("500 unexpected command\r\n")
        }
      }
    })
  }
  const server = transport ? tls.createServer(transport, onConnect) : net.createServer(onConnect)
  server.on("connection", socket => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, LOOPBACK, resolve)
  })
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => server.close(resolve))
  })
  return { ...received, port: server.address().port }
}
