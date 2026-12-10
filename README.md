# kiwi mod（工作面板）

在 Claude Code 旁顯示奇異鳥寵物、工作進度與 Token 用量。

<img src="docs/kiwi-panel.png" alt="kiwi mod 面板截圖：上方是奇異鳥寵物，下方是工作進度與用量" width="360">

- **奇異鳥**：心情跟著 Claude 的狀態變（思考、寫入、等你回覆、閒置太久就睡著），可以點牠互動。
- **工作**：當前任務與完成度進度條。
- **用量**：localhost:4301 伺服器狀態、今日與本週 Token 用量。

## 使用

- `/work-panel`：開啟內嵌面板（全螢幕版面且終端機 110 欄以上時停靠右側）。
- `/work-panel split`：在 Windows Terminal 右側分割一格顯示（需要 Node）。按 `1`／`2`／`3` 切換分頁，`q` 離開。

## 說明

- Token 用量讀取 `~/.claude/projects` 的對話紀錄，含快取讀取，每週從週一起算，僅供參考。
- 任務進度寫在 `~/.claude/work-panel/tasks.json`，供分割視窗讀取。
