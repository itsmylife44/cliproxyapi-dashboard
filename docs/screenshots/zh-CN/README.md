# Simplified Chinese UI screenshots

The four images follow the English README screenshots from Dashboard v0.1.94 (commit `58c329fb5198e99415d4db6b25223230badf7c1d`). They were captured in Chromium with the application's `zh-CN` locale, using a 1280 × 900 CSS-pixel viewport and a 1706-pixel output width. The quota and settings pages use their natural full-page heights.

| Image | Theme | Capture state |
| --- | --- | --- |
| setup-wizard.png | Dark | Setup at 0/3 with the first step expanded |
| providers-light.png | Light | OAuth tab with three active team accounts, two Codex and one Claude |
| quota.png | Dark | Three accounts, first Codex account expanded, auto-prime and auto-reset enabled, rule editor open, 24-hour history and Telegram alerts visible |
| settings.png | Dark | Admin General tab with config sync, system information, updates, deployment and plugins |

The local preview used synthetic account, quota and alert data. The quota screenshot includes the accompanying Simplified Chinese reset-status translation. The settings route was rendered normally with local example API responses for version and deployment status. Chart ticks, provider labels and time units follow the application's own formatting.
