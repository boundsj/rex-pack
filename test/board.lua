-- From the checkout root, run lua test/board.lua [plugin] (Lua 5.3+).
-- Exercise the actual plugin callbacks without connecting to Rex.
local plugin = arg[1] or "extensions/pack/init.lua"
local board = { keys = {}, methods = {} }
local function identity(value)
  return value
end
rex = {
  block_type = function() return board end,
  tui = { style = function() return identity end },
  json = { decode = identity },
}
dofile(plugin)

local b = { state = {}, input = function() return "Mint" end }
local frame = { width = 72, height = 24 }
function frame:print(_, y, ...)
  self[y] = table.concat({ ... })
end
local row = {
  epoch = 1, id = "job", label = "Pick a color", model = "Codex", status = "Question",
  request = { inline = true, choices = 3, lines = 5, seq = 12 },
  detail = { "Title", "Which color?", "Teal", "Orange", "Violet" },
  age = "3m", placement = "detached", activity = "Title", attention = true,
}
local function sync()
  local data = { rows = { row }, notice = "", parent = "parent" }
  return board.methods.exchange.run(b, { data = data }).intent
end
local function draw()
  board.draw(b, frame)
end
local function hasKey(keys, name)
  if type(keys) == "string" then
    return keys == name
  end
  if type(keys) == "table" then
    for _, keyName in ipairs(keys) do
      if keyName == name then
        return true
      end
    end
  end
  return false
end
local function handler(name)
  for _, method in pairs(board.methods) do
    if method.run and hasKey(method.keys, name) then
      return method.run
    end
  end
  return board.keys[name]
end
local function key(name)
  local fn = assert(handler(name), "missing key handler: " .. name)
  fn(b)
  draw()
end
if plugin == "extensions/pack/init.lua" then
  assert(next(board.keys) == nil, "method-key plugin must not populate Board.keys")
end

sync()
draw()
key("enter")
assert(b.menu == 3 and frame[11]:find("› Teal"))
key("j")
sync()
draw()
assert(frame[12]:find("› Orange"))
key("k")
assert(frame[11]:find("› Teal"))
key("down")
sync()
draw()
assert(frame[12]:find("› Orange"))
key("enter")
local answer = sync()
assert(answer.text == "Orange" and answer.action == "answer" and answer.seq == 12)
key("o")
assert(sync().action == "show")
key("down")
key("down")
key("enter")
assert(sync().text == "Mint")
key("escape")
key("enter")
assert(frame[11]:find("› Teal"))

-- Never send a default selection while part of the question is hidden.
frame.height = 13
draw()
assert(not b.menu)
key("enter")
assert(not sync())

-- A conversational question can only send a message.
frame.height = 24
row.request, row.status, row.attention = nil, "running", false
row.possibleQuestion, row.activity = true, "Which color?"
row.suggestions = { "Teal", "Orange", "Violet" }
sync()
draw()
assert(frame[9]:find("Possible question"))
key("enter")
local reply = sync()
assert(reply.action == "reply" and reply.text == "Teal" and not reply.seq)
key("escape")
assert(frame[3]:find("0 waiting") and frame[9]:find("Possible question"))
