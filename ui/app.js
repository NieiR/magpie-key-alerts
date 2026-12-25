(() => {
  "use strict"
  const $ = id => document.getElementById(id)
  const params = new URLSearchParams(location.hash.slice(1))
  const grant = params.get("grant")
  document.documentElement.dataset.theme = params.get("theme") === "dark" ? "dark" : "light"
  try { history.replaceState(null, "", "#") } catch {}
  const records = new Map()
  let current, dirty = false, busy = false
  let refreshing = false, timer, lastUpdate = 0

  let view = "all", baseline = "", loaded = false, failed = false, testUntil = 0, robotTestUntil = 0
  const usable = key => key.enabled && key.limited
  const list = () => Array.from(records.values())
  const narrow = matchMedia("(max-width: 760px)")
  let active = null, listScroll = 0, lastKey, preferDetail = !narrow.matches
  const filterButtons = document.querySelectorAll("#filters button")
  let hideNotice

  function notice(message = "", bad = false) {
    clearTimeout(hideNotice)
    const el = $("notice")
    el.hidden = !message
    el.querySelector("span").textContent = message
    el.classList.toggle("bad", bad)
    el.setAttribute("role", bad ? "alert" : "status")
    if (message && !bad && !current?.legacy) hideNotice = setTimeout(() => { el.hidden = true }, 5500)
  }
  $("notice").querySelector("button").onclick = () => notice()

  // A host handover rotates the grant. Re-enter Magpie's protected bootstrap
  // once, never replay a write or discard unsaved edits.
  function expired(action) {
    if ((action === "read" || (action === "usage" && !busy)) && !dirty &&
      !params.has("renewed") && location.pathname.endsWith("/_magpie/service/")) {
      location.replace("../../index.html#renew")
    }
    throw new Error("页面已过期，请刷新 Magpie。")
  }

  async function api(action, data = {}) {
    if (!grant) expired(action)
    let response, value
    try {
      response = await fetch("api/" + action, {
        method: "POST", mode: "cors", credentials: "omit", redirect: "error", cache: "no-store",
        headers: { "Content-Type": "application/json", "X-Alerts-Grant": grant },
        body: JSON.stringify(data), signal: AbortSignal.timeout(40000),
      })
      value = await response.json()
    } catch { throw new Error("未连接到配置服务，请刷新 Magpie 后重试。") }
    if (response.status === 403) expired(action)
    if (!response.ok) throw new Error(value.error || "保存失败，请稍后再试。")
    params.delete("renewed")
    return value
  }

  function snapshot() {
    const rules = []
    for (const { key, pick, warn, pct, spent, recipient } of records.values()) {
      if (pick.checked) rules.push([key.id, warn.checked ? pct.value : false, spent.checked, recipient.value])
    }
    rules.sort(([a], [b]) => a.localeCompare(b))
    return JSON.stringify([$("enabled").checked, $("preset").value, $("user").value,
      $("interval").value, $("to").value, $("mailEnabled").checked, $("feishuEnabled").checked,
      $("signed").checked, $("keyword").value, $("removeFeishu").checked, rules])
  }

  function mailOpen(open) {
    $("mailPanel").hidden = !open
    $("mailToggle").setAttribute("aria-expanded", String(open))
  }

  function channelState() {
    const email = $("mailEnabled").checked
    $("mailFields").hidden = $("hint").hidden = $("test").hidden = !email
    const enabled = $("feishuEnabled").checked
    const removing = $("removeFeishu").checked
    const changed = !!$("webhook").value.trim()
    const keep = !!current?.hasWebhook && !changed
    const signed = $("signed").checked
    const keepSecret = keep && current.hasSecret && signed
    $("webhookStored").textContent = keep ? "已保存" : ""
    $("webhook").placeholder = keep ? "留空保留原地址" : "粘贴飞书自定义机器人地址"
    $("secretStored").textContent = keepSecret ? "已保存" : ""
    $("secret").disabled = !signed
    $("secret").placeholder = !signed ? "未开启签名校验" : keepSecret ? "留空保留原密钥" : "填写机器人的签名密钥"
    $("removeOption").hidden = !current?.hasWebhook || enabled
    $("robotFields").hidden = removing
    const canTest = keep && !removing && !$("secret").value && signed === !!current?.hasSecret &&
      $("keyword").value.trim() === (current?.settings?.feishuKeyword ?? "")
    $("robotTest").disabled = busy || !canTest || robotTestUntil > Date.now()
    $("robotTest").title = canTest ? "向已保存的飞书群发送一条测试消息" : "先保存机器人设置，再测试"
    $("robotHint").textContent = removing ? "保存后将移除机器人地址、签名密钥和关键词。" :
      enabled ? "所有已开启提醒的密钥共用此群。保存生效后，已达到阈值的密钥可能立即通知群成员。" :
      canTest ? "自动通知已关闭。发送测试消息会在已保存的飞书群中发出一条消息。" :
      "在飞书群中添加自定义机器人，复制 Webhook。可以先关闭飞书群通知并保存，测试成功后再开启。"
  }

  function state() {
    channelState()
    const smtp = current?.settings?.smtp
    const preset = $("preset").value
    const keep = current?.hasPassword && smtp.user === $("user").value.trim() && smtp.preset === preset
    const configured = keep && !$("appCode").value
    $("stored").textContent = keep ? "已保存" : ""
    $("appCode").placeholder = keep ? "留空保留原授权码" : "授权码或应用专用密码"
    $("self").disabled = !$("user").validity.valid || $("to").value.trim() === $("user").value.trim()
    $("self").hidden = Boolean($("to").value.trim())
    const cooldown = testUntil > Date.now()
    $("test").disabled = busy || !configured || cooldown
    $("test").title = cooldown ? "请稍后再试" : configured ? "只向已保存的发件邮箱发送" : "先保存发件邮箱和授权码"
    $("hint").textContent = (["163", "126"].includes(preset) ?
      "在网易邮箱「设置 → POP3/SMTP/IMAP」开启 IMAP/SMTP 服务，验证后获取客户端授权码。" :
      "请在邮箱中开启 SMTP 服务，使用授权码或应用专用密码。") +
      (configured ? "测试邮件只发给发件邮箱。" : "可先关闭提醒并保存邮箱，再向自己发送测试邮件。")
    $("save").disabled = busy || !dirty
    $("undo").disabled = busy
    $("settings").inert = busy
    $("enabled").disabled = $("mailToggle").disabled = busy || !current
    $("refresh").disabled = busy || !current || refreshing
    $("changes").hidden = !dirty
    $("pending").textContent = $("enabled").checked ? "保存后提醒生效" : "保存后提醒暂停"
    const live = current?.settings?.enabled
    $("status").textContent = !current ? "加载中" : dirty ? "未保存" : !current.settings ? "未配置" : live ? "运行中" : "已暂停"
    $("status").classList.toggle("live", !!live && !dirty)
  }

  function edit() {
    dirty = snapshot() !== baseline || Boolean($("appCode").value || $("webhook").value || $("secret").value)
    notice()
    state()
  }

  const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })
  const amount = (kind, value) => value === null ? "—" : kind === "cost" ? money.format(value) :
    kind === "stop" ? value + "%" : value.toLocaleString("en-US")
  const pad = n => String(n).padStart(2, "0")
  function time(ms, withDate) {
    const d = new Date(ms)
    const clock = pad(d.getHours()) + ":" + pad(d.getMinutes())
    return withDate ? d.getFullYear() + "/" + pad(d.getMonth()+1) + "/" + pad(d.getDate()) + " " + clock :
      clock + ":" + pad(d.getSeconds())
  }

  function append(parent, tag, text, cls) {
    const child = document.createElement(tag)
    child.textContent = text
    if (cls) child.className = cls
    parent.append(child)
    return child
  }

  function threshold(rec) {
    return rec.pick.checked && rec.warn.checked && rec.pct.validity.valid ? Number(rec.pct.value) : 80
  }

  function relativeTime(ms) {
    const minutes = Math.ceil((ms - Date.now()) / 60_000)
    if (minutes <= 0) return "等待更新"
    if (minutes < 60) return minutes + " 分钟后"
    if (minutes < 1440) return Math.floor(minutes / 60) + " 小时" +
      (minutes % 60 ? " " + minutes % 60 + " 分钟" : "") + "后"
    return Math.floor(minutes / 1440) + " 天" +
      (minutes % 1440 >= 60 ? " " + Math.floor(minutes % 1440 / 60) + " 小时" : "") + "后"
  }

  function percent(pct, spent) {
    if (pct === null) return "未知"
    if (!spent && pct >= 99.995 && pct <= 100) return "<100%"
    return (pct > 0 && pct < .005 ? "<0.01" : Number(pct.toFixed(2))) + "%"
  }

  function showMetric(rec, win, m) {
    const line = $("metric").content.firstElementChild.cloneNode(true)
    const cell = s => line.querySelector(s)
    const period = cell(".period")
    append(period, "span", win.label)
    if (m.kind !== "cost") append(period, "small", m.kind === "stop" ? "停用线" : "Token")
    if (win.spent && (rec.data.windows.length > 1 || win.metrics.length > 1) && (win.metrics.length === 1 || m.percent >= 100)) append(period, "small", "已耗尽", "spentNote")
    cell(".used b").textContent = amount(m.kind, m.used)
    cell(".cap").textContent = "/ " + amount(m.kind, m.cap)
    cell(".left b").textContent = win.preview && m.left === null ? "读取中" :
      m.kind === "stop" && m.left !== null ? m.left + " 个百分点" : amount(m.kind, m.left)
    const reset = cell("time")
    if (win.manual || !win.resetAt) {
      reset.textContent = win.manual ? "手动重置" : win.preview ? "读取中" : "暂时未知"
    } else {
      const date = new Date(win.resetAt)
      reset.dateTime = date.toISOString()
      const full = time(win.resetAt, true)
      reset.textContent = date.getFullYear() === new Date().getFullYear() ? full.slice(5) : full
      reset.title = full + "（设备本地时间）"
      append(cell(".reset"), "small", relativeTime(win.resetAt))
    }
    const bar = cell("progress")
    const pct = m.percent
    bar.hidden = pct === null
    if (pct !== null) bar.value = Math.min(100, pct)
    cell("strong").textContent = percent(pct, win.spent)
    line.classList.toggle("full", win.spent && pct >= 100)
    const label = win.label + (win.metrics.length > 1 ? " · " + unitFor(m.kind) : "")
    const id = JSON.stringify([win.label, win.models, m.kind, rec.metrics.filter(x =>
      x.win.label === win.label && x.win.models === win.models && x.m.kind === m.kind).length])
    rec.metrics.push({ line, pct, tick: cell(".gauge i"), win, m, label, id })
    rec.quota.append(line)
  }

  function showUsage(rec, data) {
    const box = rec.quota
    rec.data = data
    rec.metrics = []
    rec.exhausted = false
    rec.nextReset = Infinity
    rec.peak = -1
    box.replaceChildren()
    if (data && "today" in data) {
      const day = data.today
      const used = day ? "今日已用 " + amount("tokens", day.tokens) + " Token · " + amount("cost", day.cost) +
        (day.unpriced ? "（部分调用未定价）" : "") : "今日用量暂不可用"
      const summary = append(box, "div", used, "daily")
      append(summary, "span", "额度不限，无重置时间", "note")
      return !!day
    }
    if (!data?.windows) {
      append(box, "div", "额度暂时不可用，请稍后刷新。", "note")
      return false
    }
    for (const win of data.windows) {
      if (win.spent) rec.exhausted = true
      if (win.resetAt) rec.nextReset = Math.min(rec.nextReset, win.resetAt)
      const notes = [win.spent && win.metrics.length > 1 && !win.metrics.some(m => m.percent >= 100) && "已耗尽", win.models && "仅限 " + win.models,
        win.metrics.some(m => m.unpriced) && "费用不含未定价调用"]
      if (notes.some(Boolean)) append(box, "div", notes.filter(Boolean).join(" · "), notes[0] ? "spentNote" : "note")
      for (const m of win.metrics) {
        rec.peak = Math.max(rec.peak, m.percent ?? -1)
        showMetric(rec, win, m)
      }
    }
    return true
  }

  function sortRows() {
    const by = $("sort").value
    const rank = rec => usable(rec.key) ? 0 : rec.key.enabled ? 1 : 2
    const sorted = list().sort((a,b) => {
      if (by === "name") return a.name.localeCompare(b.name, "zh-CN")
      const diff = rank(a) - rank(b)
      if (diff) return diff
      if (by === "reset") return a.nextReset - b.nextReset || b.peak - a.peak
      return Number(b.exhausted) - Number(a.exhausted) || b.peak - a.peak
    })
    const parent = $("rows")
    sorted.forEach(({ row }, i) => {
      if (parent.children[i] !== row) parent.insertBefore(row, parent.children[i] ?? null)
    })
  }

  async function refreshUsage(initial) {
    if (refreshing || !current) return
    clearTimeout(timer)
    refreshing = true
    $("refresh").disabled = true
    $("quotaStamp").textContent = "正在更新额度…"
    const version = current
    try {
      const data = initial ?? await api("usage")
      if (current !== version) return
      let partial = false
      for (const rec of records.values()) {
        if (rec.key.enabled === undefined) continue
        if (!showUsage(rec, data.keys[rec.key.id])) partial = true
      }
      lastUpdate = data.updatedAt
      loaded = true
      failed = false
      $("quotaStamp").textContent = (partial ? "部分不可用 · " : "") + "更新于 " + time(lastUpdate)
      append($("quotaStamp"), "span", " · 本地时间", "zone")
      if (!active && !$("rows").contains(document.activeElement)) sortRows()
      updateRows(!active && preferDetail)
    } catch (error) {
      if (current !== version) return
      for (const rec of records.values()) {
        if (rec.key.enabled !== undefined && (!lastUpdate || rec.data?.windows?.some(w => w.preview))) showUsage(rec, null)
      }
      failed = true
      $("quotaStamp").textContent = "更新失败" + (lastUpdate ? " · 保留 " + time(lastUpdate) + " 的用量" : "") +
        " · " + error.message
      updateRows()
    } finally {
      refreshing = false
      $("refresh").disabled = busy
      if (current !== version) void refreshUsage()
      else if (!document.hidden) timer = setTimeout(() => void refreshUsage(), 60000)
    }
  }

  document.addEventListener("visibilitychange", () => {
    clearTimeout(timer)
    if (!document.hidden) void refreshUsage()
  })

  // The inspector and the list share the same live metrics and rule inputs.
  const unitFor = kind => kind === "tokens" ? "Token" : kind === "stop" ? "停用线" : "费用"
  function point(pct, radius) {
    const a = (145 + pct * 2.5) * Math.PI / 180
    return (210 + Math.cos(a) * radius).toFixed(2) + "," + (180 + Math.sin(a) * radius).toFixed(2)
  }
  const ticks = Array.from({ length: 101 }, (_, n) => {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path")
    path.setAttribute("d", "M" + point(n, 160) + "L" + point(n, n % 10 === 0 ? 134 : n % 5 ? 147 : 140))
    path.setAttribute("stroke-width", n % 10 === 0 ? "4.5" : "3.6")
    $("ticks").append(path)
    return path
  })

  function paintPin(rec) {
    const on = usable(rec.key) && rec.pick.checked && rec.warn.checked && rec.pct.validity.valid
    const at = threshold(rec)
    $("pin").setAttribute("d", on ? "M" + point(at,162) + "L" + point(at-1,176) + "L" + point(at+1,176) + "Z" : "")
    $("gLegend").textContent = on ? "预警线 " + at + "%" : !usable(rec.key) ? rec.reason.textContent :
      rec.pick.checked && rec.warn.checked ? "请填写阈值" : "未开启预警"
  }

  let shownMetrics
  function showDetail(rec) {
    const { metrics, key } = rec
    const selected = metrics.find(x => x.id === rec.periodId) ??
      metrics.find(x => x.win.spent && x.pct >= 100) ?? metrics.find(x => x.pct === rec.peak) ?? metrics[0]
    const periods = $("periods")
    const focused = periods.contains(document.activeElement)
    $("detailName").textContent = rec.name
    $("spread").hidden = !selected
    periods.hidden = !selected
    const note = $("detailNote")
    if (!selected) {
      shownMetrics = null
      periods.replaceChildren()
      note.hidden = false
      note.textContent = Array.from(rec.quota.querySelectorAll(".daily,.note"), el => el.firstChild?.textContent).join(" · ") ||
        (key.enabled === undefined ? "这把密钥已移除，可以关闭原有提醒。" : "正在读取额度…")
      return
    }
    rec.periodId = selected.id
    // Keep the period buttons mounted while editing so a blur/change
    // event cannot swallow a click on the next period.
    if (shownMetrics !== metrics) {
      periods.replaceChildren()
      for (const metric of metrics) {
        const same = metrics.filter(x => x.label === metric.label)
        const label = metric.label + (same.length > 1 ? " " + (same.indexOf(metric) + 1) : "")
        const tab = append(periods, metrics.length > 1 ? "button" : "span", label)
        if (metrics.length === 1) break
        tab.onclick = () => {
          rec.periodId = metric.id
          showDetail(rec)
        }
      }
      shownMetrics = metrics
    }
    if (metrics.length > 1) metrics.forEach((metric, i) => {
      const tab = periods.children[i]
      tab.setAttribute("aria-pressed", String(metric === selected))
      if (focused && metric === selected) tab.focus({ preventScroll:true })
    })
    const { m, win, pct, line } = selected
    const rate = percent(pct, win.spent)
    $("gNumber").textContent = rate.replace("%", "")
    if (rate.endsWith("%")) {
      const unit = document.createElementNS("http://www.w3.org/2000/svg","tspan")
      unit.textContent = "%"
      unit.setAttribute("dx","4")
      $("gNumber").append(unit)
    }
    $("gNumber").style.fontSize = Math.min(58, 360 / rate.length) + "px"
    $("spread").setAttribute("aria-label", "使用率 " + rate)
    ticks.forEach((t, i) => t.classList.toggle("filled", pct > 0 && i <= pct))
    paintPin(rec)
    $("usedLabel").textContent = "已用 / 上限" + (m.kind === "cost" ? "" : "（" + unitFor(m.kind) + "）")
    $("usedDetail").textContent = amount(m.kind, m.used)
    append($("usedDetail"), "span", " / " + amount(m.kind, m.cap))
    $("leftDetail").textContent = line.querySelector(".left b").textContent
    if (m.kind === "tokens" && m.left !== null) append($("leftDetail"), "span", " Token")
    $("resetDetail").textContent = line.querySelector("time").textContent
    if (win.resetAt && !win.manual) append($("resetDetail"), "small", relativeTime(win.resetAt))
    note.textContent = [win.models && "仅限 " + win.models, m.unpriced && "费用不含未定价调用",
      metrics.length > 1 && "提醒规则适用于这把密钥的所有额度周期和指标。"].filter(Boolean).join(" · ")
    note.hidden = !note.textContent
  }

  function firstVisible() {
    const row = $("rows").querySelector(".item:not([hidden])")
    return list().find(rec => rec.row === row)
  }

  function revealSelection() {
    if (!active || narrow.matches) return
    active.row.scrollIntoView({ block:"nearest" })
    // Short windows let the entire detail form scroll with the document.
    const panel = $("detail")
    if (panel.getBoundingClientRect().top < 0) panel.scrollIntoView({ block:"start" })
  }
  function inspect(rec, focus = true) {
    const previous = active
    if (focus) preferDetail = !!rec
    if (!previous && rec) listScroll = window.scrollY
    if (rec) lastKey = rec.key.id
    active = rec
    $("detail").hidden = !rec
    $("settings").classList.toggle("inspecting", !!rec)
    if (rec) batchOpen(false)
    updateRows()
    if (!focus) return
    if (rec) {
      if (narrow.matches || !previous) window.scrollTo(0, 0)
      $("detailName").focus({ preventScroll:true })
      revealSelection()
    } else {
      window.scrollTo(0, listScroll)
      if (previous && !previous.row.hidden) previous.keyName.focus({ preventScroll:true })
      else $("filter").focus({ preventScroll:true })
    }
  }
  function modeControl() {
    $("back").textContent = active ? narrow.matches ? "返回清单" : "用量清单" : "密钥详情"
    $("back").setAttribute("aria-expanded", String(!!active))
  }
  narrow.addEventListener("change", modeControl)
  $("back").onclick = () => {
    const last = records.get(lastKey)
    inspect(active ? null : last && !last.row.hidden ? last : firstVisible())
  }
  document.addEventListener("keydown", e => {
    if (active && e.key === "Escape" && !e.isComposing && !busy && e.target !== $("filter")) inspect(null)
  })

  function updateRule(rec) {
    const { key, pick, warn, pct, spent, recipient, editRule, reason } = rec
    const on = pick.checked
    const available = usable(key)
    warn.disabled = spent.disabled = recipient.disabled = !on
    recipient.parentElement.hidden = !$("mailEnabled").checked
    pct.disabled = !on || !warn.checked
    rec.detailPick.checked = on
    rec.detailPick.disabled = pick.disabled
    rec.slider.disabled = pct.disabled
    if (pct.validity.valid) {
      rec.slider.value = pct.value
      rec.slider.style.setProperty("--pct", (Number(pct.value)-1)/98*100 + "%")
    }
    const opened = rec === active
    editRule.setAttribute("aria-expanded", String(opened))
    rec.keyName.setAttribute("aria-expanded", String(opened))
    rec.row.classList.toggle("selected", opened)
    reason.hidden = available || !pick.disabled
    pick.parentElement.hidden = !reason.hidden
    rec.editor.hidden = !opened || pick.disabled
    pick.title = on ? [warn.checked && "预警 " + pct.value + "%", spent.checked && "耗尽通知"].filter(Boolean).join(" · ") : "开启提醒"
    const at = threshold(rec)
    for (const { line, pct: used, tick } of rec.metrics) {
      line.classList.toggle("high", !line.classList.contains("full") && used !== null && used >= at)
      tick.hidden = !on || !warn.checked || !pct.validity.valid || used === null || !available
      if (!tick.hidden) {
        tick.style.left = at + "%"
        tick.title = "预警阈值 " + at + "%"
      }
    }
  }

  const marked = () => list().filter(r => r.mark.checked && !r.row.hidden && usable(r.key))

  function updateRows(reselect = false) {
    const term = $("filter").value.trim().toLowerCase()
    const counts = { all: records.size, picked: 0, high: 0, spent: 0, normal: 0 }
    let visible = 0, available = 0, cycles = 0
    for (const rec of records.values()) {
      const { key, row, pick } = rec
      updateRule(rec)
      const high = !!key.enabled && !rec.exhausted && rec.peak >= threshold(rec)
      const spent = !!key.enabled && rec.exhausted
      const normal = usable(key) && !high && !spent && rec.peak >= 0
      const status = !usable(key) ? rec.reason.textContent : spent ? "已耗尽" : high ? "用量偏高" :
        normal ? "正常" : rec.metrics.length ? "用量未知" : loaded || failed ? "暂不可用" : "读取中"
      const tone = spent ? "spent" : high ? "high" : normal ? "normal" : "muted"
      row.dataset.tone = tone
      rec.health.textContent = status
      if (active === rec) {
        const risk = rec.metrics.length > 1 && (spent || high) &&
          rec.metrics.find(metric => spent ? metric.win.spent && metric.pct >= 100 : metric.pct >= threshold(rec))
        $("detailState").textContent = risk ? risk.label + " · " + status : status
        $("detailState").dataset.tone = tone
      }
      rec.miniPct.textContent = rec.peak < 0 ? "—" : percent(rec.peak, rec.exhausted)
      rec.miniTrack.firstElementChild.style.width = Math.max(0, Math.min(100, rec.peak)) + "%"
      if (normal) counts.normal++
      const matches = view === "all" || (view === "normal" && normal) || (view === "picked" && pick.checked) ||
        (view === "high" && high) || (view === "spent" && spent)
      if (pick.checked) counts.picked++
      if (high) counts.high++
      if (spent) counts.spent++
      const found = (rec.name + " " + key.id.slice(-6)).toLowerCase().includes(term)
      row.hidden = (reselect || rec !== active) && (!matches || !found)
      if (row.hidden) continue
      visible++
      cycles += rec.data?.windows?.length ?? 0
      if (usable(key)) available++
    }
    if (reselect && preferDetail && (!active || active.row.hidden)) {
      const next = firstVisible() ?? null
      if (next !== active) return inspect(next, false)
    }
    modeControl()
    $("back").disabled = !visible
    $("railCount").textContent = pad(visible)
    if (active) showDetail(active)
    for (const button of filterButtons) {
      const type = button.dataset.view
      button.setAttribute("aria-pressed", String(view === type))
      button.classList.toggle("hasMatches", loaded && counts[type] > 0)
      button.querySelector("strong").textContent = !loaded && ["high", "spent", "normal"].includes(type) ? "—" : counts[type]
    }
    const checked = marked().length
    $("all").disabled = !available
    $("all").checked = available > 0 && checked === available
    $("all").indeterminate = checked > 0 && checked !== available
    $("bulkCount").textContent = "已选 " + checked + " 把"
    $("batchSettings").hidden = !checked || !!active
    if (!checked) batchOpen(false)
    $("count").textContent = "共 " + visible + " 把密钥" + (loaded ? " · " + cycles + " 个额度周期" : "")
    $("empty").hidden = !!visible
    $("clear").hidden = view === "all" && !term
    $("empty").querySelector("p").textContent = !records.size ? "还没有网关密钥，请先在「网关」中创建。" :
      term ? "没有找到匹配的密钥" : view === "picked" ? "暂无已开启提醒的密钥。" :
      !loaded ? (failed ? "暂时无法读取额度，请刷新重试。" : "正在读取额度…") :
      view === "normal" ? "没有用量正常的限额密钥" : view === "spent" ? "当前没有已耗尽的密钥" : "当前没有用量偏高的密钥"
    $("foot").hidden = !visible
  }

  function draw(catalog, rules, drafts, previous = new Map(records)) {
    const { preview, usage } = current
    delete current.preview
    delete current.usage
    const detailId = active?.key.id
    active = null
    shownMetrics = null
    $("editors").replaceChildren()
    records.clear()
    $("rows").replaceChildren()
    const ids = new Set(catalog.map(k => k.id))
    const keys = [...catalog, ...rules.filter(r => !ids.has(r.id)).map(r => ({ id: r.id, name: "已移除的密钥" }))]
    for (const key of keys) {
      const rule = rules.find(k => k.id === key.id)
      const row = $("rule").content.firstElementChild.cloneNode(true)
      const name = key.name || "未命名密钥"
      const rec = { key, row, name, metrics: [], nextReset: Infinity, peak: -1, exhausted: false }
      for (const field of ["pick", "warn", "pct", "spent", "recipient", "editor", "editRule", "quota", "reason", "keyName", "detailPick", "slider", "health", "mark", "miniPct", "miniTrack"]) {
        rec[field] = row.querySelector("." + field)
      }
      records.set(key.id, rec)
      $("editors").append(rec.editor)
      rec.periodId = previous.get(key.id)?.periodId
      rec.mark.disabled = !usable(key)
      rec.mark.checked = usable(key) && !!previous.get(key.id)?.mark.checked
      const { pick, warn, pct, spent, recipient, reason, editRule } = rec
      row.querySelector(".identity b").textContent = name
      row.querySelector(".identity small").textContent = "··· " + key.id.slice(-6)
      pick.checked = Boolean(rule)
      warn.checked = rule?.warnAt !== false
      pct.value = rule?.warnAt || 80
      spent.checked = rule?.exhausted ?? true
      recipient.value = rule?.to?.join(", ") ?? ""
      const draft = drafts?.get(key.id)
      if (draft) {
        warn.checked = draft.warn.checked
        pct.value = draft.pct.value
        spent.checked = draft.spent.checked
        recipient.value = draft.recipient.value
        pick.checked = draft.pick.checked
      }
      if (key.enabled !== undefined) {
        const old = previous.get(key.id)
        if (preview?.[key.id]) showUsage(rec, preview[key.id])
        else if (old?.data && key.limited === old.key.limited) showUsage(rec, old.data)
        else append(rec.quota, "div", "正在读取额度…", "note")
      }
      for (const [field, label] of [[pick,"启用提醒"], [rec.mark,"批量选择"], [rec.detailPick,"详情中启用提醒"], [rec.slider,"滑动调整阈值"], [warn,"开启预警"], [pct,"预警阈值"], [spent,"耗尽通知"], [recipient,"收件人"]]) {
        field.setAttribute("aria-label", label + " · " + name)
      }
      if (!usable(key)) {
        pick.disabled = !rule
        row.classList.add("inactive")
        reason.textContent = key.enabled === undefined ? "已移除" : !key.enabled ? "停用或失效" : "未设限额"
        reason.title = !key.enabled ? "请在网关检查密钥状态" : "在「网关」设置上限后即可添加提醒"
      }
      editRule.setAttribute("aria-label", "查看详情 · " + name)
      rec.keyName.title = "查看详情 · " + name + " · " + key.id.slice(-6)
      row.querySelector(".keyLine").onclick = e => {
        if (e.target.closest("label,input") || window.getSelection()?.type === "Range") return
        const metric = rec.metrics.find(x => x.line.contains(e.target))
        if (metric) rec.periodId = metric.id
        inspect(rec)
      }
      $("rows").append(row)
    }
    sortRows()
    inspect(records.get(detailId) ?? null, false)
    if (preview && !active && preferDetail && list().some(rec => rec.metrics.length)) updateRows(true)
    void refreshUsage(usage)
  }

  function render(data) {
    current = data
    dirty = false
    const s = data.settings
    $("user").value = s?.smtp?.user ?? ""
    $("appCode").value = $("webhook").value = $("secret").value = ""
    $("mailEnabled").checked = s?.mailEnabled ?? Boolean(s?.smtp)
    $("feishuEnabled").checked = !!s?.feishuEnabled
    $("signed").checked = !!data.hasSecret
    $("removeFeishu").checked = false
    $("keyword").value = s?.feishuKeyword ?? ""
    $("preset").value = s?.smtp?.preset ?? "qq"
    $("interval").value = s?.intervalSeconds ?? 120
    $("enabled").checked = s?.enabled ?? false
    $("to").value = s?.to?.join(", ") ?? ""
    draw(data.catalog, s?.keys ?? [])
    baseline = snapshot()
    $("settings").hidden = false
    $("retry").hidden = true
    if (data.legacy) mailOpen(true)
    notice(data.legacy ? "正在使用旧版设置。首次在此保存时请填写授权码，之后以页面配置为准。" : "")
    for (const el of document.querySelectorAll("[aria-invalid]")) el.removeAttribute("aria-invalid")
    state()
  }

  function invalid(el, message) {
    if ($("mailPanel").contains(el)) mailOpen(true)
    const row = el.closest(".editor")
    if (row || el === $("all")) {
      view = "all"
      $("filter").value = ""
      preferDetail = !!row
      inspect(row ? list().find(r => r.editor === row) : null, false)
    }
    el.setAttribute("aria-invalid", "true")
    el.scrollIntoView({ block: "center" })
    el.focus({ preventScroll:true })
    throw new Error(message)
  }

  function addresses(el) {
    const values = [...new Set(el.value.split(/[,;，；\s]+/).filter(Boolean))]
    if (values.some(s => !/^[^@<>\s]+@[^@<>\s]+$/.test(s))) invalid(el, "请检查邮箱格式，多个地址用逗号分隔。")
    return values
  }

  function rules(validate, defaults) {
    const result = []
    for (const { pick, key, warn, pct, spent, recipient } of records.values()) {
      if (!pick.checked) continue
      if (validate && !warn.checked && !spent.checked) invalid(warn, "请至少开启用量预警或耗尽通知中的一种。")
      if (validate && warn.checked && !pct.validity.valid) invalid(pct, "预警阈值应为 1 到 99 的整数。")
      const to = validate ? ($("mailEnabled").checked ? addresses(recipient) : []) : recipient.value ? [recipient.value] : []
      if (validate && $("mailEnabled").checked && !to.length && !defaults.length) invalid($("to"), "请填写默认收件人，或为每把密钥指定收件人。")
      result.push({ id: key.id, warnAt: warn.checked ? Number(pct.value) : false,
        exhausted: spent.checked, ...(to.length ? { to } : {}) })
    }
    if (validate && $("enabled").checked && !list().some(r => usable(r.key) && r.pick.checked)) {
      invalid($("all"), "启用提醒前，请至少为一把已设额度的可用密钥打开提醒。也可以先关闭提醒，仅保存通知设置。")
    }
    return result
  }

  function batchOpen(open) {
    $("batchFields").hidden = !open
    $("batch").setAttribute("aria-expanded", String(open))
    $("batch").textContent = open ? "取消批量设置" : "批量设预警"
  }

  $("batch").onclick = () => {
    batchOpen($("batchFields").hidden)
    if (!$("batchFields").hidden) {
      $("batchPct").focus()
      $("batchPct").select()
    }
  }
  $("applyBatch").onclick = () => {
    if (!$("batchPct").validity.valid) {
      notice("批量预警阈值应为 1 到 99 的整数。", true)
      $("batchPct").focus()
      return
    }
    let n = 0
    for (const rec of marked()) {
      rec.pick.checked = true
      rec.warn.checked = true
      rec.pct.value = $("batchPct").value
      n++
    }
    batchOpen(false)
    edit()
    updateRows()
    notice("已为 " + n + " 把密钥设置 " + $("batchPct").value + "% 预警。" + (dirty ? "保存后生效。" : ""))
  }

  function setMarked(on) {
    for (const rec of marked()) rec.pick.checked = on
    batchOpen(false)
    edit()
    updateRows()
  }
  $("batchOn").onclick = () => setMarked(true)
  $("batchOff").onclick = () => setMarked(false)
  $("unmark").onclick = () => {
    for (const rec of list()) rec.mark.checked = false
    updateRows()
  }

  $("batchPct").onkeydown = e => {
    if (e.key === "Enter") $("applyBatch").click()
  }
  filterButtons.forEach(button => {
    button.onclick = () => {
      view = button.dataset.view
      updateRows(true)
    }
  })
  $("clear").onclick = () => {
    $("filter").value = ""
    view = "all"
    updateRows(true)
  }
  $("mailToggle").onclick = () => mailOpen($("mailPanel").hidden)
  $("self").onclick = () => {
    $("to").value = $("user").value.trim()
    $("to").removeAttribute("aria-invalid")
    edit()
  }
  $("filter").oninput = () => updateRows(true)
  $("sort").onchange = () => {
    sortRows()
    revealSelection()
  }
  $("enabled").onchange = () => {
    if ($("enabled").checked && !($("mailEnabled").checked && current.hasPassword || $("feishuEnabled").checked && current.hasWebhook)) mailOpen(true)
    edit()
  }
  $("settings").addEventListener("input", e => {
    if (["filter","sort","batchPct"].includes(e.target.id)) return
    e.target.removeAttribute("aria-invalid")
    const el = e.target
    if (el === $("feishuEnabled") && el.checked) $("removeFeishu").checked = false
    if (el === $("signed") && !el.checked) $("secret").value = ""
    if (el === $("all") || el.classList.contains("mark")) {
      if (el === $("all")) {
        for (const { key, row, mark } of records.values()) {
          if (!row.hidden && usable(key)) mark.checked = el.checked
        }
      }
      updateRows()
      return
    }
    if (active && active.editor.contains(el)) {
      if (el === active.slider) {
        active.pct.value = el.value
        active.pct.removeAttribute("aria-invalid")
      }
      if (el === active.detailPick) active.pick.checked = el.checked
      if (el === active.pct || el === active.slider) {
        updateRule(active)
        paintPin(active)
        edit()
        return
      }
    }
    if (el.type === "checkbox") updateRows()
    edit()
  })
  $("settings").addEventListener("change", e => {
    if (active && (e.target === active.pct || e.target === active.slider)) updateRows()
  })

  async function perform(fn, action) {
    if (busy) return
    busy = true
    state()
    if (action === "save") $("save").querySelector("span").textContent = "保存中…"
    if (action === "test" || action === "robotTest") $(action).querySelector("span").textContent = "发送中…"
    try { await fn() }
    catch (error) {
      notice(error.message, true)
      $("retry").hidden = Boolean(current)
    } finally {
      busy = false
      $("save").querySelector("span").textContent = "保存设置"
      state()
    }
  }
  $("refresh").onclick = () => perform(async () => {
    const data = await api("read", { dashboard: true, fresh: true })
    if (current.version !== data.version && dirty) throw new Error("配置已在别处更新，请刷新页面。")
    if (!dirty) render(data)
    else {
      current = data
      draw(data.catalog, rules(false), new Map(records))
    }
  })
  $("undo").onclick = () => {
    render(current)
    batchOpen(false)
    notice("已撤销本次修改。")
  }
  $("save").onclick = () => {
    if (busy || !dirty) return
    const mailEnabled = $("mailEnabled").checked
    const feishuEnabled = $("feishuEnabled").checked
    const removeFeishu = $("removeFeishu").checked
    const webhook = removeFeishu ? "" : $("webhook").value.trim()
    const signed = !removeFeishu && $("signed").checked
    const secret = signed ? $("secret").value.trim() : ""
    const keyword = removeFeishu ? "" : $("keyword").value.trim()
    const settings = { enabled: $("enabled").checked, mailEnabled, feishuEnabled, intervalSeconds: Number($("interval").value) }
    try {
      if (settings.enabled && !mailEnabled && !feishuEnabled) invalid($("mailEnabled"), "请开启邮件或飞书群通知，也可以关闭提醒总开关。")
      if (!$("interval").validity.valid) invalid($("interval"), "检查间隔应为 30 到 3600 秒的整数。")
      if (mailEnabled) {
        if (!$("user").validity.valid) invalid($("user"), "请填写正确的发件邮箱。")
        if (!$("stored").textContent && !$("appCode").value.trim()) invalid($("appCode"), "请填写邮箱授权码或应用专用密码。")
        settings.smtp = { user: $("user").value.trim(), preset: $("preset").value }
        const to = addresses($("to"))
        if (to.length) settings.to = to
      }
      if (webhook && !/^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]{16,128}$/.test(webhook)) {
        invalid($("webhook"), "请粘贴飞书自定义机器人提供的完整 Webhook 地址。")
      }
      if ((feishuEnabled || signed || keyword) && !webhook && !current.hasWebhook) invalid($("webhook"), "请填写飞书机器人地址。")
      if (signed && !secret && (webhook || !current.hasSecret)) invalid($("secret"), "请填写机器人的签名密钥。")
      if (keyword) settings.feishuKeyword = keyword
      settings.keys = rules(true, settings.to ?? [])
    } catch (error) {
      notice(error.message, true)
      return
    }
    void perform(async () => {
      const data = await api("save", { version: current.version, settings,
        appCode: mailEnabled ? $("appCode").value : "", webhook, signed, secret, removeFeishu })
      render(data)
      batchOpen(false)
      notice(settings.enabled ? "已保存，提醒规则已生效。" : "已保存，提醒已暂停。可在「通知设置」中测试。")
    }, "save")
  }
  function cooldown(id, until) {
    const seconds = Math.ceil((until - Date.now()) / 1000)
    const label = id === "test" ? "发送测试邮件" : "发送测试消息"
    $(id).querySelector("span").textContent = seconds > 0 ? seconds + " 秒后可重试" : label
    if (seconds > 0) setTimeout(() => cooldown(id, until), 1000)
    else state()
  }
  $("test").onclick = () => perform(async () => {
    testUntil = Date.now() + 60000
    try {
      await api("test", { version: current.version })
      notice("测试邮件已提交，请在发件邮箱中查收。")
    } finally { cooldown("test", testUntil) }
  }, "test")
  $("robotTest").onclick = () => perform(async () => {
    robotTestUntil = Date.now() + 60000
    try {
      await api("test-feishu", { version: current.version })
      notice("飞书已接收测试消息，请在对应群聊中查看。")
    } finally { cooldown("robotTest", robotTestUntil) }
  }, "robotTest")
  $("retry").onclick = () => perform(async () => render(await api("read", { dashboard: true })))
  $("retry").onclick()
})()
