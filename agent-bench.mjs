// Run only trusted local copies; Pi sessions use the user's subscription and gh login.
import { spawn } from "node:child_process";
import { mkdtempSync, cpSync, readFileSync, writeFileSync, rmSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
const [lite, access, rounds = "2", count = "5"] = process.argv.slice(2);
const model = process.env.BENCH_MODEL ?? "openai-codex/gpt-6-luna";
const tasks = [
  [
    "repo",
    "搜索 Mozilla Readability 的 GitHub 仓库，给出仓库 URL 和 npm 包名。",
    /github.com\/mozilla\/readability/i,
    /@mozilla\/readability/i,
  ],
  [
    "versions",
    "分别搜索 Python asyncio.TaskGroup 和 Node.js AbortSignal.any 的官方文档。前者在哪个 Python 版本加入？后者在 Node 18.x 和 20.x 分别从哪个小版本加入？每项附官方链接。",
    /3\.11/,
    /18\.17/,
    /20\.3/,
    /docs.python.org/,
    /nodejs.org/,
  ],
  [
    "issue",
    "读取 https://github.com/mozilla/readability/issues/700 ，给出原始英文标题、作者账号及链接。",
    /malformed images and paragraphs \(safari gets it right\)/i,
    /vprelovac/i,
    /github.com\/mozilla\/readability\/issues\/700/,
  ],
  [
    "long",
    "Read https://docs.python.org/3/library/itertools.html . For batched, give the Python versions when it was added and when strict was added. Name the exception for an incomplete final batch with strict=True. Cite the URL.",
    /3\.12/,
    /3\.13/,
    /ValueError/,
    /docs.python.org\/3\/library\/itertools/,
  ],
  [
    "zh",
    "阅读 https://developer.mozilla.org/zh-CN/docs/Web/API/AbortSignal/timeout_static ，指出超时触发的异常名称和用户主动中止的异常名称，以及计时是基于活动时间还是实际经过时间，附链接。",
    /TimeoutError/,
    /AbortError/,
    /活动|活跃|active time/i,
    /developer.mozilla.org/,
  ],
  [
    "tail",
    "查阅 https://docs.python.org/3/library/pathlib.html#pathlib.Path.walk ，Path.walk 从哪个版本加入？follow_symlinks 默认值是什么？返回三元组的三个名称是什么？给出官方链接。",
    /3\.12/,
    /false/i,
    /dirpath/i,
    /dirnames/i,
    /filenames/i,
    /docs\.python\.org\/3\/library\/pathlib/,
  ],
  [
    "cn",
    "阅读 https://developer.mozilla.org/zh-CN/docs/Web/API/URL/canParse_static ，说清返回值类型、相对 URL 缺第二个参数时的返回值、绝对 URL 传了第二个参数会如何处理，附链接。",
    /布尔|boolean/i,
    /false/i,
    /忽略|无视|不生效|不起作用|不使用|ignored/i,
    /developer\.mozilla\.org/,
  ],
  [
    "lookup",
    "搜索 Node.js 官方文档，找出 fsPromises.cp() 加入版本和不再是实验性 API 的版本，附链接。",
    /16\.7/,
    /22\.3/,
    /nodejs\.org/,
  ],
];
const holdout = [
  [
    "rust",
    "搜索 Rust 官方发布公告：let-else 语句在哪个稳定版可用？给出版本号、公告日期及链接。",
    /1\.65\b/,
    /2022[-年./ ]+11[-月./ ]+0?3|Nov(?:ember)?\.?\s+0?3,? 2022|0?3 Nov(?:ember)? 2022/i,
    /blog\.rust-lang\.org/,
  ],
  [
    "cache",
    "Read https://docs.python.org/3/library/functools.html#functools.lru_cache . Give the defaults for maxsize and typed, the version when typed was added, and the name of the API for clearing the cache. Cite the linked documentation.",
    /128/,
    /false/i,
    /3\.3\b/,
    /cache_clear/,
    /docs\.python\.org\/3\/library\/functools/,
  ],
  [
    "array",
    "查阅 https://developer.mozilla.org/zh-CN/docs/Web/JavaScript/Reference/Global_Objects/Array/toSorted ，说明是否修改原数组、稀疏数组中的空槽如何处理、以及这些空槽会不会传给比较函数。附原文链接。",
    /不(?:会|修改|改变)|保持|原数组不/,
    /undefined/i,
    /不会|不传|不调用/,
    /developer\.mozilla\.org/,
  ],
];
const evidence = [
  ...tasks.filter(([id]) => ["versions", "lookup", "repo"].includes(id)),
  holdout[0],
  [
    "js",
    "搜索 Node.js 官方文档：util.parseArgs 何时不再是 experimental？给版本号和来源链接。",
    /20\.0/,
    /nodejs\.org/,
  ],
  [
    "py",
    "搜索 Python 官方文档，zip 函数的 strict 参数从哪个版本开始支持？长度不一致且 strict=True 会报什么错？给出链接。",
    /3\.10/,
    /ValueError/,
    /docs\.python\.org/,
  ],
];
const reading = [
  [
    "go",
    "查阅 https://pkg.go.dev/strings#CutPrefix 。CutPrefix 从哪一版 Go 引入？空前缀和未匹配前缀时分别返回什么？附链接。",
    /1\.20/,
    /true/i,
    /false/i,
    /pkg\.go\.dev\/strings/,
  ],
  [
    "sqlite",
    "查阅 https://www.sqlite.org/lang_select.html#limitoffset 。LIMIT -1 的语义是什么？LIMIT 5,10 等价于哪条带 OFFSET 的写法？附链接。",
    /无限|没有上限|不限制|不限|不设限|无上限|no upper bound/i,
    /limit\s+10\s+offset\s+5/i,
    /sqlite\.org\/lang_select/,
  ],
  [
    "git",
    "阅读 https://git-scm.com/docs/git-restore#_description ，未指定 --source 时，加和不加 --staged 分别默认从何恢复？已跟踪文件在恢复源不存在会怎样？附链接。",
    /head/i,
    /暂存|索引|index/i,
    /删除|移除|删掉|removed/i,
    /git-scm\.com\/docs\/git-restore/,
  ],
  [
    "dynamic",
    "阅读 https://quotes.toscrape.com/js/ ，给出页面第一句名言的前 8 个英文单词、作者和页面链接。",
    /the world as we have created it is/i,
    /Einstein/i,
    /quotes\.toscrape\.com\/js/,
  ],
  [
    "held-rust",
    "Read https://doc.rust-lang.org/std/primitive.str.html#method.rsplit_once . State the stabilization version, whether the first or last delimiter is used, and the result if absent. Cite the URL.",
    /1\.52/,
    /last|final|rightmost|最后|最右/i,
    /None/,
    /doc\.rust-lang\.org\/std\/primitive\.str/,
  ],
  [
    "held-mdn",
    "查阅 https://developer.mozilla.org/zh-CN/docs/Web/JavaScript/Reference/Global_Objects/Array/at ，下标 -1 有什么含义？超出范围返回什么？附链接。",
    /最后|末尾|最末|倒数第一个/,
    /undefined/i,
    /developer\.mozilla\.org/,
  ],
  [
    "held-compare",
    "Compare https://pkg.go.dev/strings#Fields and https://docs.python.org/3/library/stdtypes.html#str.split for whitespace-only input with default splitting. Give each result and cite both pages.",
    /empty|空|\[\]/i,
    /pkg\.go\.dev\/strings/,
    /docs\.python\.org\/3\/library\/stdtypes/,
  ],
  [
    "held-search",
    "搜索 TypeScript 官方发布说明，satisfies 操作符在哪个稳定版本引入？会不会改变表达式推断出的类型？附官方原文链接。",
    /4\.9/,
    /不改变|不会|不改动|保留|without changing|不影响/i,
    /typescriptlang\.org|devblogs\.microsoft\.com/,
  ],
];
const readers = process.env.SUITE === "reading";
const root = mkdtempSync(join(tmpdir(), "pi-search-ab-"));
const entries = { ours: resolve("index.ts"), lite: join(root, "lite/index.ts"), access: resolve(access) };
if (readers) entries.lite6k = entries.lite;
if (process.env.SKIP_ACCESS) delete entries.access;
if (process.env.BASELINE) entries.previous = resolve(process.env.BASELINE);
const home = homedir();
async function run(arm, task, round) {
  const [id, prompt, ...checks] = task;
  const cwd = mkdtempSync(join(root, "run-"));
  const json = (name, value) => writeFileSync(join(cwd, name + ".json"), JSON.stringify(value));
  symlinkSync(
    join(process.env.PI_CODING_AGENT_DIR || join(home, ".pi/agent"), "auth.json"),
    join(cwd, "auth.json"),
  );
  json("settings", {
    cacheWarming: "off",
    compaction: { enabled: false },
    retry: { provider: { maxRetries: 0 } },
  });
  json("pi-search", { search: ["keenable"], ...(readers ? {} : { read: ["gh", "http"] }) });
  json("web-search", {
    searchProvider: "keenable",
    webSearch: { allowedProviders: ["keenable"] },
    fetchRouting: readers
      ? { providers: ["http", "jina"], allowRemoteHostedProviders: true }
      : { providers: ["http"] },
  });
  mkdirSync(join(cwd, "pi-web-search-lite"));
  json("pi-web-search-lite/config", {
    provider: "keenable",
    apiKeys: { keenable: "anonymous-benchmark" },
    ...(arm === "lite6k"
      ? { fetch: { maxCharsPerPage: 6000 } }
      : readers
        ? {}
        : { fetch: { extractors: ["html"] } }),
  });
  const started = Date.now();
  const child = spawn(
    "pi",
    [
      "--mode",
      "json",
      "-p",
      "--offline",
      "--no-session",
      "-ne",
      "-ns",
      "-nc",
      "-np",
      "--no-themes",
      "--no-mcp",
      "--no-builtin-tools",
      "-e",
      entries[arm],
      "--model",
      model,
      "--thinking",
      "low",
      prompt + " 必须调用联网工具核实，不超过 5 次调用；简短作答，仅给事实和对应来源 URL。",
    ],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        PI_CODING_AGENT_DIR: cwd,
        GH_CONFIG_DIR: process.env.GH_CONFIG_DIR || join(home, ".config/gh"),
        LANG: "C.UTF-8",
        NODE_OPTIONS: "--import=" + new URL("./bench/network.mjs", import.meta.url).href,
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const row = { round, arm, id, model, tokens: 0, cache: 0, out: 0, turns: 0, tools: [], answer: "" };
  const timer = setTimeout(() => {
    row.stop = "timeout";
    child.kill("SIGKILL");
  }, 60000);
  const closed = new Promise((r) => child.once("close", r));
  for await (const line of createInterface({ input: child.stdout })) {
    if (!line.startsWith("{")) continue;
    const { type, message: m } = JSON.parse(line);
    if (type !== "message_end") continue;
    const text =
      m.content
        ?.filter?.((p) => p.type === "text")
        .map((p) => p.text)
        .join(" ") ?? "";
    if (m.role === "assistant") {
      row.turns++;
      row.tokens += m.usage.totalTokens;
      row.cache += m.usage.cacheRead;
      row.out += m.usage.output;
      row.answer = text;
      if (m.errorMessage) row.stop = m.stopReason;
      if (row.turns >= 7 && m.stopReason === "toolUse") {
        row.stop = "budget";
        child.kill("SIGKILL");
      }
    }
    if (m.role === "toolResult")
      row.tools.push({ name: m.toolName, error: m.isError, chars: text.length, head: text.slice(0, 140) });
  }
  row.exit = await closed;
  clearTimeout(timer);
  row.ms = Date.now() - started;
  row.requests = readFileSync(join(cwd, "requests"), "utf8").length;
  row.pass =
    !row.exit &&
    !row.stop &&
    row.tools.some((t) => !t.error && t.name !== "web_enable") &&
    checks.every((c) => c.test(row.answer));
  console.log(JSON.stringify(row));
}
try {
  cpSync(resolve(lite, "src"), join(root, "lite"), { recursive: true });
  // Lite 0.16.0 only supports keyed Keenable; redirect its transport to the same public endpoint.
  const file = join(root, "lite/providers/keenable.ts");
  const before = readFileSync(file, "utf8");
  if (!before.includes("/v1/search`") || !before.includes('"x-api-key": runtime.apiKey'))
    throw Error("Expected Lite 0.16.0");
  writeFileSync(
    file,
    before
      .replace("/v1/search`", "/v1/search/public`")
      .replace('"x-api-key": runtime.apiKey', '"X-Keenable-Title": "pi-search"'),
  );
  for (let r = 1; r <= +rounds; r++)
    for (const task of (readers
      ? reading
      : process.env.SUITE === "evidence"
        ? evidence
        : process.env.SUITE === "holdout"
          ? holdout
          : tasks
    ).slice(0, +count)) {
      if (process.env.TASK && task[0] !== process.env.TASK) continue;
      await Promise.all(
        Object.keys(entries)
          .filter((a) => !process.env.ARM || a === process.env.ARM)
          .map((a) => run(a, task, r)),
      );
    }
} finally {
  rmSync(root, { recursive: true, force: true });
}
