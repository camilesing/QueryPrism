# QueryPrism

[English](README.md) | [简体中文](README_zh.md) | [更新日志](CHANGELOG.md)

一个智能数据可视化聊天机器人，通过自然语言与数据库交互，自动生成图表。

## 功能特性

- 🔌 多数据源支持 - 连接和管理多个数据源
- 💬 智能对话 - 通过自然语言查询数据
- 📊 自动图表 - 根据查询结果自动选择并生成图表
- 📝 对话历史 - 保存最近20条对话记录
- 🔄 图表重生成 - 支持重新生成不同类型的图表
- 🖼️ 报表嵌入链接 - 通过 iframe URL 把仪表板发布到任意页面，带基础访问控制：可选密码、有效期、随时停用，以及嵌入来源白名单
- 🧮 仪表板 SQL 视图 + 筛选器 - 自己编写或修改任一仪表板视图底层的 SQL，并为页面添加筛选器（枚举、多选、日期范围、数值范围、文本），视图中以 `{{参数名}}` 引用；嵌入的仪表板里同样可用
- 🎨 AI 图表样式 - 用自然语言或白名单属性面板调整任意图表 / 仪表板视图的样式（配色、数据标签、圆角、图例等），并可保存为工作空间内复用的样式
- 🧭 语义层治理 - 表/字段业务含义、指标口径与数据标准,三层级作用域 + 审批流,支持外部同步与 API 录入
- 🩺 **工作空间就绪检查** — 一次调用（`POST /system/readiness`）告诉新工作空间为什么还答不出来：阻塞项（没有数据源、没有勾选表、没有可用 LLM 模型）与建议项（没有外键边、语义层为空、向量检索未启用、每日预算为 0），在数据源选择页以状态 chip 展示
- 🧪 语义建议 - 工作空间管理员可对表的采样行做字段画像（唯一值数、数值/日期/布尔占比、空值率），得到候选字段角色、枚举值域与原子指标（含理由与置信度）；面板内可就地调整字段角色与聚合方式；接受前不落库，接受时按既有治理路径写入（`/set/semantic` → 自动解析）；全表无值的列会以 `empty` 报告（仅作提示——处理方式是在数据源里取消勾选该列，而不是写语义行）；`/set/metric` 页还能从点赞回答里的聚合提出原子指标（`POST /system/metric/propose-from-records`），走同一治理路径接受
- 🧠 20+ 大模型接入 - LangChain 原生集成(OpenAI、智谱GLM、Claude、Grok、Gemini、DeepSeek、Kimi、通义千问、Ollama、Groq、Mistral 等),另支持任意 OpenAI 兼容端点
- 🧪 语义回归测试 - 治理审批通过后自动重跑标准问题,用数据库端行数与数值汇总对比基准;join 扇出与口径放宽在用户看到错误数字之前被标记,并容忍 LLM 列别名漂移(`/set/regression`)
- 🛡️ LLM 字数预算与结果缓存 - 按用户/Agent 的每日 LLM 交互字数上限（输入提示词 + 输出内容，不是提问次数）、单次执行行数上限、可选的 SQL 结果缓存——Agent 流量打不爆账单(`/system/setting/quota`)

## 技术栈

### Backend
- **框架**: NestJS 11.x
- **语言**: TypeScript 5.x
- **数据库**: PostgreSQL 18 + pgvector
- **ORM**: Prisma 6.x

### Frontend
- **框架**: Vue 3.5.x
- **语言**: TypeScript 5.x
- **构建工具**: Vite 6.x
- **UI组件**: Element Plus
- **图表库**: AntV G2
- **状态管理**: Pinia
- **路由**: Vue Router 4.x

## 项目结构

```
QueryPrism/
├── backend/          # NestJS 后端 API
│   ├── prisma/      # 数据库模型和迁移
│   ├── src/
│   │   ├── datasource/  # 数据源管理模块
│   │   ├── chat/        # 聊天对话模块
│   │   └── common/      # 公共模块
│   └── test/        # 测试文件
└── frontend/         # Vue 3 前端应用
    ├── src/
    │   ├── views/      # 页面组件
    │   ├── stores/     # Pinia 状态管理
    │   ├── api/        # API 调用
    │   └── utils/      # 工具函数
```

## 快速开始

### 后端设置

先启动 PostgreSQL 18 + pgvector（推荐用 devcontainer；也可以只起数据库）：

```bash
# 仓库根目录：只启动数据库（宿主机开发）
docker compose up -d db

# 或者：Reopen in Container（自动启动 app + db，并安装依赖）
```

然后：

```bash
cd backend
pnpm install
pnpm run prisma:generate
pnpm run prisma:migrate
pnpm run prisma:seed   # 首次执行：创建 admin / admin 与基线数据
pnpm run start:dev
```

后端服务运行在: http://localhost:3000

### 前端设置

```bash
cd frontend
npm install
npm run dev
```

前端服务运行在: http://localhost:5173

### 默认登录账号

管理员账号（由 `pnpm run prisma:seed` 创建）：

| 账号 | 密码 |
| --- | --- |
| `admin` | `admin` |

> 注意：`123456` 是管理员在「用户管理」里重置其他用户密码时使用的默认密码（`DEFAULT_PWD`），不是 admin 的初始密码。

## 开发命令

### Backend

```bash
cd backend

# 开发模式
pnpm run start:dev

# 生产构建
pnpm run build

# 运行测试
pnpm run test
pnpm run test:e2e
pnpm run test:cov

# 代码检查和格式化
pnpm run lint
pnpm run format

# Prisma 相关
pnpm run prisma:studio    # 打开数据库管理界面
pnpm run prisma:generate  # 生成 Prisma Client
pnpm run prisma:migrate   # 运行数据库迁移
```

### Frontend

```bash
cd frontend

# 开发模式
npm run dev

# 生产构建
npm run build

# 预览构建结果
npm run preview
```

## API 文档

基础前缀：`/api/v1`。路由为动作式（如 `POST /datasource/add`，而非 `PATCH /datasource/:id`）。成功响应为 `{ success: true, code: 0, msg: 'success', data }`；
错误为纯文本响应体，HTTP 状态码即错误类型。需要登录的路由通过 `X-QUERYPRISM-TOKEN: Bearer <token>` 携带 JWT（`Authorization: Bearer` 亦可）。
完整的资源列表见 [AGENTS.md 的 API 设计](AGENTS.md#api-design)。

### 数据源管理 (`/api/v1/datasource`)

- `GET /api/v1/datasource/list` - 获取当前工作空间的数据源列表
- `POST /api/v1/datasource/add` - 创建数据源
- `POST /api/v1/datasource/get/:id` - 获取单个数据源
- `POST /api/v1/datasource/update` - 更新数据源（id 在请求体中）
- `POST /api/v1/datasource/delete/:id/:name` - 删除数据源
- `POST /api/v1/datasource/check` - 用提交的连接配置测试连接
- `GET /api/v1/datasource/check/:id` - 测试已保存数据源的连接
- `POST /api/v1/datasource/chooseTables/:id` - 选择要使用的表并同步表结构

### 聊天 (`/api/v1/chat`)

- `POST /api/v1/chat/start` - 创建新的聊天会话
- `GET /api/v1/chat/list` - 获取最近的聊天会话（最多20条）
- `GET /api/v1/chat/:id` - 获取单个聊天会话详情
- `DELETE /api/v1/chat/:id` - 删除聊天会话
- `POST /api/v1/chat/question` - 发送问题；SQL 与图表以 SSE 流式返回

### 图表样式（`/api/v1/chart/style`）

- `POST /api/v1/chart/style/restyle` - 一次 LLM 调用：`{ chart, instruction, rows? }` → `{ type, title, style }`（不落库；计入 LLM 字数预算）
- `GET /api/v1/chart/style/schema?chart_type=line` - 某图表类型的白名单样式属性
- `GET /api/v1/chart/style/presets?chart_type=` · `POST` · `PUT` · `DELETE /:id` - 工作空间已保存的样式
- `POST /api/v1/chat/record/:rid/chart-style` - 重设（`instruction`）或应用（`style` / `type` / `title`）某条对话记录的图表样式，由服务端落库

### 报表嵌入链接（`/api/v1/dashboard/embed`、`/api/v1/embed/dashboard`）

- `POST /api/v1/dashboard/embed/list` - `({ dashboard_id })` 某仪表板的嵌入链接（空间管理员）
- `POST /api/v1/dashboard/embed` · `PUT` · `DELETE /:id` - 新建 / 修改 / 撤销链接：`{ dashboard_id, name, password?, expires_at?, domain? }`
- `GET /api/v1/embed/dashboard/:token` - 公开：`{ state, name, has_password }`
- `POST /api/v1/embed/dashboard/:token/session` - 公开：`{ password? }` → `{ access_token, expires_at }`
- `GET /api/v1/embed/dashboard/:token/content` - 报表内容，请求头 `X-QUERYPRISM-EMBED-TOKEN`；iframe 页面为 `<frontend>/#/embed/dashboard/<token>`

### 仪表板 SQL 视图 + 筛选器（`/api/v1/dashboard`）

- `POST /api/v1/dashboard/test_sql` - `{ datasource, sql, filters?, params? }` 运行一条只读 SQL（空间内任意成员；`{{参数名}}` 按仪表板筛选器定义替换）→ `{ fields, data, sql }`
- `POST /api/v1/dashboard/query_views` - `{ id, params?, component_ids? }` 用筛选值重跑仪表板已保存的视图 SQL（仅创建者）→ `{ views, params }`
- `POST /api/v1/dashboard/filter_options` - `{ id, name }` 某枚举筛选器的选项（静态列表，或由服务端执行其选项 SQL）→ `[{ label, value }]`
- `POST /api/v1/embed/dashboard/:token/query` · `POST /api/v1/embed/dashboard/:token/filter_options` - 嵌入链接的公开对应接口（嵌入会话请求头；与 content 共用每链接限流）
- `POST /api/v1/dashboard/load_resource` 接受 `{ id, params? }` 并返回 `filters` + `resolved_params`；`create_canvas` / `update_canvas` 接受 `filters`（筛选器定义的 JSON 字串）

### MCP 服务（`/api/v1/mcp`）

QueryPrism 内置无状态的 MCP 服务（Streamable HTTP，仅 `POST`），外部 Agent 凭每个集成独立的 token 访问。客户端接入步骤：

1. 以工作空间管理员身份打开 `/#/app-integration/mcp`，新建集成并复制 token（形如 `qp_<accessKey>.<secret>`）。同样的能力也有 HTTP 接口：`/api/v1/system/mcp-integration`。
2. 在客户端新增一个 MCP 服务，地址填 `<origin>/api/v1/mcp`，请求头带上 `Authorization: Bearer <token>`。
3. 依次调用 `list_datasources` → `list_tables` / `describe_table` → `ask_question`。当 `ask_question` 返回 `needs_clarification: true` 时，带上 `clarify_record_id` 与 `clarify_round`，并从 `clarify_table_ids` / `clarify_text` / `clarify_skip` 三选一再次调用。
4. 可选：`return_img: true` 会为柱状图、折线图、饼图追加一个 PNG 图片块（需要 3001 端口的 `g2-ssr`，不可达时自动省略）。

工具入参、两段式澄清流程和全部错误信息见 [`mcp-connector/SKILL.md`](mcp-connector/SKILL.md)，机器可读的清单在 [`mcp-connector/mcp.json`](mcp-connector/mcp.json) 与 [`mcp-connector/connector.json`](mcp-connector/connector.json)。请求以创建该集成的管理员身份执行，且 MCP 来源的对话按设计跳过行权限过滤——请把 token 当作管理员凭据保管。

## 数据库模型

- **Datasource**: 数据源配置信息
- **Table**: 数据表结构
- **Field**: 表字段定义
- **Chat / ChatRecord**: 聊天会话与消息记录
- **向量索引**: `vector_store` schema 下的 `vec_*` 表（pgvector + HNSW，由应用维护）

## 环境配置

### Backend (.env)

```env
# 本地宿主机开发；devcontainer 内由 compose 覆盖为 db 主机
DATABASE_URL="postgresql://queryprism:queryprism@localhost:5432/queryprism"
FRONTEND_URL="http://localhost:5173"
PORT=3000
# 经反向代理部署时填写：跳数（"1"）或受信代理列表，使 req.ip（审计 IP）为代理报告的客户端地址；
# 直接访问时留空 —— 此时一律不信任 X-Forwarded-For。
TRUST_PROXY=""
```

生产环境通过部署平台注入 `DATABASE_URL`，并在启动前执行：

```bash
cd backend
pnpm run prisma:deploy
NODE_ENV=production pnpm run prisma:seed   # 仅首次
pnpm run build                            # 启动前必须先有 dist/
node dist/src/main
```

后端请以 `NODE_ENV=production` 启动：此时若 `JWT_SECRET`、`AES_KEY`、`EMBEDDED_SIGN_SECRET` 未设置或仍是公开的开发默认值（见 `backend/.env.example`），后端会拒绝启动。

### Frontend (.env)

```env
VITE_API_BASE_URL=http://localhost:3000/api/v1
```

生产构建使用 `./api/v1`（见 `frontend/.env.production`）。

## 核心特性说明

- **数据源管理**: 支持连接数据库，自动同步表结构
- **智能SQL生成**: 基于 LLM 的 NL2SQL（LangChain，SSE 流式）
- 🕔 **时间感知的 SQL** — 每次生成 SQL 的提示词都带上当前日期、星期和时区（`llm.timezone`，IANA 时区；留空用服务器时区），并要求模型把相对时间（「上个月」「最近 7 天」「今年」）换算成明确的日期字面量
- **SQL 试错重试**: LLM 生成的 SQL 被拒（未返回 SQL、安全校验未过、行权限合并失败或执行报错）时，把错误反馈给 LLM 重新生成，每个问题最多重试 `retry.max_rounds` 轮（默认 4，0 为关闭）。每轮都是一次完整的 LLM 调用并计入字数预算；对话中每轮显示一条提示，执行详情里每轮是一条独立日志，被拒的轮次也保留内容，并标注拒绝它的门禁编号（`sql-retry` 帧带同一个 `gate_id`）。SQL 执行前还会与模型声明的意图（行数上限、时间范围、时间粒度）以及问题里点名的行数（「前 N」「top N」「N 行」）核对，不一致就重新生成——每项检查对应一个 `intent.*` 参数，`top_n`、`time_range`、`time_grain` 默认开启。LLM 无法修复的错误（数据库连不上、登录被拒、连接数已满）直接失败、不重试；非流式的 MCP 调用方会等到重试结束。查询成功但返回 0 行不算错误，不会重试。行权限合并结果会做事后校验：每条配置的过滤片段必须仍以 AND 条件存在于合并后的 SQL 中（按数据源方言重新解析）；片段被删除、被 OR 包住或只剩死路径时会拒绝并重试——一次不可用的合并可能多花一轮 LLM 调用，但绝不会执行未过滤的 SQL。列权限在同一条流水线中强制执行：每轮生成的 SQL 按方言重新解析，对照用户的列权限规则（`DsPermission` type `column`，按字段 `enable` 白名单）校验——对存在禁用列的表 `SELECT *`、引用被禁列、或 SQL 无法解析都会拒绝并重试，管理员完全绕过该门
- **结果截断提示**：当执行触及行数上限（`quota.max_rows`）时，结果会被标记 `truncated` 并附带实际生效的上限，聊天流发出提示、回答区展示横幅——不完整的数据不会被误当成完整结果
- **筛选值值域校验（默认关闭）**: 开启 `domain_check.enabled` 后，维度字段（语义层缓存了完整取值列表）上的 `=` / `IN` 筛选值会在执行前与该列表比对——不在列表中的值会拒绝该 SQL，并把最接近的候选值反馈给 LLM 重新生成（纯确定性校验，不额外调用 LLM）
- **JOIN 扇出校验（默认关闭）**: 开启 `fanout_check.enabled` 后，聚合 SQL 若用两列都有重复值的键做 JOIN（按主键、关系图的键侧与表样本判定），会在执行前被拒绝并把修复方式反馈给 LLM（扇出 JOIN 会把每个 SUM / COUNT 虚高）；纯确定性校验，无法判定的一侧直接放行
- **筛选值澄清**: 值域校验连续两次拒绝 SQL 时暂停提问，列出最接近的候选值供点选（稳定的选项 id，沿用表澄清的 round 令牌与单写者恢复）；所选值作为已确认的筛选条件交给 LLM，并记录在回答上
- **回答点赞点踩**: 每条回答可点赞或点踩，点踩可选填说明——每个用户对每条回答只保留一个评价（再次提交会覆盖，再点一次即撤回），按工作空间隔离，是知识缺口处置的原始素材
- **回答一致性检查**: `/analysis` 与 `/predict` 的正文会与查询结果核对——头条数字（万/亿/千/百与 K/M/B 单位、千分位，排除日期）需在 0.1% 误差内匹配某个单元格或未截断结果的列合计，有数据却拒答也会被标记；报告持久化保存，前端显示「请以表格为准」横幅，执行详情步骤带核对标签（`analysis.rewrite_once` 默认关闭，开启后对被标记的分析带反馈重写一次）
- **图表自动选择**: 由 LLM 选择图表类型，前端用 AntV G2 渲染
- **表召回**: 关键词融合排序（LLM 关键词抽取 → 语义别名扩展 → α·向量 + (1-α)·关键词）；明确点名的表始终保留，兜底为全部勾选表。关键词抽取始终执行（不可配置）；召回宽度由 `embedding.table_top_k` 控制（默认 3）；抽取出的关键词也是指标口径、命名规则与语义提示注释的唯一匹配来源
- **对话历史**: 保留最近20条对话记录
- **数据存储**: 查询结果和图表配置以JSON格式存储
- **向量检索**: PostgreSQL pgvector，支持表召回的混合检索（指标口径、命名词典与语义注释按抽取关键词精确匹配，不走向量）
- **反问收敛（澄清）**: 问题在多张候选表（默认阈值 `clarify.table_threshold`=3）间有歧义且未点名任何表时，管线先反问用户选表/补充说明/跳过，再生成 SQL（`POST /chat/record/:rid/clarify` 恢复同一记录；MCP `ask_question` 返回 `needs_clarification` 支持两段式交互）。候选展示有效表语义（缺失时回退表注释）；`need_clarify` 暂停时把“召回但未塞入”的表列给 LLM，其点名的表通过 `suggested_table_ids` 回传并在卡片中预选（仅建议，恢复时仍强制 `max_select`）。每次暂停递增 `ChatRecord.clarifyRound`，`clarify.max_rounds`（默认 1）限制单条记录的追问轮数——大于 1 时预算内可继续反问，补充说明跨轮累积（表选择按最新一轮为准）。每次暂停的轮次会下发到客户端（SSE `clarify` 帧 `data.round`、持久化 clarify JSON 的 `round`、MCP `needs_clarification` 的 `round`），恢复时原样回传（`round` / `clarify_round`）；服务端在开始流式输出前用一次条件 `updateMany`（`clarifyStatus='pending'` + `clarifyRound=round`）抢占记录，因此重复点击、重试或过期轮次都匹配 0 行并直接返回 400，不会重跑管线（旧客户端不带 `round` 时仍为单写者抢占，只是无法按轮次收敛）
- **业务语义（M2）**: 表/字段业务含义三层 scope（个人 > 工作空间 > 全局，跨层修改走审批队列，每次保存留版本）——语义覆盖的问题仅把前 `semantic.max_tables`（默认 3；仅当候选表多于上限时才裁剪——调大 `embedding.table_top_k` 或调低该上限才会生效）张表放入 SQL 提示词，LLM 可通过 `need_clarify` 请求更多表；有效语义针对每一次实际塞入的 schema 解析（表含义、字段说明、枚举缓存），不只限于规则 2 截断的场景，但只有抽取的关键词与表名/字段名或其别名完全一致时才进入提示词，没被点名的表保留数据库原始注释。录入渠道：管理页（`/set/semantic`）、Excel 导入导出、API Key 认证的 `POST /meta/semantic/import`，以及 Apache Ossie 语义模型 YAML（两个 `/meta/*/import` 路由支持 `format: 'ossie'` 或按文档自动识别；管理页「导入 Ossie YAML」按钮可直接选 `.yaml` 文件）——表与带描述的列成为语义，`AGG(table.col)` 形态的度量成为原子指标，其余逐行失败。导入行支持 `scope`（默认工作空间）与 `enabled`；仅具备对应层级权限时直接写入（个人：仅本人，空间：空间管理员，全局：系统管理员），越权行逐行失败；导出包含 `scope` 与 `aliases` 列。表/字段 `aliases` 是同义词，参与表召回并决定该表/字段的语义是否注入（别名本身不进提示词）
- **Join 拓扑（M3）**: 关系编辑器的图（`Datasource.tableRelation`，按 X6 cells 原样存储）在读取时归一化为 FK 边——cell/port id 优先经同步的 Table/Field 行解析，画布标签兜底。SQL 提示词中的 FK 行只覆盖已塞入表的可见字段，在 `join.bridge_max_hops`（默认 2）跳内 BFS 补齐的桥接表（连接被召回表的中间表）自动塞入（并加入澄清候选），多表问题带上真实 join 路径。每次保存关系同时追加版本快照（`POST /table_relation/versions/:dsId`）便于审阅，运行时仍读最新关系图；空间管理员还可将任一历史版本与当前图对比（`POST /table_relation/compare/:dsId`）并恢复（`POST /table_relation/restore/:dsId/:version`），恢复仅追加新版本、不改写历史并记入审计。编辑器的**推荐关系**（`POST /table_relation/suggest/:dsId`）对候选外键列与主键列做取值包含率探测（名称亲和 + 每对一条 `COUNT`/`EXISTS` 探测，不调用 LLM，受 `relation.suggest_max_probes` / 60 秒预算约束），列出确认的 FK → PK 关系及置信度与竞争候选；选中的一条以普通边的形式加入画布，照常保存。纯外键桥表（如 `order_items`、`enrollments`：每个勾选列都是外键且至少两列；节点 `data.junction` 可强制判定）不再占用召回排名与澄清候选池的名额，除非问题里点名了它——需要 join 时桥接查找仍会把它塞入 schema——M-Schema 会在其表头标注 `# 桥表（连接 A、B）`。同一 schema 的前缀副本（`OLD_ROOMS` / `NEW_ROOMS`、`V1_` …）会被识别为表族——同名基表、列集合匹配、镜像外键边作为证据——被塞入的表若其同构副本未被塞入，表头标注 `# 同构副本：OLD_ROOMS（未加载）`，让模型知道另一份副本存在但不可用
- **维度枚举（M3）**: `role=dimension` 字段一键枚举采集——有界 DISTINCT 采样（`semantic.enum_scan_rows`，默认 10000）+ 低基数校验（`semantic.enum_max_values`，默认 50），回填带版本的 `enumValues` 缓存；按数据源限流 `semantic.enum_cooldown`（默认 60 秒）。重新采集时仍被采样到的值保留已有 `value|label` 标签，SQL 提示词按 `value(label)` 渲染。字段语义页管理按钮，`POST /system/semantic/collect_enum/:datasource_id`
- **指标体系（M4）**: 原子指标（绑定字段的聚合度量）、修饰词（统计范围过滤条件）、时间周期、派生指标与复合指标（对派生/复合指标编码做四则运算）——复用 M2 的三层 scope、审批队列与版本历史。问题抽取的关键词与指标名称或任一别名完全一致时，完整统计口径注入 generate_sql 提示词并强制纳入所需表（`metric.enabled` 开关，上限 `metric.max_definitions`，默认 5）。录入渠道：管理页（`/set/metric`）、六 sheet Excel 导入导出、API Key 认证的 `POST /meta/metric/import` 与 `POST /meta/standard/import`；导入行支持 `scope`（默认工作空间）与 `enabled`，遵循同样的逐层权限规则，导出包含 `scope` 列。匹配为关键词精确相等——不做子串匹配，也不走向量（指标向量索引已移除）；派生/复合指标必须以自己的名称命中，仅命中其原子指标或子指标不会触发。复合指标为简单四则运算版，更深的组合留作后续扩展
- **数据标准（M4）**: 度量单位字典（advisory——供管理与自动补全）与命名词典（业务词/词根 → 标准译名），同一治理栈；词条或别名与抽取关键词、或已塞入表的名称/注释完全一致时，将 `<naming_rules>` 注入 SQL 提示词（`naming.enabled` 可关）
- **外部元数据同步（M5）**: 空间管理员可在 `/set/metadata-sync` 配置 HTTP API 或 MCP 拉取源，按与 `/meta/*` 相同的行格式导入（行可携带 `scope`；运行身份需具备目标层级的直接写权限），支持 5 段 cron 定时或立即执行；凭据 AES 加密且不回传，每次运行记录成功/失败行数与逐行失败明细。同一同步源的并发触发通过进程内 FIFO 队列串行执行，第二次触发会排队等待而不是重复运行。调度器按单实例设计（已知限制）

## 开发注意事项

- 修改Prisma schema后需运行 `prisma:generate` 重新生成Prisma Client
- 端口配置: 后端3000，前端5173
- CORS配置: 确保 `.env` 中 `FRONTEND_URL` 设置正确

## License

本项目采用 [GNU Affero 通用公共许可证 v3.0](LICENSE)（AGPL-3.0-only）授权，许可证全文见 [LICENSE](LICENSE)。