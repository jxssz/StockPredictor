# BUILD_LOG4 — 首页「盘前预选」区块渲染（2026-12-05）

范围：只改 `public/index.html`、`public/app.js`、`public/style.css`（小改）与 `test2.mjs`（加断言）。
未动 `server.js` 与 `lib/`。未部署、未 commit。

## 数据链路（改前已核实）
- `engine.state()` 返回对象含 `preAuction` 数组（字段 code/name/board/prevStatus/note）。
- `server.js` 的 `augmentedState()` 原样透传 state；首页 boot 注入只剔除 `quotes`，preAuction 随 boot 下发；
  `/api/state` 与 SSE snapshot 同源。因此前端只需读 `st.preAuction`，boot / fetch / SSE 三条路径自动一致。

## 改动
1. `public/index.html`
   - 「今日信号」面板上方新增区块：`<section class="panel" id="preAuctionPanel" hidden>`，
     标题「盘前预选（09:25 竞价确认后锁定）」+ 回放标注徽标位 `#preAuctionReplay`（默认隐藏）+ 内容容器 `#preAuction`。
     区块默认 hidden，空数据时不露头（不显示空盒子）。
   - 静态资源版本戳 `?v=3` → `?v=4`（style.css / app.js 内容已变，必须破 immutable 缓存）。
2. `public/app.js`
   - 新增 `renderPreAuction(st)`，在 `renderState` 中于信号渲染前调用。
   - 表格列：代码 / 名称 / 板块 / 昨日状态 / 说明（note 原文）。
   - 昨日状态徽标：涨停 = `.badge.prev-up`（红字），断板 = `.badge.prev-broken`（橙字）。
   - 显示/隐藏口径（代码注释已写明）：
     - 空数组 → 整区块隐藏；
     - 回放模式 → 有数据即渲染，标题旁显示「回放」徽标；
     - 实盘模式 → 优先用 state 的 `lastQuoteAt`（缺失时 `serverTime`）换算本地时分，过 09:25 隐藏；
       时间判断不了时兜底为「当日 signals 非空则隐藏」。
3. `public/style.css`：仅新增两条徽标配色（沿用现有红/橙色系，未引入新配色体系），其余样式（白色圆角面板、斑马纹）直接复用。
4. `test2.mjs` 新增断言组：
   - `/api/state` 透传 `preAuction`（数组）；
   - 首页 HTML 含 `#preAuctionPanel`、`#preAuction` 容器与区块标题；
   - boot JSON 含 `preAuction` 字段且为数组；
   - `/app.js?v=4` 含 `renderPreAuction` 与 `prevStatus` 渲染逻辑。

## 验证结果
- `node --check public/app.js` 通过。
- `node test.mjs`：**31 组断言全过**（含集成段：首页 200、服务端直出、DELETE 405、SSE snapshot）。
- 独立冒烟（另起 PORT=8899 实例实测）：
  - `GET /` 200，9044 bytes，HTML 含 `preAuctionPanel` 容器与标题；
  - boot JSON 可解析且含 `preAuction` 字段；
  - `GET /api/state` 返回 `preAuction` 为数组（透传成立），mode=replay。
  - 冒烟时点引擎初始化未完成，preAuction 为空数组——前端按设计整区块隐藏，无空盒子。
- `node test2.mjs`：**未跑完（如实记录，未改任何断言迁就）**。
  其 `waitReady` 要求子服务引擎初始化完成且 state.signals 非空；本次运行中子服务（PORT=8898）
  在引擎初始化阶段因网络数据源拉取长时间阻塞（进程 Dl 状态、/api/health 数分钟无响应，
  与此前记录的腾讯接口 tarpit/代理慢一致），fetch 无超时导致等待无法推进，约 11 分钟后人工终止。
  新增的 preAuction 断言位于同一 waitReady 门后，本次未被执行到；其等价检查已由上面的独立冒烟覆盖
  （容器/boot 字段/state 透传三项均实测通过）。待网络正常时重跑 `node test2.mjs` 即可全量复验。

## 存疑 / 后续
- preAuction 实际填充条数取决于 engine 初始化（盘前预选生成在引擎侧，本轮未改也未验其条数），
  本轮只验前端渲染与数据透传；条数需在引擎初始化可正常完成时另行确认。
- 实盘 09:25 自动隐藏依赖服务端 `lastQuoteAt/serverTime` 与浏览器本地时区一致（均按 Asia/Shanghai 使用场景），
  跨时区打开页面时以 signals 非空兜底口径为准。
