<p align="center">
  <a href="https://github.com/norepfy/pi-buff"><img src="assets/pi-search.svg" width="96" height="96" alt="pi-search"></a>
</p>

<h1 align="center">pi-search</h1>

<p align="center">
  <a href="README.md">English</a> · <a href="https://github.com/norepfy/pi-buff">pi-buff</a>
</p>

为 [Pi](https://pi.dev/) 提供免密钥搜索、按锚点提取正文和本地 PDF 解析——有序回退，开箱即用。

默认搜索链：**Exa MCP → Parallel MCP → Keenable**（[排序依据](https://github.com/norepfy/pi-buff/blob/main/tests/packages/pi-search/bench/providers.md)）。正文默认 HTTP 直连，失败或提取内容为空时依次尝试 Jina Reader 和 Keenable Fetch。链接文字无论长短都可直接作为本地结果返回。

## 安装

```sh
pi install npm:pi-buff-search
```

仅选择一种来源（Git 备选，也是 `pibuff` 使用的来源：`pi install git:github.com/norepfy/pi-search`，会克隆完整仓库）。切换来源前，请先在原安装范围移除旧来源（`pi remove npm:pi-buff-search` 或 `pi remove git:github.com/norepfy/pi-search`）。

<details>
<summary>改用轻量 ZIP 安装</summary>

[下载轻量 ZIP](https://github.com/norepfy/pi-search/archive/refs/heads/main.zip)（不含实验数据、测试和 Git 历史），解压到长期保留的目录，在 `pi-search-main` 内运行：

```sh
npm ci --omit=dev
pi install .
```

本地安装更新时替换文件、重跑 `npm ci --omit=dev` 并重启 Pi。

</details>

## 示例：`read_page`

```js
read_page({ url })                              // 默认读提取正文，保留 #章节
read_page({ url, limit: 12000 })                // 仅限制这次返回的字符数
read_page({ url, match: ["Revenue", "Cost"] })  // 同页定位多处证据
read_page({ url, offset: 12000, limit: 8000 })  // 使用上次返回的 offset
read_page({ url, body: true })                  // 包含正文范围之外的页面文字
read_page({ url, links: true, match: "Guide" }) // 显示匹配链接的实际地址
read_page({ url, mobile: true, body: true })    // 请求移动端页面
read_page({ url, mobile: true, recordId: "42" }) // 按确切 ID 核对指定回复
```

**仍有事实未核实时**：`mobile`、`body`、`links` 和 `recordId` 按需使用，仅走已启用的 HTTP 直连。即使首读已找到部分事实，也可以用 `mobile: true` 查看不同版本。在移动版上改用 `body` 或 `recordId` 时，保留 `mobile: true`。`mobile` 只换用户代理，不使用登录态或 Cookie。`body` 扩大 HTML 文本范围，忽略章节锚点，不渲染 JavaScript。直连正文不含链接地址；`links` 在 `body` 范围的链接文字后附上绝对地址，含可识别凭据的链接除外。`recordId` 不能与 `body` 或 `links` 同用，它从有限的 JSON 或数据赋值中查找 ID 完全相同的记录，仅返回页面文字中也出现过、且无歧义的作者与内容组合，不执行脚本、不输出完整状态。它提供页面证据，不认证身份；未找到不代表不存在。不会自动尝试这些选项。允许缓存时，同一用户代理可复用响应切换提取方式。

HTTP 直连读取非移动版 HTML 时，若页面明确声明了带最大宽度条件的屏幕备用版本，首段结果会提示：若仍缺证据，可对原 URL 尝试 `mobile: true`。不会显示或访问页面声明的备用链接；更换用户代理后仍可能得到相同内容。

HTTP 直连会先解压 gzip 响应再提取文本，传输数据和解压后的字节均受大小限制。

默认配置下，不传 `match` 或 `limit` 时，仅受 Pi 单次输出安全上限（当前 50 KiB 或 2,000 行）和剩余上下文约束。超出时返回 `… offset=N`（UTF-16 偏移，不是页码）；续读保持网址、读取器、页面呈现、提取选项和 `match` 不变，不要手动累加偏移。升级后完整重启 Pi 以清旧模块缓存。

## `/setup-search`

> **启用服务前请注意：** 勾选即允许向该服务发送查询或网址（API 可能计费），仅配置密钥不会启用。只想本机直连请设 `"read": ["http"]`。免密钥服务仍可能限流。所有网页内容、搜索摘要、提取文本和临时文件均不可信。

- `Tab` 切换搜索 / 读取 · `↑`/`↓` 或 `j`/`k` 移动 · `Space` 切换启用（不改顺序）
- `Shift+方向键` 或 `J`/`K` 调整顺序（含关闭项） · 搜索页的 `p` 只切换并行度（`Auto` / `1` / `2` / `3`）
- 在任一页按 `c` 编辑 `maxChars`（500–30,000 字符）。一次搜索的结果总量和每次读取的正文各受此上限约束。按 `Enter` 应用编辑（留空保留现值），`Esc` 放弃编辑。
- 在菜单按 `d` 移除 `maxChars`，恢复默认：一次搜索最多 6,000 字符，正文不额外限长。显式填 `6000` 则两者都会受限。
- 在菜单按 `Enter` 保存，下次调用生效；`Esc` 放弃全部更改。两者均不影响进行中的请求。

配置保存在 Pi agent 目录的 `search/settings.json`（默认 `~/.pi/agent/search/settings.json`）：

```json
{
  "search": ["exa-mcp", "parallel-mcp", "keenable"],
  "width": 2,
  "read": ["gh", "http", "jina"]
}
```

此例并行查询前两个源，均无可用结果才调用第三个。关闭一页全部选项即禁止该类请求。设置仅作用于 `pi-search`。

<details>
<summary>服务 ID、密钥与安全规则</summary>

- **搜索 ID：** 菜单默认顺序参考 [NEEDLE](https://keenableai.github.io/needle/#top)（`2026-12-28` 静态快照，无实时榜单依赖）。NEEDLE 已核验总分顺序：`perplexity`（83%）、`keenable-api`（79%）、`exa-lite`（77%）、`brave`（76%）、`parallel`（73%）、`deepseek`（67%）。未上榜、按本地规则排序：免密钥端点 `exa-mcp`、`parallel-mcp`、`keenable`（依据本地 [providers.md](https://github.com/norepfy/pi-buff/blob/main/tests/packages/pi-search/bench/providers.md)），然后是 `codex`、`openai`。菜单只查本机配置，不发验证请求。
- **API 密钥：** 标准环境变量优先于 JSON 的 `apiKeys`（键为小写服务商名，如 `exa`）：`KEENABLE_API_KEY`、`EXA_API_KEY`、`PERPLEXITY_API_KEY`、`PARALLEL_API_KEY`、`BRAVE_API_KEY`、`DEEPSEEK_API_KEY`、`OPENAI_API_KEY`。未设置时 `openai` 和 `deepseek` 可复用 Pi 同名 API Key。
- **`codex` 与 `openai`：** `codex` 使用 Pi 的 `openai-codex` 订阅；`openai` 是独立的 OpenAI API Credits 渠道（默认关闭，`"openaiModel": "gpt-5-mini"`）。
- **读取 ID：** `http`（本地）、`jina`、`keenable`、`exa-mcp`（匿名远程，需单独启用）、`gh`（默认关闭，通过 GitHub CLI 读取仓库/Issue/PR，可能含私有内容）。
- **转发与源站规则：** `github.com`、`githubusercontent.com` 及其子域和带查询参数的网址默认只在本地读取。要让已启用的托管提取器读取某个公开链接，可在 `search/settings.json` 添加 `"publicUrls": ["https://example.org/news?page=2"]`。按完整网址匹配，包含全部查询参数，不含片段。请勿列入签名链接或密钥。查询参数或片段中的已识别凭据（如 `xsec_token`、`access_token`、`signature`、`pwd`）和 Agent Link 邀请链接不适用此例外：只允许 HTTPS 直连公网源站，不交给托管提取器或搜索，不缓存、不写临时文件，引用来源隐藏凭据。此保护不会清除 Pi 历史中的原消息或工具参数，未知凭据格式可能无法识别。此设置不会启用新服务，也不会转发本地读取的内容。托管服务自行处理 DNS 和跳转；本地 DNS 失败时停止读取，不猜测替代域名。源站返回 `404`/`410` 时远程回退内容会附失效提示。搜索摘要不代表链接有效。

</details>

<details>
<summary>并行、上限、缓存、PDF 与临时文件</summary>

- **并行与 `width`：** 默认 `width: "auto"`，先查首选源，失败/限流/超时/无有效链接时按序回退。Agent 可传 `sources: 2` 或 `3` 并行查相邻免密钥源（查询数 × 来源数相乘，2×2 最多 4 次请求）。并行时按生效顺序优先选取不同服务商的首个已启用入口（`exa-lite`/`exa-mcp`、`parallel`/`parallel-mcp`、`keenable-api`/`keenable`、`codex`/`openai` 归为同一服务商），同一服务商的其他已启用入口仅在失败或无结果时作为该槽位回退。结果按服务商槽位轮流取不同 URL。固定 `width`（`1`/`2`/`3`）覆盖 `sources`；`width: 1` 严格按生效顺序逐条尝试。带密钥/订阅源默认关闭，且 `Auto` 下不会并行扩展。已有 `search` 和 `read` 数组（含空数组）不会自动追加；`menuOrder` 只影响菜单。
- **数量上限：** 每次搜索 1–4 个查询；`limit` 为每查询合并后条数（单查默认 3，批量每条默认 5，范围 1–10）。工具的 `limit` 不能突破 `maxChars` 上限。
- **`read_page` 定位与 PDF：** 支持 `#锚点`（标题、旧式命名锚点、折叠详情）。`match` 同页可传 1–16 个字面量（复用一次提取，不要求全命中），优先展示不同词、合并重叠，并尽量在切点保留完整数字/金额/日期。HTTP 直连本地解析 `application/pdf`：优先 Poppler `pdftotext`（PATH 可执行时），否则用内置 `unpdf`；纯文字无 OCR，标注从 1 开始的 PDF 物理页码，支持 `#page=121` 限定页，上限 6 MB 下载 / 8 秒解析 / 约 3 MB 文本。失败/无文字/超限时按启用顺序回退（只启用 `http` 可保持网址本地化）。
- **缓存与临时文件：** HTTP 直连缓存最多 8 条正文（50 万字符、60 秒）及上次提取文本（不存 DOM 树）；GitHub、远端提取、失败和 `no-store` 不缓存。不会根据标题或正文的措辞自动换源或跳过缓存。带脚本但只有导航或控件的页面可提取内嵌 JSON（标注 `embedded data`，不执行脚本）。如果返回的是等待页，可以指定其他已启用的 `reader`。匿名搜索（`keenable`、`exa-mcp`、`parallel-mcp`）合并并发相同请求并缓存最多 16 条成功结果（30 秒）；HTTP 429 遵循 `Retry-After`（上限 60 秒，默认 5 秒）。带密钥/订阅搜索不复用。长正文或 `match` 未命中可能写入本地临时提取文件（每会话最多 8 份，FIFO 淘汰，退出/切换/重载时清理；`"spillToFile": false` 可关闭；GitHub、带查询参数或 `no-store` 不落盘）。可用 `reader` 指定其他已启用读取器，不连带调用无关远程服务；未命中不自动重试。

</details>
