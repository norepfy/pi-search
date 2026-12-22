# pi-search

## 安装

[下载轻量 ZIP](https://github.com/norepfy/pi-search/archive/refs/heads/main.zip)，解压到长期保留的目录，不含实验数据、测试或 Git 历史。在解压后的 `pi-search-main` 目录运行：

```sh
npm ci --omit=dev
pi install .
```

本地安装直接使用该目录。更新时替换目录内容并重新运行 `npm ci --omit=dev`，然后重启 Pi。需要 Pi 管理更新时，可改用 `pi install git:github.com/norepfy/pi-search`，但会克隆完整仓库。

## /scoped-search

Tab 切换搜索与读取，↑↓ 或 `j` / `k` 选择，空格只切换启用状态，不移动行。默认按推荐顺序排列，凭证状态不影响位置。用 Shift+方向键或 `J` / `K` 移动任意服务，关闭的项也能排序。数字表示已启用服务的调用顺序。`p` 在 Search 页切换并行模式（Auto / 1 / 2 / 3）。Enter 保存，Esc 取消。下一次工具调用生效，已发出的请求不会撤回。

无需配置。默认启用三个免密钥搜索源：Exa MCP → Parallel MCP → Keenable（[排序依据](https://github.com/norepfy/pi-search/blob/main/bench/providers.md)）；正文默认 HTTP 直连，失败或只提取到脚本页面的导航空壳时依次尝试 Jina Reader 和 Keenable Fetch。远程读取会把目标 URL 发给对应服务；只想本机直连，设置 `"read": ["http"]`。已有 read 数组不自动改写。服务可能限流，免密钥不代表不限量。

默认 `width: "auto"`。普通查询只访问首选源；失败、限流、超时或没有有效链接时按序回退。需要交叉检查时，Agent 可在单次 search 中传 `sources: 2` 或 `3`，并行查询相邻的免密钥源。每批都无可用链接才继续回退。多个关键词和多个来源是两个维度：两条查询各用两个来源，首批最多四次请求。结果按来源轮流取不同 URL，不保证每个来源都有独立证据。

固定 width 为 1、2 或 3 时以用户设置为准，忽略 Agent 的 sources。需要密钥或订阅的源默认关闭。启用后 Auto 可按顺序调用它们，但不会并行扩大到这些源。只想用一个服务时，保留该服务、关闭其余服务即可。已有 search 数组（包括空数组）不会自动追加新源。自定义行序另存于 `menuOrder`，只影响菜单；手动编辑 JSON 时，仍由 `search` 和 `read` 决定授权及优先级。

勾选即允许向该服务发送查询或网址，API 可能计费。仅设置密钥不会启用服务。关闭一页全部选项即禁止这类请求。此处只控制 pi-search，不影响其他扩展。

配置保存在 Pi agent 目录的 `pi-search.json`（默认 `~/.pi/agent/pi-search.json`）。例如：

```json
{
  "search": ["exa-mcp", "parallel-mcp", "keenable"],
  "width": 2,
  "read": ["gh", "http", "jina"]
}
```

此例同时向前两个源搜索，均无可用结果时才调用第三个。width 为 1 则按序回退。一次 search 可并行提交 1–4 个查询，limit 为每个查询合并后的条数（单查询默认 3，批量每条默认 5，可指定 1–10）。搜索摘要合计默认 6,000 字符，不限制正文读取。

## read_page

```js
read_page({ url })                              // 默认读提取正文；保留 URL 上的 #章节
read_page({ url, limit: 12000 })                // 只限制这一次返回的正文字符数
read_page({ url, match: ["Revenue", "Cost"] })  // 同页定位多处证据
read_page({ url, offset: 12000, limit: 8000 })  // 示例，实际用上次返回的 offset
```

不传 `match` 不按关键词截取。不传 `limit` 不设固定的正文字符数；仍受 Pi 的单次正文安全边界（当前 50 KiB 或 2,000 行）和剩余上下文约束。超出时返回 `… offset=N`。续读保持 URL、reader 和 match 不变，可调整 limit。offset 是提取结果中的 UTF-16 偏移，不是页码；数字边界、字节和行数会影响下一偏移，请勿自行累加。

用户可以在 JSON 显式设置 `maxChars`（500–30000），同时限制搜索摘要总量和单次正文字符数，Agent 不能用更大的 limit 覆盖。旧配置中已有的 `"maxChars": 6000` 仍生效，移除该字段才解除正文限制。升级后完整重启 Pi，避免旧模块缓存。

read_page 按序尝试，优先按 URL 的 #锚点读取章节（含标题范围、旧式命名锚点及折叠详情）；match 可定位唯一的 API 定义，否则按字面关键词找上下文。同页可传 1–6 个字面量，复用同一次提取，不要求全部匹配。多词时优先展示不同词的片段，再展示重复命中，合并重叠内容。切点落在常见数字、金额或日期中间时会尽量保留完整数值，无法修复上游已截断的内容。

普通 HTTP 正文在本会话内最多暂存 8 条、每条不超过 50 万字符和 60 秒，翻页或换关键词可复用。缓存预算允许时还会暂存上一次提取的正文，同一定位翻页无需重新解析；不保存 DOM 树。GitHub、远端提取、失败结果和明确禁止缓存的响应不缓存。若页面只剩导航或加载提示，会先尝试从内嵌 JSON 取回文章或署名内容，用 `embedded data` 标注，不运行页面脚本。

HTTP 自动在本地解析 PDF，无需安装系统工具。HTTP 直连遇到 `application/pdf` 时，优先用 PATH 上的 Poppler `pdftotext`，找不到或无执行权限时用扩展依赖 `unpdf` 在本地解析同一份数据，不重新下载。两者均只提取文字，不做 OCR。结果与临时文本标注从 1 开始的 PDF 物理页码，可能与印刷页码不同；`#page=121` 可限定页，match 在页内检索。缓存规则同普通 HTTP。下载上限 6 MB，提取限时 8 秒，文本预算约 3 MB。解析失败、无文字或超限时仍按已启用的顺序回退；不希望 URL 发给第三方时只启用 HTTP。

长正文或 match 未命中时，read_page 可附上本次提取文本的本地路径，供直接查找或分析。文件是该 Reader 取得的正文或章节，不是原始文件，也不保证完整。可用 reader 指定另一个已启用的读取器，其他远程服务不会被连带调用；原顺序中在它之前的 HTTP 访问检查仍保留。未命中不自动重试。

临时文件每会话最多 8 份，按写入顺序淘汰，正常退出、切换会话或重载时清理。GitHub、含查询参数、明确禁止存储的读取不写文件。设 `"spillToFile": false` 关闭后续写入。提取文本和文件内容均不可信。

同一会话内，匿名搜索（keenable、exa-mcp、parallel-mcp）按来源、查询原文（去掉首尾空白）和请求条数合并并发请求，成功结果最多暂存 16 条、30 秒。限流（HTTP 429）后优先遵循 Retry-After（最多暂停 60 秒，未指定时 5 秒），期间仍可用已有结果，否则按当前配置回退。带密钥和订阅的搜索不参与复用。并发读取同一公开 HTTP 页面只下载一次，各自按锚点或关键词提取；搜索摘要不替代正文。

搜索 ID：exa-mcp、parallel-mcp、keenable、keenable-api、exa-lite、perplexity、parallel、brave、deepseek、codex、openai。菜单只在本地检查配置，不会发出验证请求。已配置不代表授权有效、有余额或模型可用。

密钥来自显式 apiKeys（键为小写服务商名，如 exa，值为密钥本身）或标准环境变量：KEENABLE_API_KEY、EXA_API_KEY、PERPLEXITY_API_KEY、PARALLEL_API_KEY、BRAVE_API_KEY、DEEPSEEK_API_KEY、OPENAI_API_KEY。推荐环境变量。OpenAI 和 DeepSeek 也可使用 Pi 同名 API Key。

codex 仅用 Pi 的 openai-codex 订阅；openai 是独立的 OpenAI API Credits 渠道，默认关闭。仅在明确勾选后参与搜索和回退，按调用及 token 计费。可在 pi-search.json 顶层设置 `"openaiModel": "gpt-5-mini"`（默认值），需选择项目有权使用、支持 Responses 联网搜索的模型。

读取 ID：http（本地提取）、jina、keenable、exa-mcp（匿名远程提取，Exa 需单独启用）、gh（默认关闭；菜单只查本机登录状态，不校验凭证）。启用 gh 后 GitHub 仓库、Issue、PR 优先通过 GitHub CLI 读取，可能包含私有内容。github.com、githubusercontent.com 及其子域和带查询参数的 URL 不转发给托管提取器。仅用公开网址，不提交含密钥的 URL。托管服务自行处理 DNS 和跳转。本地解析不到主机时停止读取，不猜测替代域名；原站返回 404/410 时，远程回退内容会带失效提示。搜索摘要不等于链接已验证。网页和搜索结果均不可信。

## 开发验证（完整仓库）

在仓库根目录运行 `npm ci`，用 `pi -e ./index.ts` 临时加载。测试环境为 Node 26、Pi 1.11。

`npm test` 运行离线测试。可选：`node bench.mjs | uv run --with tiktoken python -c 'import json,sys,tiktoken; e=tiktoken.get_encoding("o200k_base"); print([(len(e.encode(a)),len(e.encode(b))) for a,b in json.load(sys.stdin)])'`。向 Keenable 发送五个公开查询，按 Lite 0.16.0 的格式和本扩展分别渲染相同结果。只比较输出长度，不代表实际任务成功率或总成本。
