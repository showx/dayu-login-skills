# dayu-login-skills

辅助登录 [大禹智投](https://mpvideo.dayu.qq.com/) 后台：自动打开浏览器、填写账号密码、勾选协议（若存在），**滑动验证码由你在浏览器里手动完成**，最后在终端确认后导出 **`token` Cookie** 为单行文本（`token=xxx`）。

## 环境要求

- Node.js 18+（内置 `fetch`）
- Windows 下推荐使用已安装的 **Microsoft Edge**（脚本默认通过 CDP 连接系统 Edge，降低被风控误判的概率）

## 安装

```bash
npm install
npx playwright install chromium
```

## 配置

复制示例环境文件并填写账号密码：

```bash
copy .env.example .env
```

编辑 `.env`，至少设置：

| 变量 | 说明 |
|------|------|
| `DAYU_USERNAME` | 登录账号（单账号模式） |
| `DAYU_PASSWORD` | 登录密码（单账号模式） |

**请勿**将 `.env` 或含 `token` 的导出文件提交到 Git 仓库。

### 多账号配置

需要同时维护多个账号的 token 时，使用 `DAYU_ACCOUNTS` 列出标签，再为每个标签提供账号密码：

```dotenv
DAYU_ACCOUNTS=main,backup

DAYU_MAIN_USERNAME=账号1
DAYU_MAIN_PASSWORD=密码1

DAYU_BACKUP_USERNAME=账号2
DAYU_BACKUP_PASSWORD=密码2
```

规则：

- 标签被规范化为「大写 + 非字母数字转下划线」后拼接到 ENV 键里。例如标签 `main-a` 对应 `DAYU_MAIN_A_USERNAME` / `DAYU_MAIN_A_PASSWORD`。
- 脚本会**依次**为每个账号：
  - 打开一个独立的 Edge 用户数据目录（默认 `.dayu-edge-profile-<label>`），互不干扰；
  - 使用不同的 CDP 端口（默认 `19333 + 账号索引`）；
  - 导出各自的 token 到 `dayu-token-<label>.txt`（可通过 `DAYU_COOKIE_OUT` 模板覆盖，支持 `{label}` 占位符）。
- 同一次运行会为每个账号都依次弹出 Edge 窗口，**需要你在各自窗口内分别完成滑动验证**，然后回终端按 Enter 导出当前账号的 token，再进入下一个账号。
- 设置了 `DAYU_ACCOUNTS` 时，旧的 `DAYU_USERNAME` / `DAYU_PASSWORD` 将被忽略。
- 多账号模式下请**勿**设置 `DAYU_CDP_URL`，否则多个账号会共用同一浏览器导致 Cookie 互相覆盖。

## 使用

在项目根目录执行：

```bash
npm run dayu:login
```

按终端提示操作：

1. 浏览器打开目标站点后，脚本会点击「登录」（或由你手动点开登录弹窗，见下方环境变量）。
2. 自动填写账号、密码，并尝试勾选用户协议复选框。
3. 在浏览器中**手动完成滑动验证码**，直至登录成功进入后台。
4. 回到终端按 **Enter**，脚本会重新连接（若已启用「填表后断开」）并写入 `token`。

## 输出文件

单账号（仅设置 `DAYU_USERNAME` / `DAYU_PASSWORD`）默认写入项目根目录 **`dayu-token.txt`**；多账号模式默认写入 **`dayu-token-<label>.txt`**。内容为**一行**：

```text
token=eyJhbGciOiJIUzI1NiIs...
```

可通过 `DAYU_COOKIE_OUT` 修改路径（多账号可用 `{label}` 占位符，如 `./out/dayu-{label}.txt`）；通过 `DAYU_TOKEN_COOKIE_NAME` 修改要导出的 Cookie 名（默认 `token`）。

## 浏览器与调试相关（可选）

| 变量 | 说明 |
|------|------|
| `DAYU_BROWSER_MODE` | `cdp`（默认，Windows）：用系统 Edge 带远程调试端口启动，Playwright 仅通过 CDP 连接；`launch`：使用 Playwright 的 `chromium.launch`（含系统 channel 或自带 Chromium）。 |
| `DAYU_CDP_URL` | 若你已手动启动带远程调试的浏览器，可填如 `http://127.0.0.1:19333`，脚本只连接、不重复启动 Edge。 |
| `DAYU_CDP_PORT` | 与脚本自启动 Edge 时的调试端口一致，默认 `19333`。 |
| `DAYU_USER_DATA_DIR` | Edge 用户数据目录，默认项目下 `.dayu-edge-profile`。 |
| `DAYU_DETACH_AFTER_FILL` | CDP 模式下默认在填表后断开调试连接，减轻验证码弹窗卡顿；设为 `0` 则全程保持连接。 |
| `DAYU_LOGIN_ENTRY_MANUAL` | 设为 `1` 时由你手动点击「登录」打开弹窗，脚本只负责填表。 |
| `DAYU_CDP_INIT_PATCH` | 设为 `1` 时在 CDP 上下文中注入 `navigator.webdriver` 相关处理；默认不注入以减轻验证码界面负担。 |
| `DAYU_HEADLESS` | `1` 为无头模式；验证码需人工操作时一般**不要**开启。 |

更多说明见 `.env.example` 内注释。

## Cursor Agent Skill

项目根目录的 [SKILL.md](SKILL.md) 供 Cursor 在相关对话中识别「大禹登录 / token / Cookie」等任务时使用。技能描述与脚本行为以本 README 与 `scripts/login.mjs` 为准。若你的 Cursor 版本仅从 `.cursor/skills/` 加载技能，可将本文件复制到 `.cursor/skills/dayu-login/SKILL.md` 或在该路径建立指向本文件的说明。

## 页面改版时

若登录按钮、输入框或协议勾选无法匹配，请编辑 `scripts/login.mjs` 顶部的 **`SELECTORS`**，或使用：

```bash
npx playwright codegen https://mpvideo.dayu.qq.com/
```

录制并更新选择器。

## 常见问题

- **提示找不到 `token` Cookie**：确认已在后台登录成功后再在终端按 Enter；必要时在浏览器开发者工具 → Application → Cookies 中核对站点域名下是否存在名为 `token` 的项。
- **验证码卡顿或提示操作频繁**：可尝试普通 Edge 手动登录对比；本项目已支持 CDP、填表后断开连接、手动点「登录」等选项，详见上文环境变量。
- **合规**：请勿将本工具用于违反平台服务条款或法律法规的用途；验证码自动化绕过需自行评估风险。

## 许可

私有项目请按需使用；未单独声明开源许可证时，默认仅作个人或团队内部工具使用。
