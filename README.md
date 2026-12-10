# 工作面板（work-panel）

在 Claude Code 旁顯示三個區塊：當前任務、工作進度（進行中／已完成／待辦分頁，進行中附整體完成度進度條）、狀態（localhost:4301 伺服器、今日與本週 Token 用量）。

## 使用

- `/work-panel`：開啟內嵌面板（全螢幕版面且終端機 110 欄以上時停靠右側）。
- `/work-panel split`：在 Windows Terminal 右側分割一格顯示（需要 Node）。按 `1`／`2`／`3` 切換分頁，`q` 離開。

## 說明

- Token 用量讀取 `~/.claude/projects` 的對話紀錄，含快取讀取，每週從週一起算，僅供參考。
- 任務進度寫在 `~/.claude/work-panel/tasks.json`，供分割視窗讀取。
