magpie.ready.then(() => {
  if (!window.alertsGrant || !magpie.service) {
    document.querySelector("#status").textContent = "请在 Magpie 网页管理端打开额度提醒。若已打开，请刷新后重试。"
    return
  }
  const url = new URL(magpie.service)
  if (url.origin !== new URL(location.href).origin) throw new Error()
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    document.querySelector("#status").textContent = "请通过 HTTPS 或本机回环地址打开管理端，再配置通知渠道。"
    return
  }
  url.hash = new URLSearchParams({ grant: window.alertsGrant, theme: magpie.theme.dark ? "dark" : "light" })
  location.replace(url.href)
}).catch(() => { document.querySelector("#status").textContent = "配置页面加载失败，请刷新 Magpie。" })
