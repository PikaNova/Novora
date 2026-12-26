# Novora v2.8.5

Novora 是面向学校教室大屏的考试与周测安排系统，包含客户端大屏、管理后台、设备管理、网页预览和 A4 PDF 下载。技术栈为 React、TypeScript、Vite、Vercel Functions 与 Neon Postgres。

> **官方问题反馈与部署交流群：`1067566386`**<br>
> 零基础部署遇到问题时，请携带错误提示和 Request ID 入群咨询；不要发送数据库连接串、密码、Deploy Hook 或恢复密钥。

![项目预览](https://raw.githubusercontent.com/PikaNova/Novora/refs/heads/main/background.png)

完整零基础教程：[Novora 部署文档](https://docs.novorahub.top)

项目预览:[Novora](https://novora.novorahub.top)

考试看板Classisland插件仓库[插件仓库](https://github.com/PikaNova/ClassIsland.ExamReminder)

## Beta 分支与部署方式

本分支 `beta` 以 [PikaNova/Novora-future 的 `main`](https://github.com/PikaNova/Novora-future/tree/main) 为基准，用于发布候选版本和部署验证。Beta 环境应与生产环境使用独立的 Vercel 项目和 Neon 数据库，避免测试数据影响生产实例。

### Beta 云端部署（Vercel + Neon）

1. 在 Neon 创建独立项目，Provider 选择 AWS、Region 选择 Singapore (`ap-southeast-1`)，复制 pooled connection string。
2. 在 Vercel 导入 `PikaNova/Novora`，Production Branch 设为 `beta`，Framework Preset 选择 Vite，Build Command 使用 `npm run build`，Output Directory 使用 `dist`。
3. 在 Vercel 项目环境变量中配置 `DATABASE_URL`、`ADMIN_PASSWORD`；如需设置页中的一键重新部署，再创建指向 `beta` 分支的 Deploy Hook 并填写 `VERCEL_DEPLOY_HOOK_URL`。
4. 部署完成后访问 `/login`，使用 `admin` 与 `ADMIN_PASSWORD` 完成首次初始化，并保存只显示一次的恢复密钥。

不要把数据库连接串、管理员密码或 Deploy Hook 写入仓库。Beta 部署与本地 Docker/NAS 自托管部署的完整步骤分别见 [`DEPLOY_LOCAL.md`](DEPLOY_LOCAL.md) 和 [`DEPLOY_NAS.md`](DEPLOY_NAS.md)。

## 推荐部署区域

```text
中国大陆客户端
  -> Vercel Edge
  -> Vercel Functions: sin1 新加坡
  -> Neon: AWS ap-southeast-1 新加坡
```

仓库中的 `vercel.json` 已固定 Functions 区域为 `sin1`。Neon 也应选择 AWS Singapore，避免函数和数据库跨洲通信。Vercel 免费默认域名在中国大陆的可达性仍受运营商影响，正式使用建议绑定自有域名。

## 从零部署

### 1. 创建 Neon 数据库

1. 打开 [Neon Console](https://console.neon.tech/) 并创建项目。
2. Provider 选择 AWS，Region 选择 Singapore / `ap-southeast-1`。
3. 复制 Pooled connection string，保留连接串中的 SSL 参数。

### 2. 部署到 Vercel

1. Fork 或导入本仓库到自己的 GitHub 账号。
2. 在 [Vercel](https://vercel.com/) 中选择 Add New Project 并导入仓库。
3. Framework Preset 选择 Vite，Build Command 使用 `npm run build`，Output Directory 使用 `dist`。
4. 首次 Deploy 后创建与当前部署分支匹配的 Deploy Hook（生产使用 `main`，Beta 使用 `beta`），添加 `VERCEL_DEPLOY_HOOK_URL`，再执行一次 Redeploy。

部署时只需要填写下面 3 个环境变量：

| 环境变量                 | 必填                 | 说明                                                                                                          |
| ------------------------ | -------------------- | ------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`           | 是                   | Neon 新加坡 pooled connection string                                                                          |
| `ADMIN_PASSWORD`         | 是                   | 首次创建 `admin` 超级管理员的初始密码，至少 8 位，建议 12 位以上                                              |
| `VERCEL_DEPLOY_HOOK_URL` | 是（项目创建后补充） | Vercel `Settings → Git → Deploy Hooks` 创建的当前部署分支钩子（生产 `main`，Beta `beta`），用于设置页一键部署 |

其他配置均由系统默认值、Vercel 自动变量或运行时降级逻辑处理：更新检查默认使用 `https://github.com/PikaNova/Novora`，公告与文档默认走作者端公开地址；遥测与错误上报不再需要部署者填写固定密钥，会在服务端运行时向作者端换取短期上报凭据。作者端暂不可用时会自动跳过上报，不影响考试看板、管理后台和数据库同步。诊断日志重试队列的 Cron 消费端点可选配 `DIAGNOSTIC_WORKER_SECRET`（见「诊断日志上报」），不配也能用。

不要把 `DATABASE_URL` 或管理员密码写入仓库。

### 3. 首次初始化

1. 打开部署地址的 `/login`。
2. 使用用户名 `admin` 和 `ADMIN_PASSWORD` 登录。
3. 首次登录会自动建立数据库表、四个内置角色和超级管理员。
4. 按向导选择省份、填写学校名称，创建年级与班级，并设置学期开始日期。
5. 向导最后修改初始密码，并保存系统自动生成且只显示一次的恢复密钥。
6. 重新登录后创建年级或班级管理员；在首页选择年级、班级后进入大屏。

初始化完成后，普通菜单不再显示初始化入口。学校名称、年级、班级或学期需要调整时，请使用后台对应模块；确需重新开始时，先在“系统设置 → 数据维护”中重置学校结构。重复打开旧的 `?initialize=1` 地址不会覆盖已有云端数据。

当页面提示数据库连接或同步失败时，会同时显示原因与请求 ID。先检查 Vercel 项目中的 `DATABASE_URL` 是否为当前 Neon 项目的 pooled connection string，再在 Vercel Functions 日志中搜索该请求 ID。超时和临时断线可以重试；认证失败、未配置连接或数据库结构不兼容需要先修正配置。

超级管理员密码和恢复密钥都以加盐哈希保存在 Neon。重新部署不会使密码失效；更换或清空数据库后才会重新使用 `ADMIN_PASSWORD` 创建初始账号。忘记密码时，班级管理员联系所属年级管理员或超级管理员，年级管理员联系超级管理员；超级管理员使用首次初始化时保存的恢复密钥。系统无法再次显示恢复密钥原文。

## V2 数据策略

V2 可从全新数据库开始。代码保留基础旧字段规范化和按需补列，但不保证所有 V1 自定义业务数据完整迁移。升级生产实例前请备份 Neon。

需要保留数据库时，可使用 PostgreSQL 官方工具：

```bash
pg_dump --dbname="旧连接串" --format=custom --no-owner --no-privileges --file=exam-board.dump
pg_restore --dbname="新加坡连接串" --no-owner --no-privileges exam-board.dump
```

系统设置中的“数据库重置”可整体清理，也可按大型考试、周测、学校结构、设备/插件和调度设置分别清理。登录用户和超级管理员不会随业务数据重置而删除。V2.2 会按需为旧数据库补充 ClassIsland 看板关联字段，无需手工执行迁移脚本。

## 免费版约束

`api/` 当前有 7 个公开路由处理器：`exams`、`login`、`users`、`system`、`announcements`、`telemetry`、`diagnostic-logs`；其余源码文件都以 `_` 开头，只作内部共享模块，不计入 Vercel Function。
设备绑定、ClassIsland 配对、心跳、临时考试远程命令、业务数据和数据库重置复用 `/api/exams`；健康检查、系统状态、邮件/诊断队列消费、时间校准、检查更新、一键部署复用 `/api/system`（用 `?sys=` 区分）；公告图片代理复用 `/api/announcements`；错误上报复用 `/api/telemetry`；诊断日志上传接口自身带 `resource` 参数，为避免改写查询串单独保留。
原因是 Vercel Hobby 在「`api/` 目录直连函数」形态下限制单次部署 12 个 Serverless Functions：2026-09-06 新增 `api/diagnostic-logs.ts` 后正好越线、部署失败，因此把入口合并到 7 个并预留余量。旧地址全部由 `vercel.json` 的 rewrite 保留，客户端与公告正文里的绝对地址都不需要改。`npm test` 里的 `deploymentConfig.test.ts` 会锁住这条上限。

## 内部兼容标识

更改产品名、GitHub 仓库名或部署域名时，不要批量替换下列标识：

- localStorage 的 `exam-board-*` 键、IndexedDB 的 `exam-board-offline` 和浏览器事件 `exam-board:*`。
- Service Worker 的 `exam-board-shell-*` 缓存前缀；发布新版本时只更新末尾版本号。
- ClassIsland 插件 ID `classisland.exam-reminder`、程序集名、命名空间和现有 API 版本兼容逻辑。
- Neon 中既有数据表及列名。

这些是本地数据、设备绑定、PWA 更新和插件升级的兼容契约，不等同于对外品牌。

## 路由

| 路由                        | 用途                             |
| --------------------------- | -------------------------------- |
| `/`                         | 客户端首页与班级选择             |
| `/exam`                     | 考试大屏与本地临时考试           |
| `/login`                    | 管理员登录                       |
| `/admin`                    | 管理后台                         |
| `/settings`                 | 有权限的系统设置                 |
| `/preferences`              | 当前设备的只读考试安排预览和导出 |
| `/plugin/connect?token=...` | ClassIsland 插件配对与班级绑定   |

## ClassIsland 插件连接

ClassIsland API v2 继续复用 `/api/exams`。`GET /api/exams?action=plugin-api` 可读取 `apiVersion`、最低兼容版本和能力列表；未发送版本字段的旧插件按 API v1 兼容处理，不需要重新绑定。

1. ClassIsland 插件使用自己的实例 ID、客户端密钥、API 版本和一次性配对令牌调用 `/api/exams` 的 `plugin-pair-start`。
2. 插件打开 `/plugin/connect?token=一次性令牌`，用户在网页中选择年级和班级并确认连接。
3. 网页会把插件实例与当前 Novora 看板实例关联；插件通过 `plugin-bootstrap` 获取该班级的有效考试安排。
4. 设备管理把关联的 Novora 看板和 ClassIsland 显示为同一台设备。删除设备时，两端都会解除绑定并要求重新配对。

配对令牌有效期为 5 分钟。客户端密钥只以 SHA-256 摘要保存，配对与同步接口不会返回原始密钥。

配套插件可在ClassIsland官方插件仓库中寻找或 `integrations/ClassIsland.ExamReminder` 构建：

```bash
dotnet build integrations/ClassIsland.ExamReminder/ClassIsland.ExamReminder.csproj -c Release
```

插件使用 `ClassIsland.PluginSdk 1.7.106.2-dev-v2`、`net8.0-windows` 和 `apiVersion: 2`。Linux 版 ClassIsland 沿用兼容加载方式，浏览器启动失败时会回退到 Linux 桌面命令；旧服务端未声明版本的响应仍可读取。

## JSON 导入

大型考试示例：

```json
{
  "title": "高三周考",
  "items": [
    {
      "name": "语文",
      "startTime": "2026-09-07T08:30:00",
      "endTime": "2026-09-07T10:30:00",
      "enabled": true
    }
  ]
}
```

周测示例：

```json
{
  "items": [
    {
      "name": "数学周测",
      "weekday": 3,
      "startTime": "19:00",
      "endTime": "20:00",
      "weekType": "a",
      "enabled": true
    }
  ]
}
```

导入窗口可生成提示词。将提示词复制到任意支持图片的 AI 软件、上传考试安排表照片，再把 AI 返回的纯 JSON 粘贴回来校验导入。本项目不会向 AI 服务发送图片或考试数据。

## 本地开发

```bash
npm install
npm run dev
```

Vite 默认运行在 `http://localhost:5173`。本地调试 Vercel Functions 时需要同时使用 Vercel CLI 或等效的本地 API 环境。

生产构建：

```bash
npm run build
```

## 数据库集成测试

集成测试需要一个独立的一次性 PostgreSQL 数据库，测试会清空其中业务数据。不要把生产 `DATABASE_URL` 填入 `INTEGRATION_DATABASE_URL`。

使用 Docker Compose 的独立测试库：

```bash
docker compose --profile test up -d db-integration
export INTEGRATION_DATABASE_URL='postgres://novora:novora@localhost:15432/novora_integration'
export INTEGRATION_TEST_CONFIRM=novora-disposable
npm run test:integration
```

PowerShell 使用 `$env:INTEGRATION_DATABASE_URL=...` 和 `$env:INTEGRATION_TEST_CONFIRM=...` 设置变量。测试完成后停止容器并删除专用卷：

```bash
docker compose --profile test down
docker volume rm novora_integration_pgdata
```

如果 Docker Compose 项目名不同，请先执行 `docker volume ls --filter name=novora_integration_pgdata` 找到实际卷名。

## 遥测说明

遥测启用后会上报实例版本、运行环境、匿名实例标识、省份和完整校名，用于作者了解部署运行情况；不上传考试安排正文、管理员密码、恢复密钥或用户会话。可在系统设置中关闭并查看当前同意状态。

同意遥测后，客户端还会在作者端短期凭据可用时静默上报影响服务稳定性的错误，例如接口 5xx、数据库读写失败、页面渲染异常、网络超时等，帮助作者定位问题。权限不足、登录过期、密码错误等正常业务提示不会作为系统错误上报；作者端配置或凭据签发暂不可用时会自动跳过，不影响正常使用。

## 诊断日志上报

错误上报分两条互不影响的链路：

- 静默错误摘要：`POST /api/error-report` 自动上报，只包含脱敏摘要，不含完整日志正文。
- 完整诊断包：日志只存在本机，不会被自动或静默上传。管理员在 `/settings` 主动发送，两条入口都是显式点击：**按时间发送**（自选开始/结束时间，默认最近 24 小时）与**发送错误日志**（一键把本机当前保留的全部日志打成诊断包）。两者都经 `POST /api/diagnostic-logs` 转发给作者端，发送后界面直接显示诊断包 ID。失败包留在 `app_diagnostic_bundles`，按 60s / 120s / 240s 退避重试，最多 3 次，过期包不再发送。

留存策略按管理员在设置页保存的 `retentionDays`（1-30 天，默认 7 天）执行，从包创建时刻计算过期。过期后服务端会清空正文以释放存储（`entry_count` 保留为历史计数，因此「`entry_count>0` 且正文为空」表示正文已清理），再过 30 天宽限期连记录一起删除。清理由 worker 与设置页列表读取触发，未挂 Cron 的部署也不会无限堆积。

重试队列需要一个消费端点（与邮件队列同一套 Cron 思路）：

| 端点                                       | 说明                                                                                                            |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `GET /api/diagnostic-worker?limit=`        | Cron 消费：单次默认 10 条、上限 25 条、8 秒预算，返回 `{considered, sent, failed, released, remaining, purged}` |
| `POST /api/diagnostic-logs?resource=retry` | 管理员手动触发同一套消费逻辑（需 `diagnostics.upload`）                                                         |

Vercel Pro 可在控制台挂 Cron 每分钟调用一次 `GET /api/diagnostic-worker`，外部定时器同理。配置 `DIAGNOSTIC_WORKER_SECRET` 后该端点要求 `Authorization: Bearer <secret>` 或 `x-cron-secret: <secret>`；未配置时与 `/api/email-worker` 一样开放，返回值只有计数、不含日志正文。

`/api/status`（仅超管）新增 `diagnosticQueue` 字段：`sending / sent / failed / expired / expiredWithEntries / dueNow / nextAttemptAt / lastError`，可直接判断队列是否积压、有多少过期正文待回收。

## 更新日志

### V2.8.5

- 审计日志、大型考试编辑、考试安排、设备绑定和 Windows 安装更新体验全面改进。
- [v2.8.5 完整更新日志](docs/CHANGELOG-2.8.5.md)

### V2.8.3

- [2.8.3 更新日志：后台考试修改与教室端同步可靠性](docs/CHANGELOG-2.8.3.md)

### V2.8.2

- Windows 签名在线更新、安装初始化流程收口、维护互斥与控制中心稳定性改进。
- 局域网 HTTP 登录、ClassIsland 条件同步与公告代理缓存、上海时区展示和跨天考试修复。
- [v2.8.2 完整更新日志](docs/CHANGELOG-2.8.2.md)

### V2.8.1

- [v2.8.1 开发资料、文件分类与发布检查](docs/2.8.1/README.md)
- [v2.8.1 完整更新日志](docs/CHANGELOG-2.8.1.md)
- [v2.8.1 新功能介绍](docs/FEATURES-2.8.1.md)

### V2.8.0

- 考试中心：后台暂停、继续、延长、结束等操作会实时同步到教室端，倒计时与状态展示即时更新。
- 考试安排：手动调整考试时间后，状态胶囊、时间轴、班级网格与考试列表按最新时间窗口即时重算。
- 稳定性：补齐考试安排的暂停状态、详情状态展示与云端保存后的列表刷新。
- 考试管理：新增考试记录层（`exam_records` 表 + 生命周期字段），由 `exam_data.majors` 单向投影生成，运行快照仍是唯一权威；离线 outbox、ETag 版本比较、ClassIsland 插件与设备心跳的读取契约保持不变。
- 考试生命周期：持久态只有 草稿 → 已发布 → 已结束 → 已归档，「待开始 / 进行中 / 停止中」按考试时间窗、实际开考时间与暂停时长派生，不落库。**创建即发布**——新建考试保存后即为已发布，到点由系统**自动开考**（惰性推进，无定时任务）；提前收场用**申请停止**，系统按「到结束时间 → 教室端全部结束 → 10 分钟无在线设备」判定后结束，另有「强制结束」兜底；暂停、继续、延长仍由管理员操作，全部动作走同一套 API，非法状态跳转返回 409，并写审计日志与操作记录。
- 考试管理页：新增「考试管理」标签页，支持按名称/编号、状态、年级（含班级）、来源、时间范围与创建人组合筛选；筛选与分页下推到 SQL，考试变多不再整表搬运。
- 考试中心：原来的考试管理与大型考试、周测计划合并成「考试中心」三个板块（当前考试 / 考试安排 / 历史考试，周测并入安排）；「当前考试」是只读状态板，展示大倒计时、上一场 / 当前 / 下一场与同步状态，列表按天分组并支持视图与密度切换。
- 考试详情：点开列表任意一行可查看生命周期时间线、适用范围、科目数、计划时间、累计暂停（含顺延后的结束时间）与操作记录（操作者、前后状态、备注）。
- 复制与历史：复制生成新的草稿考试（新 ID、清空发布与实际时间、不继承暂停状态，原考试不受影响），草稿改完再发布；`copy` 与 `extend` 由服务端强制幂等键，网络重发不会重复复制或重复延时；已结束考试只读归档，可搜索。
- 考试公告与发布前检查：管理员可按范围（全校 / 指定年级班级 / 指定设备）下发考试公告，教室大屏直接显示；保存前会提示科目时间完整性与目标范围设备在线情况（只提示不阻断）。
- 稳定性：缺失的静态资源（`/assets`、字体）一律 404 + `no-store`，不再拿 index.html 冒充脚本；Service Worker 拒绝缓存类型不符的响应，动态分包加载失败自动刷新一次（20 秒冷却），并在兜底页提供「清理缓存并刷新」。
- 修复：数据大屏离开页面时未被接住的 `AbortError` 不再按程序缺陷上报（降级为 warning 并标记 `source=abort`）。

### V2.7.6

- 诊断日志：新增第二条上传链路（错误摘要仍静默上报，完整日志只在本机保留、由管理员在设置页按日期或按错误主动发送）；服务端记录 `content_bytes`、内容哈希、状态与访问审计，失败包按 60s / 120s / 240s 退避重试最多 3 次。
- 诊断日志：新增 `/api/diagnostic-worker` Cron 消费端点与 `/api/status` 的 `diagnosticQueue` 队列统计；重试领取改为事务内 `FOR UPDATE SKIP LOCKED` 加 10 分钟租约，多实例并发不会重复发送，崩溃遗留的 sending 记录会被自动回收。保留期改为按设置页的 `retentionDays` 生效（原先写死 30 天），过期包清空正文并在宽限期后删除，避免正文无限堆积。
- 修复：设置页的手动发送与保留策略请求未携带管理员令牌，导致始终返回「登录状态已失效」；已统一附加 `Authorization` 头，并修正错误日志包列表不刷新的问题。
- 初始化向导：文档步骤移除内嵌 iframe 预览，保留“打开文档”新窗口跳转；10 秒阅读计时改为点击打开链接时启动。
- 初始化向导：学校图标上传按钮视觉统一——44px 虚线占位与预览图同尺寸（选中前后布局零跳动）、统一描边风格的上传/移除按钮（移动端 44px 触控目标），上传控件不再使用浏览器原生样式。
- 本地部署：修复 `.env` 自定义 `PORT` 与 Docker 端口映射错位导致的反向代理 502（容器内固定监听 3000，宿主机端口仍由 `PORT` 控制）。

### V2.7.5

- 类型契约与校验边界：登录失败告警、错误响应、设备心跳等前后端 wire 契约统一收口到 `src/shared`（单一来源）；客户端会话、用户/角色管理、审计日志响应增加逐字段形状校验，畸形响应在服务层被拦截，不再依赖盲转型。
- 数据库门禁：新增 `api/_schemaMigration.ts` 记录 schema 版本与迁移日志；独立集成数据库环境（`docker compose --profile test`）；集成测试覆盖并发写入、全局写槽、事务回滚、BIGINT、迁移状态与设备替换。
- 免费版优化：考试同步 ETag 版本优先（数据未变化直接 304，减少 Neon 读取额度）；大屏同步自适应轮询与设备心跳降频（活跃 30s / 空闲 60s + 随机抖动）；设备在线判定窗口统一为常量。
- 正确性清理：修复 25 处 React Hook 依赖（保存回调读取最新状态/ref）、22 处未使用变量与无效 catch，控制字符正则补充安全意图注释；全项目 lint 0 errors / 0 warnings。
- 修复：未命名年级/班级不再被过滤清空（以“未命名年级/未命名班级”兜底保留，避免旧数据触发误清空 scope）；SEO 元数据处理合并问题修正。

### V2.7.3

- 仪表盘手机端详情抽屉修复：改用 Portal 渲染到 document.body，高度增加 100vh 兜底，规避 fixed 定位被祖先影响导致“只有遮罩、面板不出现”。
- 系统状态面板：默认折叠（折叠时暂停轮询）、精简显示项（概览 4 卡 + 服务/数据库/邮件队列核心 + 最近事件 5 条）、展开时 10 秒实时刷新、状态点动态脉冲动画、手机端溢出修复。
- SEO 与标题定制：初始化向导第 1 步新增学校图标上传与站点信息（浏览器标题后缀 / SEO 描述 / 关键词 / 站点公开地址），系统设置“学校信息”内可随时修改；浏览器标题 = 校名 · 页面名；首页与登录页显示校名；自托管部署服务端注入 title/description/og/canonical（含 robots.txt 与 sitemap.xml）；搜索引擎结果图标保持 Novora 图标。
- 初始化流程：新增“分科模式”选择器（默认关闭，新部署生效）；使用文档支持页内嵌预览 + 新窗口兜底，阅读确认可勾选也可跳过。
- 批量预设：科目组与时间组统一写入数据库（学校云端），取消“本机预设”；旧本机数据弹确认框按名称去重导入后清空本地。
- 部署与更新：Dockerfile 统一 Node 24，npm ci 固化国内镜像源（默认 registry.npmmirror.com，含重试）；本地/内网部署接入标准 pg 驱动直连 PostgreSQL（Neon 云端路径不变）；更新检查改为 GitHub 优先（8 秒超时）→ 作者端回退；版本与更新界面按部署平台显示（Vercel 步骤 / 本地一键复制命令）；维护文档统一指向 docs.novorahub.top，界面不再跳转 GitHub。
- 班级访客：登录页新增“使用班级访客身份查看”（未登录设备），权限同原巡考员；内置角色“巡考员”改名为“班级访客”；访客令牌按设备绑定班级签发、长期有效，解绑/撤销即失效。
- 系统设置按权限隐藏不可更改板块，班级访客隐藏“系统设置”入口并提供空态兜底。
- 导入入口改造：大型考试页新增“AI智能导入考试”（从“我的账户”菜单移出），周测入口更名为“AI智能导入周测”。
- 修复：package-lock.json 与 package.json 同步（补齐 nodemailer、pg）；首登改密页绑定邮箱被 403 拦截；Docker 部署文档与国内访问相关说明。

### V2.7.2

- 邮箱验证码登录：SMTP 在系统内配置（初始化向导/系统设置），内置 QQ/163 预设与自定义，授权码 AES 加密存储；登录页默认验证码登录，支持邮箱绑定/解绑与初始化绑定策略（可选/强制/跳过）。
- 邮件出站队列：入队 + 全局节流同步首送 + 失败退避重试（1/5 分钟、3 次上限），验证码失败自动重试并作废；Vercel Pro 可挂 Cron 消费端点。
- 系统健康检查与状态面板：新增 /api/health 公开探针与仅超管可见的 /api/status（服务器/配置/数据库/系统数据/邮件队列/最近事件），兼容本地化部署。
- 系统设置页整理：按“基础信息 / 登录与账号 / 考试与排课 / 系统运行 / 数据与维护”分组 + 锚点导航 + 低频项折叠；显示与字体统一归本地设置。
- 批量添加分考试预设：权限下放年级管理员（majorBatch.preset_edit），预设上云全校共享，设置页与批量添加页区分“学校预设 / 本机预设”。
- 大型考试页实时冲突提醒：顶部横幅 + 冲突行高亮与角标，与仪表盘共用同一检测逻辑。
- 批量应用周测计划支持统一后缀（班级名 · 标题 · 后缀）。
- 周测 PDF 导出支持选择 1-3 周，每周独立占满一页 A4。
- 考试端设计下发：规则列表与提示带年级（高一·1班），修复同步重渲染导致的选择回弹误覆盖，托管设计锁定本地切换时给出提示。
- 修复仪表盘详情抽屉手机端不显示、设置页按钮/操作行手机端溢出、登录死循环（迁移顺序）等稳定性问题。

- 支持纯本地/内网部署：新增 server 适配器复用全部 API，Docker Compose 一键启动（内嵌 PostgreSQL 16），不依赖 Vercel 与 Neon，与云端双部署共存。
- 系统状态界面增强：新增内存总量/可用/使用率、CPU 型号/核心数/使用率、系统负载、启动时间，以及数据库版本、大小、表/索引数、连接数、缓存命中率、事务统计、最大表等数据；本地部署额外展示最近 5 分钟请求统计。
- 内置角色“只读用户”更名为“巡考员”并扩展查看类权限（大型考试/周测/设备/提醒/设置只读）。
- 用户与权限页改版：按角色分组折叠、搜索筛选、角色权限矩阵、批量删除入口调整。
- 修复用户行“⋯”菜单层级与点击被遮罩拦截的问题。
- 本地部署新增一键更新（npm run update:local / 双击 update-local.bat）。

### V2.7.1

- 大型考试分考试支持按班级选科策略分发：语文、数学、外语默认对适用范围内全部班级可见，物理、化学、生物、思想政治、历史、地理等选择性科目会按班级选科组合自动限定到命中的班级。
- 系统设置新增“分科模式”开关：开启时按选科过滤，未分科班级读取全部 9 门；关闭时回到老逻辑，所有科目按考试范围直接下放。
- 批量添加分考试会在生成预览时自动给选择性科目写入适用班级范围，例如“物化地”班级只绑定物理、化学、地理；未分科班级默认读取全部 9 门科目。
- 展示端调度增加旧数据兜底过滤：历史大型考试分考试即使没有保存班级范围，已分科班级会按科目名自动过滤；未分科班级直接读取全部科目。
- 新增统一科目源，后台大型考试、批量添加、快速发布、周测计划、临时考试等选择框使用完全一致的常用科目列表。
- 删除所有科目选择框中的“英语”选项，统一显示和保存为“外语”；旧数据中的“英语”会在规范化时自动迁移为“外语”。
- 统一“政治”为“思想政治”，同时兼容旧数据中的“政治”名称，避免新旧班级选科和考试科目匹配失败。
- 班级管理选科说明同步改为“语文、数学、外语为必考科目”，空选科显示为“未分科”，大型考试页面新增选科分发状态说明。
- 班级管理修复“再选四选二”限制：再选科目最多 2 门，完整分科必须为 1 门首选 + 2 门再选；高一等未分科班级可清空为未分科。
- 精简大型考试选科分发提示文案，改为规则、进度和待处理班级三类直观信息。
- 统一 HelpTip 图标位置，所有说明图标贴近对应文字显示，避免在弹窗表单、批量添加和设置页中漂移到中间或下一行。
- 统一批量添加分考试预览卡片配色为后台深色系，并扩大弹窗和内容安全边距，避免右侧启用/删除操作贴边或溢出。
- 年级管理员可进入系统设置，并下放批量添加分考试的自定义考试组/时间组管理与周测日历编辑；周测日历的年级和班级列表会按账号授权范围过滤。
- 系统设置页底部新增作者水印，并在“关于”中展示作者名称与 GitHub 仓库链接。
- 接入完整 Novora 图标包，更新 PWA/favicon 图标，并统一“正在载入 / 正在获取权限 / 正在载入展示设计”等黑底过渡页为带项目图标和轻量动画的品牌加载页。

### V2.7.0

- 新增客户端错误上报：全局 `window.onerror` / `unhandledrejection`、React 顶层错误边界、影响服务稳定性的 API 错误会在用户同意遥测后静默上报作者端。
- 新增 `/api/error-report` 同源中转函数，浏览器不接触作者端密钥；客户端服务端函数运行时换取短期 token，部署者无需新增环境变量，作者端不可用时自动跳过上报。
- 遥测与错误上报支持作者端公开配置包控制开关、采样率、禁用版本、备用域名和最大 stack 长度。
- 错误上报会过滤密码、恢复密钥、Token、Cookie 等敏感字段，并对同一分钟内相同错误指纹去重，避免重复刷屏。
- 页面渲染异常时显示可恢复的刷新提示，避免直接白屏。
- 保留并合并超级管理员修复/重建入口及初始化向导复选框样式修复。

### V2.6.2

- 设计下发统一为“全校 > 年级 > 班级 > 单独设备 > 本地设置”，被覆盖的备用规则会标注不生效及覆盖来源。
- 新建存在上下级覆盖关系的设计规则时增加优先级确认；全校设计生效期间锁定其他设计入口。
- 删除当前设备或设备被远程删除后，自动清除本机管理令牌并返回登录页。
- 已删除设备可从登录页返回首页重新选择设备用途和完成绑定，不再被循环送回登录页。
- 班级考试端登录后台时在顶栏提示当前设备角色，并可直接前往设备管理转换角色。
- 管理设备展示的管理员身份按当前登录账号实时刷新，切换账号后不再保留上一次登录角色。
- 设备管理状态区分正在进行、下一场、已暂停和空闲，并按设备实际班级上报对应考试标题与科目。

### V2.6.1

- 首页快速开始考试改为触屏优先的分步流程，立即开始、稍后开始和指定时间均支持常用考试时长及实时预览。
- 大型考试、周测计划、JSON 导入、批量操作、用户角色和初始化等复杂二级界面统一为横向分步工作流。
- 手机端统一步骤条、控件、底部操作栏与轻量动画，并保留底部抽屉交互；系统开启“减少动态效果”时自动关闭动画。
- 所有分步窗口增加右上角关闭按钮，中途退出会清理临时状态，无需连续点击“上一步”。

### V2.6.0

- 全部日期、时间与日期时间字段统一为内嵌触控选择器：桌面端使用锚定浮层，手机端自动切换为底部抽屉，并保持原有 `YYYY-MM-DD`、`HH:mm`、`YYYY-MM-DDTHH:mm` 数据格式。
- 用户批量删除支持按年级筛选；全选、计数和删除均严格限定在当前筛选结果。
- 批量选择复选框统一为项目自绘样式，用户删除列表使用固定首列，避免桌面端和手机端内容错位。
- 优化设备管理三栏筛选、班级筛选弹层、本地设置连续字段间距与运行模式提示按钮对齐。

### V2.5.6

- “系统设置 → 版本与更新”新增可展开的后续更新完整流程，覆盖同步 Fork、备份、检查版本、Deploy Hook 部署、验收和回滚。
- 部署文档细化 `VERCEL_DEPLOY_HOOK_URL` 的生成、验证、轮换与故障排查步骤。

### V2.5.5

- 恢复密钥由项目在首次初始化后自动生成，明文只显示一次，数据库仅保存加盐哈希。
- 初始化向导增加密钥保存确认；第一步和最终密钥确认步骤不可关闭。
- 使用文档改为推荐阅读，浏览器拦截弹窗时可继续并稍后从公告获取链接。
- `VERCEL_DEPLOY_HOOK_URL` 列为正式部署必填项，版本检查界面支持一键部署更新。
- 新增新加坡 Functions 教程，以及初始化无法完成时的应急管理入口和持续缺项提醒。

### 历史版本

- V2.5.4：初始化向导、文档确认和超级管理员强制改密。
- V2.5.0-V2.5.3：批量班级选择、分级管理员、密码找回和权限体验更新。
- V2.4.x：Novora 品牌、A4 PDF、多考试切换、云端初始化和可靠性更新。
- V2.2-V2.3：大型考试、周测、设备联动、ClassIsland、Vercel Functions 与 Neon 数据链路。

完整发布记录以 [GitHub Releases](https://github.com/PikaNova/Novora/releases) 为准。

官方问题反馈与部署交流群：`1067566386`。

## 本地 / 内网部署（不依赖 Vercel 与 Neon）

如需纯本地部署（教室局域网、无外网数据库），参见 [DEPLOY_LOCAL.md](./DEPLOY_LOCAL.md)：

- Docker Compose 一键启动：应用 + 内嵌 PostgreSQL 16
- 无 Docker：Node 22 + 本机 PostgreSQL，npm run serve
- 与云端部署共存于同一仓库，互不冲突；server/ 适配器复用全部 api/* handler

### Windows 控制中心

Windows 安装包现使用自包含 WPF 控制中心作为 `NovoraLauncher.exe`，提供服务和数据库状态、局域网地址、日志、备份及 Windows 设置；原 WinForms 托盘和服务宿主继续沿用。Windows 安装器、控制中心和更新器的独立源码、构建及验证方式见 [Novora Windows 仓库](https://github.com/PikaNova/novora-windows)。
