# WorkPulse · 工作事件通知与摘要引擎

把任务截止、重要告警和团队通知统一接入一条**可持久化、可去重、有静默时段、带失败重试**的提醒流水线，并按固定时间范围生成中文工作摘要。

> 当前版本：`v0.1.0` 本地可运行原型。核心链路、HTTP API、CLI 和出站请求格式已有自动化测试；仓库内的性能数字来自本机合成负载和内存适配器，不代表生产 SLA、客户数量或线上业务收益。

## 为什么需要它

直接把业务脚本接到聊天机器人，通常会漏掉这些边界：

- 上游重试同一个 webhook，群里收到两份一样的告警；
- 进程在发送前或发送后退出了，待发消息丢失或重复执行；
- 半夜到期的任务被立刻推送，第二天又发一次“快到期”和一次“已逾期”；
- 单个 webhook 临时失败，其余通道被一起拖住；
- 摘要让大模型自由改写，数字、负责人或截止时间被写错。

WorkPulse 把“业务事件”和“往哪里发”分开：事件先进入持久存储，提醒与摘要进入 outbox，再由独立渠道发送；失败按指数退避重试，多次仍失败则进入死信状态供排查。

## 核心能力

| 模块 | 已实现行为 |
| --- | --- |
| 结构化事件 | `task`（有截止时间）、`alert`、`notice`、`decision`；支持项目、负责人、优先级、来源和小型 JSON 元数据 |
| 幂等接入 | 事件 `dedupeKey` / HTTP `Idempotency-Key` 唯一约束；重复请求返回已有记录，不重复入库 |
| 任务提醒 | 截止前可配置分钟数提醒一次；到期后进入逾期阶段；已完成任务不再提醒 |
| 告警升级 | `high` / `urgent` 未闭环告警主动通知；普通告警与通知只进入摘要 |
| 持久 outbox | SQLite 持久队列，提醒与摘要按事件阶段、渠道和目标窗口去重 |
| 静默时段 | 支持跨午夜的 `HH:MM` 时间窗和 IANA 时区；静默期间保留队列，结束后继续投递 |
| 重试与死信 | 失败按指数退避增加 `attempts`，达到上限标记 `dead`；单渠道失败不妨碍其他渠道 |
| 固定模板摘要 | 根据数据库统计生成中文摘要：新增、完成、未完成、逾期、分类、重要告警；可选通知指定渠道 |
| 出站通道 | OneBot HTTP（私聊/群聊）、飞书自定义机器人 webhook、钉钉自定义机器人 webhook（可选加签）、内存适配器 |
| 运维入口 | HTTP JSON API、CLI、`/healthz`、`stats`、Dockerfile |

摘要**默认不使用生成式改写**：时间、数量、标题和负责人直接来自 SQLite 中已校验的事件，避免模型幻觉改账。日报截断会明确标注。

## 架构与数据流

```text
HTTP API / CLI ──► 事件校验与规范化 ──► SQLite events（唯一 dedupeKey）
                                              │
                             tick() 扫描未完成事件与最近发生事件
                                              │
                      ┌───────────────────────┴────────────────────────┐
                      ▼                                                ▼
             提醒 / 告警入 outbox                          固定模板摘要入 outbox
             reminder:事件:阶段:渠道                       digest:起:止:渠道
                      └───────────────────────┬────────────────────────┘
                                              ▼
                                     flush()：静默检查
                                              │
                     adapter.send ──► 成功：sent / 网络或限流失败：指数退避
                                              │
                                      达重试上限：dead
```

SQLite 默认 WAL 模式与 5 秒 busy timeout。所有写入使用参数绑定；去向配置只从本地配置文件和环境变量读取，不接受事件正文指定 URL。

## 快速开始

要求 **Node.js ≥ 22.13**（开发与基准使用 v24.21.0）。运行时零第三方依赖，使用内置 `node:sqlite`，不需要先执行 `npm install`。

```bash
git clone https://github.com/oyh-dev/workpulse.git
cd workpulse
npm test            # 34 项自动化测试
npm run demo        # 内存数据库 + 内存渠道，无真实凭据
npm run benchmark -- 2000
```

`demo` 会演示：写入任务/紧急告警/通知、重复事件被忽略、紧急告警经内存适配器模拟送达、生成一段不调用模型的日报。

### 配置与启动

```bash
cp config/example.config.json config/workpulse.json
# 在未提交的 .env 或当前 shell 中设置随机 API token 与需要启用的通道
node bin/workpulse.js serve --config config/workpulse.json
```

`.env` 示例（这些值都是占位符，不要提交真实密钥）：

```dotenv
WORKPULSE_API_TOKEN=replace-with-a-long-random-token
FEISHU_WEBHOOK_URL=https://open.feishu.cn/open-apis/bot/v2/hook/REPLACE_ME
DINGTALK_WEBHOOK_URL=https://oapi.dingtalk.com/robot/send?access_token=REPLACE_ME
DINGTALK_SIGN_SECRET=REPLACE_ME
ONEBOT_HTTP_URL=http://127.0.0.1:3000
ONEBOT_ACCESS_TOKEN=
ONEBOT_TARGET_TYPE=group
ONEBOT_TARGET_ID=1000000001
```

示例配置中通知渠道为 `feishu`、`dingtalk`、`qq`。未配置密钥或 URL 的通道会被跳过；需要启用哪个就填对应变量，其他留空。`config/workpulse.json` 和 `.env` 已加入 `.gitignore`。`serve` 默认只监听回环地址 `127.0.0.1:8787`，每 30 秒执行一次调度；对外部署请放在有 TLS 和访问控制的反向代理后面。

### Docker

```bash
docker build -t workpulse:0.1.0 .
docker run --rm -p 127.0.0.1:8787:8787 \
  -e WORKPULSE_API_TOKEN=replace-with-a-long-random-token \
  -e TZ=Asia/Shanghai -v workpulse-data:/app/data workpulse:0.1.0
```

镜像构建目前提供 Dockerfile，但本机未安装 Docker，因此没有在本环境实跑镜像；Node 直接运行、CLI、测试与基准均已实跑。

## HTTP API

除 `/healthz` 外均需 `Authorization: Bearer <apiToken>`。JSON 请求体不超过 256 KiB；错误响应不包含堆栈或密钥。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /healthz` | 无需认证的存活检查 |
| `POST /api/events` | 写入事件；支持 `Idempotency-Key`，新建返回 201，重复返回 200 且 `duplicate: true` |
| `POST /api/events/:id/complete` | 标记任务完成，重复调用保持幂等 |
| `GET /api/events` | 列出事件；支持查询参数 `openOnly=true` |
| `GET /api/digest?from=<ISO>&to=<ISO>` | 生成指定时间窗摘要，不发送 |
| `POST /api/digest/send` | 入队并尝试发送摘要，可传 `channels` |
| `POST /api/tick` | 立即扫描提醒并处理待发队列（可传 `now` 用于演练） |
| `GET /api/stats` | 事件与投递状态计数 |

最小事件：

```json
{
  "kind": "task",
  "title": "确认发布清单",
  "project": "示例项目",
  "owner": "示例甲",
  "priority": "high",
  "dueAt": "2026-12-26T18:00:00+08:00",
  "dedupeKey": "release-2026-12-26-ops"
}
```

`kind=task` 必须有合法 `dueAt`；`notice`/`alert` 可直接发送。标题等字段只接受字符串，拒绝换行注入；元数据限制为 8 KiB JSON。

```bash
curl -X POST http://127.0.0.1:8787/api/events \
  -H "Authorization: Bearer $WORKPULSE_API_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: release-2026-12-26-ops" \
  -d @event.json

curl -H "Authorization: Bearer $WORKPULSE_API_TOKEN" \
  "http://127.0.0.1:8787/api/digest?from=2026-12-26T00:00:00%2B08:00&to=2026-12-26T18:00:00%2B08:00"

# 将已发生但未完成的任务标记完成
curl -X POST -H "Authorization: Bearer $WORKPULSE_API_TOKEN" \
  "http://127.0.0.1:8787/api/events/<event-uuid>/complete"
```

注意：请求体和响应字段中的 `<event-uuid>` 是占位符。业务时间传入带时区的 ISO 8601 字符串；部署到公网前应使用长随机 token 并限制网络入口。

## CLI

```bash
node bin/workpulse.js --help
node bin/workpulse.js ingest --config config/workpulse.json --json '{"kind":"notice","title":"示例通知"}'
node bin/workpulse.js tick --config config/workpulse.json
node bin/workpulse.js complete --config config/workpulse.json --id <event-uuid>
node bin/workpulse.js digest --config config/workpulse.json --from <ISO> --to <ISO>
node bin/workpulse.js digest --config config/workpulse.json --from <ISO> --to <ISO> --send --channels feishu
node bin/workpulse.js stats --config config/workpulse.json
```

`--json` 的引号语法因 shell 而异，PowerShell 下建议用 `--file event.json`。CLI 冒烟已验证：帮助无需配置、入库幂等、完成、统计和摘要。

## 投递语义与边界

- **去重**：同一幂等键只存一份事件；同一提醒/告警/摘要键只入队一次；重复 tick / flush 不重复发送已完成投递。
- **静默时段**：`flush()` 在静默窗口返回 `deferred: true` 而不消费队列。恢复后若任务已逾期，会先 `superseded` 此前未发的 `dueSoon`，再发 `overdue`，避免同一事件一次收到两条过时提醒。
- **重试**：单条发送失败后记录不含密钥的错误摘要，按 `min(maxDelayMs, baseDelayMs * 2^(attempts-1))` 设置下一次时间；达到 `maxAttempts` 后 `dead`。`flush` 跳过尚未到重试时间的条目。
- **外部副作用**：对外部聊天平台是至少一次语义。进程若在平台已收消息、数据库尚未 `markDeliverySent` 时崩溃，重试可能造成外部重复；平台二次去重或幂等能力不由本项目保证。这一窗口已在文档中明确，当前原型没有分布式事务、分布式锁、多副本 leader 选举或消息队列。
- **出站范围**：OneBot HTTP 适配器调用 `/send_group_msg` 或 `/send_private_msg`；它不包含 OneBot WebSocket 入站、用户鉴权、对话或任何内部私人插件功能。飞书/钉钉为自定义群机器人 webhook 出站，不是企业应用全套 API。
- **原型边界**：本地 SQLite 单机；轮询调度；没有 Web 管理界面、RBAC/多租户、TLS 终止、告警值班、PagerDuty 类升级策略、备份恢复 CLI、Prometheus 指标或水平扩展验证。不要将它直接当作高可用生产平台。

## 测试与实测结果

```bash
npm test
npm run benchmark -- 2000
```

最近一次本地结果（2026-12-26，Windows x64，Node v24.21.0，SQLite WAL）：

- **34 项测试全部通过**：事件校验、SQLite 持久化、幂等、完成状态、提醒阶段、告警等级、静默时段（含跨夜）、时区、指数退避、死信、缺失通道、渠道请求体与签名、网络错误脱敏、HTTP 鉴权与 API 往返、配置校验、CLI。外部 webhook 请求使用注入的 stub，不代表真实飞书/钉钉/QQ 账号已验收。GitHub Actions 已在 Ubuntu 上对 Node.js 22 与 24 两个版本运行通过（[首次运行](https://github.com/oyh-dev/workpulse/actions/runs/51894194063)）。
- **合成基准 2,000 个任务 × 3 个内存渠道**：顺序入库 782.58 ms（2,555.6 事件/秒）；首次扫描并写 6,000 条 outbox 提醒 2,400.52 ms；12 批内存投递 2,508.89 ms（2,391.5 条/秒）；2,000 次重复回放被抑制，耗时 64.58 ms；再次 tick/flush 新增和发送均为 0。
- 环境：13th Gen Intel Core i5-13500H，16 逻辑核。以上是**单机合成负载**，不是线上吞吐、真实网络延迟、业务提效百分比或用户规模；内存适配器不经历平台限流和网络开销。完整原始输出见 [`benchmarks/results.json`](benchmarks/results.json)，可复现脚本见 [`benchmarks/throughput.js`](benchmarks/throughput.js)。

更完整的成果、未验证事项与可用于简历的诚实表述见 [`docs/RESULTS.md`](docs/RESULTS.md)。

## 项目结构

```text
bin/workpulse.js         CLI 入口与 HTTP 服务启动
src/events.js            事件白名单校验、规范化
src/config.js            JSON 配置、环境变量展开
src/store.js             SQLite schema、事件/投递持久化
src/engine.js            提醒阶段、重试、outbox、摘要编排
src/digest.js            时区/静默时段/统计摘要
src/adapters/            OneBot HTTP、飞书、钉钉、HTTP 辅助、内存适配器
src/server.js            HTTP API、Bearer 认证、输入上限
test/                    node:test 自动化测试
benchmarks/              可复现吞吐基准与结果
examples/demo.js         无凭据可运行演示
config/example.config.json
Dockerfile
```

## 路线图（尚未实现）

1. 用真实测试群完成飞书、钉钉、OneBot 三通道的端到端验收，并记录平台限流行为。
2. 增加独立的投递查询/重放管理接口与过期告警处理。
3. 对摘要时间窗、重试调度和持久化做更大规模压力与崩溃注入测试。
4. 按部署需求引入分布式队列、可观测性和多副本租约；在做到之前保持单机原型定位。

## License

[MIT](LICENSE)
