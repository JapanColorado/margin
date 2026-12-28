--[[--
Margin inside KOReader: a menu entry and an action ("Open Margin", for a gesture or a ZenOS button) that open the
Margin program as a full-screen page (marginpage.lua).
--]]

local Dispatcher = require("dispatcher")
local NetworkMgr = require("ui/network/manager")
local WidgetContainer = require("ui/widget/container/widgetcontainer")
local _ = require("gettext")

local Margin = WidgetContainer:extend{
    name = "margin",
    is_doc_only = false,
}

function Margin:onDispatcherRegisterActions()
    Dispatcher:registerAction("open_margin", { category = "none", event = "OpenMargin", title = _("Open Margin"), general = true })
end

function Margin:init()
    self:onDispatcherRegisterActions()
    self.ui.menu:registerToMainMenu(self)
end

function Margin:addToMainMenu(menu_items)
    menu_items.margin = {
        text = _("Margin"),
        sorting_hint = "tools",
        callback = function() self:onOpenMargin() end,
    }
end

function Margin:onOpenMargin()
    -- Turns Wi-Fi on, or asks to, as KOReader's network settings say.
    NetworkMgr:runWhenConnected(function()
        require("marginpage").open()
    end)
    return true
end

return Margin
