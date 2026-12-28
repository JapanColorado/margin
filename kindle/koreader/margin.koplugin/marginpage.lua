--[[--
The page Margin draws on. The program (kindle/app/embed.go says what goes over the pipes) runs beside KOReader and
puts each page in a file both have in memory; this widget shows it, and sends the finger's touches back.
--]]

local Blitbuffer = require("ffi/blitbuffer")
local DataStorage = require("datastorage")
local Device = require("device")
local Font = require("ui/font")
local Geom = require("ui/geometry")
local InfoMessage = require("ui/widget/infomessage")
local InputContainer = require("ui/widget/container/inputcontainer")
local TextWidget = require("ui/widget/textwidget")
local UIManager = require("ui/uimanager")
local ffi = require("ffi")
local ffiutil = require("ffi/util")
local lfs = require("libs/libkoreader-lfs")
local logger = require("logger")
local time = require("ui/time")
local _ = require("gettext")
local C = ffi.C
require("ffi/posix_h")

local Screen = Device.screen

-- How often to look for something from Margin, in seconds: often after a touch, seldom while a page is read.
local SOON, IDLE = 0.02, 0.2
local SOON_FOR = time.s(4)

local MarginPage = InputContainer:extend{
    name = "margin_page",
    covers_fullscreen = true,
}

-- The one page open, if any.
local current

local function program()
    local bin = os.getenv("MARGIN_BIN") or "/mnt/us/margin/margin"
    return lfs.attributes(bin, "mode") == "file" and bin or nil
end

local function pageFile()
    for __, dir in ipairs({ "/dev/shm", "/tmp", "/var/tmp" }) do
        if lfs.attributes(dir, "mode") == "directory" and C.access(dir, C.W_OK) == 0 then
            return ("%s/margin-page-%d-%d"):format(dir, C.getpid(), math.floor(time.to_ms(time.now())))
        end
    end
end

local function logFile()
    local dir = "/mnt/us/margin"
    if lfs.attributes(dir, "mode") ~= "directory" then dir = DataStorage:getDataDir() end
    return dir .. "/margin.log"
end

function MarginPage.open()
    if current then return end
    local bin = program()
    if not bin then
        UIManager:show(InfoMessage:new{ text = _("Margin is not installed on this device.") })
        return
    end
    if Device:isKindle() then
        os.execute("kill $(pidof margin) 2>/dev/null") -- one Margin at a time: the one in a window of its own
    end
    local page = MarginPage:new{ bin = bin }
    if page:start() then
        current = page
        UIManager:show(page, "full")
    end
end

function MarginPage:init()
    self.width, self.height = Screen:getWidth(), Screen:getHeight()
    self.dimen = Geom:new{ x = 0, y = 0, w = self.width, h = self.height }
    if Device:hasKeys() then
        self.key_events.Leave = { { Device.input.group.Back } }
    end
    self.poll = function() self:listen() end
end

function MarginPage:start()
    self.file = pageFile()
    if not self.file then return false end
    os.remove(self.file)
    local args = { self.bin, "-embed", ("%dx%d"):format(self.width, self.height), "-page", self.file }
    for word in (os.getenv("MARGIN_ARGS") or ""):gmatch("%S+") do table.insert(args, word) end
    -- All made before the fork: the child only calls C.
    local argv = ffi.new("const char *[?]", #args + 1)
    for i, a in ipairs(args) do argv[i - 1] = a end
    local log = logFile()
    local pid, read_fd, write_fd = ffiutil.runInSubProcess(function(_pid, out, inp)
        -- A page is waited for: not the low priority KOReader gives its background jobs.
        C.sched_setscheduler(0, 0, ffi.new("struct sched_param"))
        C.setpriority(C.PRIO_PROCESS, 0, 0)
        local err = C.open(log, bit.bor(C.O_WRONLY, C.O_CREAT, C.O_APPEND), ffi.cast("int", 420)) -- 0644
        -- Clear of 0 to 2 first, so that none of them is written over before it is copied.
        out, inp = C.fcntl(out, 0, ffi.cast("int", 10)), C.fcntl(inp, 0, ffi.cast("int", 10)) -- 0: F_DUPFD
        if err >= 0 then C.dup2(err, 2) end
        C.dup2(inp, 0)
        C.dup2(out, 1)
        for fd = 3, 255 do C.close(fd) end -- KOReader's screen, touch panel and books are not the program's
        C.execvp(args[1], ffi.cast("char *const *", argv))
    end, "bidi")
    if not pid then
        logger.warn("Margin: could not start:", read_fd)
        return false
    end
    self.pid, self.read_fd, self.write_fd = pid, read_fd, write_fd
    self.pfd, self.buf, self.said = ffi.new("struct pollfd[1]"), ffi.new("char[4096]"), ""
    self:soon()
    self:listen()
    return true
end

function MarginPage:soon() self.soon_until = time.now() + SOON_FOR end

function MarginPage:ready(fd, events)
    self.pfd[0].fd, self.pfd[0].events, self.pfd[0].revents = fd, events, 0
    return C.poll(self.pfd, 1, 0) > 0 and self.pfd[0].revents or 0
end

local POLLIN, POLLOUT, POLLERR = 1, 4, 8

--- Tell Margin something. Never waits, and never writes to a program that is gone.
function MarginPage:tell(line)
    if not self.write_fd then return end
    local r = self:ready(self.write_fd, POLLOUT)
    if bit.band(r, POLLOUT) == 0 or bit.band(r, POLLERR) ~= 0 then return end
    line = line .. "\n"
    C.write(self.write_fd, line, #line)
end

--- Take in whatever Margin has said, and look again in a while.
function MarginPage:listen()
    local ended = false
    while self:ready(self.read_fd, POLLIN) ~= 0 do
        local n = tonumber(C.read(self.read_fd, self.buf, 4096))
        if n <= 0 then
            ended = true
            break
        end
        self.said = self.said .. ffi.string(self.buf, n)
    end
    while true do
        local line, rest = self.said:match("^([^\n]*)\n(.*)$")
        if not line then break end
        self.said = rest
        self:heard(line)
    end
    if ended then
        self.gone = true
        UIManager:close(self)
        return
    end
    UIManager:scheduleIn(time.now() < self.soon_until and SOON or IDLE, self.poll)
end

function MarginPage:heard(line)
    if line == "ready" then
        self:map()
    elseif line == "clear" then
        self.drawn = true
        UIManager:setDirty(self, "full", self.dimen)
    elseif line == "bye" then
        self.left = true
    else
        local x, y, w, h = line:match("^show (%d+) (%d+) (%d+) (%d+)$")
        if not x then return end
        self.drawn = true
        UIManager:setDirty(self, "ui", Geom:new{ x = tonumber(x), y = tonumber(y), w = tonumber(w), h = tonumber(h) })
    end
end

function MarginPage:map()
    local size = self.width * self.height
    local fd = C.open(self.file, C.O_RDONLY)
    if fd >= 0 then
        local ptr = C.mmap(nil, size, C.PROT_READ, C.MAP_SHARED, fd, 0)
        C.close(fd)
        if ptr ~= ffi.cast("void *", -1) then
            self.ptr, self.size = ptr, size
            self.page = Blitbuffer.new(self.width, self.height, Blitbuffer.TYPE_BB8, ffi.cast("uint8_t *", ptr), self.width)
        end
    end
    os.remove(self.file) -- both have it in memory; nothing of the page stays behind
    if not self.page then
        logger.warn("Margin: could not read its page")
        self:tell("close")
    end
end

function MarginPage:paintTo(bb, x, y)
    if self.page and self.drawn then
        bb:blitFrom(self.page, x, y, 0, 0, self.width, self.height)
        return
    end
    bb:paintRect(x, y, self.width, self.height, Blitbuffer.COLOR_WHITE)
    local text = TextWidget:new{ text = _("Opening Margin…"), face = Font:getFace("cfont", 22) }
    text:paintTo(bb, x + math.floor((self.width - text:getWidth()) / 2), y + math.floor(self.height / 2))
    text:free()
end

-- ---- the finger

local MOVES = { pan = true, hold_pan = true }
local ENDS = { tap = true, hold_release = true, pan_release = true, hold_pan_release = true, swipe = true, multiswipe = true }

--- Every touch is Margin's: it tells taps, holds and swipes apart by itself.
function MarginPage:onGesture(ev)
    local at = ev.end_pos or ev.pos
    self:soon()
    -- The next look may be a while off: have it now.
    UIManager:unschedule(self.poll)
    UIManager:scheduleIn(SOON, self.poll)
    if ev.ges == "touch" then
        self.down = true
        self:tell(("press %d %d"):format(at.x, at.y))
    elseif MOVES[ev.ges] then
        if self.down then self:tell(("move %d %d"):format(at.x, at.y)) end
    elseif ENDS[ev.ges] then
        if self.down then self:tell(("release %d %d"):format(at.x, at.y)) end
        self.down = false
    elseif ev.ges ~= "hold" and self.down then -- two fingers
        self:tell("cancel")
        self.down = false
    end
    return true
end

-- The page is laid out for the screen as it was when Margin opened.
function MarginPage:onSetRotationMode() return true end

function MarginPage:onLeave()
    self:tell("close")
    self:soon()
    return true
end

--- KOReader itself is closing.
function MarginPage:onClose()
    UIManager:close(self)
end

function MarginPage:onCloseWidget()
    if not self.pid then return end
    current = nil
    UIManager:unschedule(self.poll)
    -- The end of its input tells Margin to stop.
    C.close(self.write_fd)
    C.close(self.read_fd)
    if self.ptr then
        self.page = nil
        C.munmap(self.ptr, self.size)
        self.ptr = nil
    end
    os.remove(self.file)
    local pid, tries = self.pid, 0
    self.pid, self.write_fd, self.read_fd = nil, nil, nil
    local function collect()
        if ffiutil.isSubProcessDone(pid) then return end
        tries = tries + 1
        if tries == 10 then ffiutil.terminateSubProcess(pid) end
        if tries < 30 then UIManager:scheduleIn(0.3, collect) end
    end
    collect()
    UIManager:setDirty(nil, "full")
    if self.gone and not self.left then
        UIManager:nextTick(function()
            UIManager:show(InfoMessage:new{ text = _("Margin stopped unexpectedly.") })
        end)
    end
end

return MarginPage
