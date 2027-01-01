-- One list, one detail view. Only the selected job can receive an action.
local Board = rex.block_type({ name = "dev.rexpack.board", title = "rex-pack · Workers" })
local function ink(fg, bg, bold)
  return rex.tui.style({ fg = fg, bg = bg, bold = bold or false })
end
local melon = "#80F2BD"
local berry = "#FF8DAF"
local grape = "#BEACFF"
local dark = "#151428"
local mint, pink, lilac = ink(melon, nil, true), ink(berry, nil, true), ink(grape, nil, true)
local muted = ink("#92A0BA")
local candy = ink(dark, melon, true)
local plum = ink(dark, grape, true)
local key = ink("#DFE5FF", "#2C304A", true)
local bold = rex.tui.style({ bold = true })
local function clip(s, n)
  if n < 2 then
    return ""
  end
  local i = utf8.offset(s, n + 1)
  if not i then
    return s
  end
  return s:sub(1, utf8.offset(s, n) - 1) .. "…"
end
local function cell(s, n)
  local v = clip(s, n)
  return v .. string.rep(" ", math.max(0, n - utf8.len(v)))
end
local function selected(b)
  for i, r in ipairs(b.rows or {}) do
    if r.id == b.state.id then
      return r, i
    end
  end
  return nil, 0
end
local function change(b, id)
  b.choice, b.menu = nil, nil
  b.state.id = id
  b.offset = 0
  b.notice = nil
end
local function move(b, n)
  b.notice = nil
  if b.detail and b.menu then
    b.choice = math.max(1, math.min(b.menu + 1, (b.choice or 1) + n))
  elseif b.detail then
    b.offset = math.max(0, math.min(b.limit or 0, (b.offset or 0) + n))
  else
    local _, i = selected(b)
    local row = (b.rows or {})[i + n]
    if row then
      change(b, row.id)
    end
  end
end
local function down(b)
  move(b, 1)
end
local function up(b)
  move(b, -1)
end
local function back(b)
  b.choice, b.menu = nil, nil
  b.detail = false
  b.offset = 0
  b.notice = nil
end
local function queue(b, r, action, text)
  if b.pending or not r.epoch then
    return
  end
  b.pending =
    { id = r.id, epoch = r.epoch, action = action, text = text, seq = r.request and r.request.seq }
  b.notice = "Sending…"
end
-- The original terminal remains available for secret or multi-part input.
local function terminal(b)
  local r = selected(b)
  if not r then
    return
  end
  if r.revealed then
    queue(b, r, "hide")
  elseif r.placement == "detached" then
    queue(b, r, "show")
  else
    b.notice = "Terminal unavailable"
  end
end
local function needsTerminal(r)
  return r.revealed or r.request and (not r.request.inline or r.placement ~= "detached")
end
local function action(r)
  if r.revealed then
    return "Hide terminal"
  end
  if needsTerminal(r) then
    return "Open terminal"
  end
  if r.request then
    return r.status == "Question" and "Answer" or "Decide"
  end
  if r.possibleQuestion then
    return "Reply"
  end
  return r.status == "done" and "Follow up" or "Message"
end
local function enter(b)
  local r = selected(b)
  if not r or b.pending then
    return
  end
  b.notice = nil
  if not b.detail then
    b.detail = true
    b.offset = 0
    return
  end
  if needsTerminal(r) then
    terminal(b)
    return
  end
  if r.request and (b.offset or 0) < (b.reviewUntil or 0) then
    b.notice = "Scroll down to read the complete request first."
    return
  end
  if b.menu and not r.request and r.suggestions then
    local reply = r.suggestions[b.choice or 1]
    if reply then
      queue(b, r, "reply", reply)
      return
    end
  end
  if b.menu and r.request and r.request.choices == b.menu then
    local pick = b.choice or 1
    if pick <= b.menu then
      queue(b, r, "answer", r.detail[r.request.lines - b.menu + pick])
      return
    end
  end
  local decision = r.request and r.status ~= "Question"
  local prompt = decision and "Type allow or deny" or action(r)
  local text = b:input({ title = prompt .. " · " .. clip(r.label, 24) })
  if not text or not text:find("%S") then
    return
  end
  if #text > 8000 then
    b.notice = "Please shorten the response."
    return
  end
  if decision and text ~= "allow" and text ~= "deny" then
    b.notice = "Nothing sent. Type allow or deny."
    return
  end
  queue(b, r, r.request and "answer" or "reply", text)
end
Board.methods.down = { title = "Down", keys = { "down", "j" }, run = down }
Board.methods.up = { title = "Up", keys = { "up", "k" }, run = up }
Board.methods.back = { title = "Back", keys = "escape", run = back }
Board.methods.terminal = { title = "Terminal", keys = "o", run = terminal }
Board.methods.enter = { title = "Enter", keys = "enter", run = enter }
Board.methods.health = {
  description = "Check the board service.",
  run = function(b)
    return { parent = b.updated and os.time() - b.updated < 6 and b.parent or "" }
  end,
}
Board.methods.workers = {
  description = "List workers and selection.",
  run = function(b)
    local result = {}
    for _, r in ipairs(b.rows or {}) do
      table.insert(
        result,
        { id = r.id, label = r.label, status = r.status, selected = r.id == b.state.id,
          possible_question = r.possibleQuestion or false,
          choices = r.request and r.request.choices or (r.suggestions and #r.suggestions) or 0 }
      )
    end
    return { workers = result }
  end,
}
Board.methods.select = {
  description = "Inspect a worker by job ID.",
  args = { id = "string" },
  run = function(b, args)
    for _, r in ipairs(b.rows or {}) do
      if r.id == args.id then
        change(b, r.id)
        b.detail = true
        return { found = true }
      end
    end
    return { found = false }
  end,
}
Board.methods.exchange = {
  description = "Sync the rex-pack worker list.",
  args = { data = "string" },
  run = function(b, args)
    local v = rex.json.decode(args.data)
    if b.parent and b.parent ~= v.parent then
      return { ok = false }
    end
    local old = selected(b)
    b.parent, b.rows, b.updated = v.parent, v.rows, os.time()
    local r = selected(b)
    if not r then
      b.detail = false
      change(b, b.rows[1] and b.rows[1].id)
    elseif
      old
      and ((old.request and old.request.seq) ~= (r.request and r.request.seq)
        or old.epoch ~= r.epoch or (old.suggestions and old.activity ~= r.activity))
    then
      b.choice, b.menu = nil, nil
      b.offset = 0
    end
    if v.notice ~= "" then
      b.notice = v.notice
      b.age = 0
    elseif b.notice then
      b.age = (b.age or 0) + 1
      if b.age > 4 then
        b.notice = nil
        b.age = 0
      end
    end
    local intent = b.pending
    b.pending = nil
    return { ok = true, intent = intent }
  end,
}
local function state(r)
  if r.request then
    return r.status == "Question" and "◆ Question" or "◆ Approval", pink
  end
  if r.possibleQuestion then
    return "? Possible", lilac
  end
  if r.attention then
    return "◆ " .. r.status, pink
  end
  if r.status == "done" then
    return "✓ Done", lilac
  end
  return "● " .. r.status:gsub("^%l", string.upper), mint
end
local function header(f, w, r, i, n, rows)
  if w >= 47 then
    f:print(4, 2, mint("▄█████▄"))
    f:print(4, 3, mint("██ ▀███"))
    f:print(4, 4, mint("██▀▀ ▀"))
  end
  local x = w >= 47 and 16 or 2
  f:print(x, 2, candy(" rex-pack "), mint("▸"), plum(r and " Worker " or " Workers "))
  local sub = r and r.label or n .. (n == 1 and " worker" or " workers")
  if not r and w >= 58 then
    local needs, done = 0, 0
    for _, row in ipairs(rows or {}) do
      if row.attention and not row.possibleQuestion then
        needs = needs + 1
      elseif row.status == "done" then
        done = done + 1
      end
    end
    f:print(
      x,
      3,
      bold(sub),
      muted("  ·  "),
      pink(needs .. " waiting"),
      muted("  ·  "),
      lilac(done .. " done")
    )
  else
    f:print(x, 3, bold(clip(sub, w - x - 1)))
  end
  if w >= 55 then
    f:print(w - 9, 2, muted(i .. " / " .. n))
  end
end
local function controls(f, w, b, r)
  local x = 3
  local function hint(k, label)
    local size = utf8.len(k) + utf8.len(label) + 3
    if x + size > w then
      return
    end
    f:print(x, 6, key(" " .. k .. " "), " " .. label)
    x = x + size + 2
  end
  if b.detail and r then
    hint("Esc", "Back")
    hint("Enter", action(r))
    if b.menu then
      hint("↑↓", "Choose")
    elseif (b.limit or 0) > 0 then
      hint("↑↓", "Scroll")
    end
  else
    hint("↑↓", "Move")
    hint("Enter", r.possibleQuestion and "Open question" or "Open")
  end
end
local function roster(b, f, w, h, index)
  local count = #b.rows
  local step = (count * 2 <= h - 8 and w >= 44) and 2 or 1
  local page = math.max(1, math.floor((h - 8) / step))
  local first = math.max(1, math.min(index - math.floor(page / 2), count - page + 1))
  local y = 8
  for i = first, math.min(count, first + page - 1) do
    local r = b.rows[i]
    local status, color = state(r)
    local age = w >= 53 and cell(r.age, 10) or ""
    local model = w >= 74 and cell(r.model, 16) or ""
    local name = cell(r.label, w - 20 - utf8.len(age) - utf8.len(model))
    local prefix = i == index and " › " or "   "
    if i == index then
      f:print(3, y, candy(prefix .. name .. model .. age .. cell(status, 13)))
    else
      f:print(3, y, bold(prefix .. name), muted(model .. age), color(clip(status, 13)))
    end
    if step == 2 then
      local activity = r.request and r.status == "Question" and r.detail[2] or r.activity
      if r.possibleQuestion then
        activity = "Possible question · " .. activity
      end
      f:print(6, y + 1, muted(clip(activity or r.activity, w - 9)))
    end
    y = y + step
  end
  if b.notice then
    f:print(3, y + 1, pink(clip(b.notice, w - 5)))
  end
end
local function inspector(b, f, w, h, r)
  local status, color = state(r)
  f:print(3, 8, color(clip(status, 14)), muted(clip("  ·  " .. r.model .. "  ·  " .. r.age, w - 19)))
  local lines = {}
  local function add(text, style)
    repeat
      local pos = utf8.offset(text, w - 6) or (#text + 1)
      table.insert(lines, { text:sub(1, pos - 1), style })
      text = text:sub(pos)
    until text == ""
  end
  local function history()
    local start = false
    for _, s in ipairs(r.detail) do
      if start and s ~= "" then
        add(s)
      end
      if s == "Recent activity · newest first" then
        start = true
      end
    end
  end
  local page = math.max(1, h - 11)
  b.menu = nil
  local function picker(options, start, n)
    local count = #lines
    for i = 1, n + 1 do
      local label = i > n and "Write a reply…" or options[start + i]
      local active = i == (b.choice or 1)
      add((active and " › " or "   ") .. label, active and candy or nil)
    end
    if #lines <= page and #lines == count + n + 1 then
      b.menu = n
    else
      lines = {}
    end
  end
  if r.request then
    local n = r.request.choices
    if n and not needsTerminal(r) then
      local start = r.request.lines - n
      -- Only use a picker if the full question and every option fit together.
      for i = 1, start do
        add(r.detail[i], i == 1 and bold or nil)
      end
      picker(r.detail, start, n)
    end
    for i = 1, b.menu and 0 or r.request.lines do
      add(r.detail[i] or "", i == 1 and bold or nil)
    end
    if needsTerminal(r) then
      add("This request needs its original terminal.", pink)
    end
  elseif r.status == "done" then
    for _, s in ipairs(r.detail) do
      if s == r.id then
        break
      end
      if s ~= "" and not s:match("^Report · turn") and s ~= "# " .. r.label then
        add(s)
      end
    end
    if #lines == 0 then
      add(r.activity)
    end
  else
    local function summary()
      if r.possibleQuestion then
        add("Possible question · " .. r.status, lilac)
      end
      add(r.activity, bold)
    end
    summary()
    if r.suggestions and not needsTerminal(r) then
      picker(r.suggestions, 0, #r.suggestions)
      if not b.menu then
        summary()
      end
    end
    if not b.menu then
      add("Recent activity", lilac)
      history()
    end
  end
  b.limit = math.max(0, #lines - page)
  b.reviewUntil = r.request and b.limit or 0
  b.offset = math.min(b.offset or 0, b.limit)
  local y = 9
  for i = b.offset + 1, math.min(#lines, b.offset + page) do
    local text, style = lines[i][1], lines[i][2]
    if style then
      f:print(3, y, style(text))
    elseif text:match("^%d%d:%d%d:%d%d") then
      f:print(3, y, muted(text:sub(1, 8)), text:sub(9))
    else
      f:print(3, y, text)
    end
    y = y + 1
  end
  if b.notice then
    f:print(3, y + 1, pink(clip(b.notice, w - 5)))
  end
end
function Board:draw(f)
  local w, h = math.min(f.width, 84), f.height
  if w < 32 or h < 11 then
    f:print(1, 1, "Expand the worker pane")
    return
  end
  local r, i = selected(self)
  header(f, w, self.detail and r or nil, i, #(self.rows or {}), self.rows)
  if not r then
    f:print(3, 8, muted("Waiting for workers…"))
    return
  end
  if self.detail then
    inspector(self, f, w, h, r)
  else
    roster(self, f, w, h, i)
  end
  controls(f, w, self, r)
end
