# 可以设置的模型

机器人有三个用途各用一个模型：

| 用途 | `.env` 变量 | 用在哪里 | 默认值 |
|---|---|---|---|
| 分析 | `ANALYSIS_MODEL` | AI 分析、回复草稿、自动驾驶的判断、对话助手 | `global.anthropic.claude-sonnet-5-5` |
| 修复 | `FIX_MODEL` | 自动修复（改代码、跑检查） | `global.anthropic.claude-opus-5-5` |
| 轻量 | `LIGHT_MODEL` | 摘要 / 归纳：devlog 草稿、部署失败解释、规则提炼 | `global.anthropic.claude-haiku-4-5-20251001-v1:0` |

运行中也可以私信切换，立即生效，存在 `data/state.json`，优先于 `.env`：

- `模型`：查看当前设置和下面这张表（每个平台有没有配好 Key）
- `模型 分析 deepseek-chat` / `模型 修复 global.anthropic.claude-opus-5-5` / `模型 轻量 global.anthropic.claude-haiku-4-5-20251001-v1:0`
- `模型 重置`：恢复 `.env` 里的默认值

## 可选值

| 模型 ID（填到 `.env` 或指令里） | 平台 | 推荐用途 | 需要的配置 | 说明 |
|---|---|---|---|---|
| `global.anthropic.claude-sonnet-5-5` | Bedrock | 分析 | `AWS_BEARER_TOKEN_BEDROCK` + `AWS_REGION` | 默认分析模型 |
| `global.anthropic.claude-opus-5-5` | Bedrock | 修复 / 分析 | 同上 | 默认修复模型，改代码最稳 |
| `global.anthropic.claude-haiku-4-5-20251001-v1:0` | Bedrock | 轻量 / 分析 | 同上 | 默认轻量模型，更便宜、更快，复杂问题可能不够。Bedrock 上 Haiku 4.5 要用带日期和 `-v1:0` 的完整 ID，短写 `global.anthropic.claude-haiku-4-5` 会报 "model identifier is invalid" |
| `deepseek-chat` | DeepSeek | 分析 / 轻量 | `DEEPSEEK_API_KEY`（可选 `DEEPSEEK_BASE_URL`，默认 `https://api.deepseek.com`） | 支持工具调用；本机现在就能用；约 128K 上下文，单轮最多 8K 输出（超过的请求机器人会自动压到 8K） |

- 表里的就是 `src/llm/models.ts` 里的 `MODELS`，改一处要同步另一处。
- 列表外的 Bedrock Claude ID（例如别的区域前缀 `us.anthropic.…`）也能填，会提示"不在推荐列表"，能不能用取决于账号开通了什么。
- Bedrock 上的 Claude 受地区限制，部署到海外后才能用；在本机先用 `deepseek-chat`。
- 修复建议保持 Opus：要改代码并通过 typecheck / ESLint，模型越强越稳。也可以 `模型 修复 deepseek-chat`，但自动修复门槛不变，失败会转成决策卡。
- DeepSeek 只能选表里的 `deepseek-chat`。推理模型（如 `deepseek-reasoner`）的工具调用协议不同，`模型` 指令会拒绝。
- **为什么自动驾驶的判断（judge）不用轻量模型：** 它的结果会直接触发自动回复 / 自动修复，判错代价大，所以留在分析模型。
- 用量报表（`用量`、`预算`、CSV 导出）多了「轻量」一项；CSV 的 `light_usd` 加在最后一列，原有列的位置不变。
- **只配了 DeepSeek、没配 Bedrock 时：** 分析和轻量模型会自动改用 `deepseek-chat`（`模型` 里会写明"自动改用"），不用改 `.env`；修复模型不会自动换，修复会失败并转成决策卡——想让 DeepSeek 修，发 `模型 修复 deepseek-chat`。
- **长分析可能超出 DeepSeek 的上下文：** 要读很多文件的任务可能在中途报"上下文超出"，这类任务换 Claude 更稳。

## 价格（每日预算用）

预算按"普通输入 / 缓存写入 / 缓存读取 / 输出"分别计价（美元 / 百万 token）。内置的是 Anthropic 官方价：

| 系列 | 输入 | 缓存写入 | 缓存读取 | 输出 |
|---|---|---|---|---|
| Sonnet | 2 | 2.5 | 0.2 | 10 |
| Opus | 4 | 5 | 0.2 | 20 |
| Haiku | 1 | 1.25 | 0.1 | 5 |
| Fable | 10 | 12.5 | 1 | 50 |

- **DeepSeek 没有内置价格**（价格常调整）：不填时按 Opus 估，偏贵、宁可早停。请按 DeepSeek 官网当前价格在 `.env` 里填 `MODEL_PRICES`，例如：
  ```
  MODEL_PRICES={"deepseek":{"input":<缓存未命中输入价>,"cacheWrite":<同输入价>,"cacheRead":<缓存命中价>,"output":<输出价>}}
  ```
- Bedrock 也单独定价，可以用同样的方式覆盖 `sonnet` / `opus` / `haiku`。
