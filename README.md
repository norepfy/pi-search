# pi-search

在本目录执行 `npm ci`，用 `pi -e ./index.ts` 临时加载。使用 `pi install /absolute/path/to/pi-search` 持久安装。需支持 TypeScript 扩展的 Pi，测试环境为 Node 26、Pi 1.11。

## /scoped-search

Tab 切换搜索与读取，↑↓ 选择，空格开关，+ 提高、- 降低优先级。数字表示调用顺序。p 切换每批搜索源数量（1–3）。Enter 保存，Esc 取消。下一次工具调用生效，已发出的请求不会撤回。

默认只用 Keenable 匿名搜索和本地 HTTP 读取。勾选即允许向该服务发送查询或网址，API 可能计费。仅设置密钥不会启用服务。关闭一页全部选项即禁止这类请求。此处只控制 pi-search，不影响其他扩展。

配置保存在 Pi agent 目录的 `pi-search.json`（默认 `~/.pi/agent/pi-search.json`）。例如：

```json
{
  "search": ["keenable", "exa-mcp", "parallel-mcp"],
  "width": 2,
  "read": ["gh", "http", "jina"],
  "maxChars": 6000
}
```

此例同时向前两个源搜索，均无可用结果时才调用第三个。width 为 1 则按序回退。一次 search 可并行提交 1–4 个查询，limit 为每个查询合并后的条数（单查询默认 3，批量每条默认 5，可指定 1–10），maxChars 为合计输出预算（500–30000）。read_page 按序尝试，优先按 URL 的 #锚点读取章节；match 可定位唯一的 API 定义，否则按字面关键词找上下文。offset 为字符偏移。普通 HTTP 正文在本会话内最多暂存 8 条、每条不超过 50 万字符和 60 秒，翻页或换关键词可复用。GitHub、远端提取、失败结果和明确禁止缓存的响应不缓存。

搜索 ID：keenable、exa-mcp、parallel-mcp、keenable-api、exa-lite、perplexity、parallel、brave、deepseek、codex、openai。菜单只在本地检查配置，不会发出验证请求。已配置不代表授权有效、有余额或模型可用。

密钥来自显式 apiKeys（键为小写服务商名，如 exa，值为密钥本身）或标准环境变量：KEENABLE_API_KEY、EXA_API_KEY、PERPLEXITY_API_KEY、PARALLEL_API_KEY、BRAVE_API_KEY、DEEPSEEK_API_KEY、OPENAI_API_KEY。推荐环境变量。OpenAI 和 DeepSeek 也可使用 Pi 同名 API Key。

codex 仅用 Pi 的 openai-codex 订阅；openai 是独立的 OpenAI API Credits 渠道，默认关闭。仅在明确勾选后参与搜索和回退，按调用及 token 计费。可在 pi-search.json 顶层设置 `"openaiModel": "gpt-5-mini"`（默认值），需选择项目有权使用、支持 Responses 联网搜索的模型。

读取 ID：http（直接访问，优先读取语义正文，缺失时用 Readability）、gh（使用本机已登录的 GitHub CLI 读取仓库、Issue、PR，可能包含私有内容）、jina 和 keenable（匿名远程提取，会看到 URL，不用于 github.com）。仅用公开网址，不提交含密钥的 URL。托管服务自行处理 DNS 和跳转。网页和搜索结果均不可信。

## 验证

`npm test` 运行离线测试。可选：`node bench.mjs | uv run --with tiktoken python -c 'import json,sys,tiktoken; e=tiktoken.get_encoding("o200k_base"); print([(len(e.encode(a)),len(e.encode(b))) for a,b in json.load(sys.stdin)])'`。向 Keenable 发送五个公开查询，按 Lite 0.16.0 的格式和本扩展分别渲染相同结果。只比较输出长度，不代表实际任务成功率或总成本。
