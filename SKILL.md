---
name: dayu-login
description: 登录大禹智投后台 https://mpvideo.dayu.qq.com/，自动填写账号密码，在 headed 浏览器中由用户完成滑动验证后导出 token 为单行文本（token=xxx）。Use when the user mentions 大禹、dayu、mpvideo.dayu.qq.com、大禹后台登录或 token 会话。
---

# 大禹后台登录与 token 导出

## 前提

- 目标站点：[大禹智投](https://mpvideo.dayu.qq.com/)
- 账号密码通过环境变量提供，**不要**写进仓库或聊天记录。
- **滑动验证码**：采用半自动，用户在窗口内完成滑块；终端确认后脚本导出 `token` Cookie。

## 一键流程

1. 复制 `.env.example` 为 `.env`，填入 `DAYU_USERNAME`、`DAYU_PASSWORD`。
2. 项目根目录：`npm install`（首次）、`npx playwright install chromium`，然后 `npm run dayu:login`。
3. 浏览器中完成验证并登录成功。
4. 终端按 Enter，默认写入 **`dayu-token.txt`**，格式一行：`token=xxx`。

完整说明见 [README.md](README.md)。

## Agent 执行约定

- 优先执行 `npm run dayu:login`，并提醒准备 `.env`。
- 选择器失效时改 `scripts/login.mjs` 中 `SELECTORS`，或 `npx playwright codegen`。
- 含 token 的文件勿提交；已列入 `.gitignore`。

## 环境变量（摘要）

| 变量 | 说明 |
|------|------|
| `DAYU_USERNAME` / `DAYU_PASSWORD` | 必填 |
| `DAYU_LOGIN_URL` | 可选，默认大禹首页 |
| `DAYU_COOKIE_OUT` | 输出路径，默认 `./dayu-token.txt` |
| `DAYU_TOKEN_COOKIE_NAME` | 要导出的 Cookie 名，默认 `token` |
| `DAYU_BROWSER_MODE` | `cdp`（默认）或 `launch` |
| `DAYU_DETACH_AFTER_FILL` | CDP 下填表后是否断开调试（减轻验证码卡顿） |

## 故障排查

- 找不到登录控件：更新 `SELECTORS`。
- 导出时无 `token`：确认已登录成功后再按 Enter。
