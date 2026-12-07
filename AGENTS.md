# AGENTS.md（本文件是接手入口，先读我）

> 你是接手「股票预判」（StockPredictor V2）项目的 agent。先读完本文件，再按下面的顺序读文档，**不要跳过顺序直接改代码**。
> 本文件保留英文文件名 AGENTS.md，是因为 agent 工具按此固定文件名自动识别入口；内容全中文。

## 一句话定义

A 股**预判平台**（站名「股票预判」，线上 https://stock.jxihub.cn）：只发布「还能买得进去、且预判能上涨/涨停」的上车点。信号一经发布即视为已按信号价买入，**不可撤回、不可删除**，最早 T+1 按写死的出场规则结算，全程公开记账。运行时 Node.js 24 **零第三方依赖**，信号账本 append-only（SQLite 触发器强制）。

## 必读文档顺序（先懂产品 → 再懂逻辑 → 再懂代码 → 再懂运维）

| 顺序 | 文档 | 读完你应知道 |
|---|---|---|
| 1 | [docs/用户语汇与产品红线.md](docs/用户语汇与产品红线.md) | 用户（潇金）的行话各指系统里什么、产品红线在哪、跟用户怎么协作 |
| 2 | [规格说明.md](规格说明.md) + [规格说明2-界面返工.md](规格说明2-界面返工.md) | 产品原始需求与 UI/回放返工需求（用户原话出处） |
| 3 | [docs/逻辑手册.md](docs/逻辑手册.md) | 三通道全部条件与参数、情绪闸门、结算口径、参数速查表（改逻辑前必查） |
| 4 | [docs/开发文档.md](docs/开发文档.md) | 架构/数据流/API/SSE/账本 schema/开发新功能的三个手把手清单/已踩坑清单 |
| 5 | [docs/部署架构手册.md](docs/部署架构手册.md) | 部署架构、更新流程、验证清单、回滚、排障 |
| 6 | [docs/迁移手册.md](docs/迁移手册.md) | 换服务器时才需要 |
| 7 | 构建日志.md ~ 构建日志5.md | 历史决策与踩坑实录（按时间顺序，数字以逻辑手册/开发文档为准，日志是过程记录） |
| — | [README.md](README.md) | 项目总览与文档索引 |

口径冲突时的优先级：**代码 > 逻辑手册.md / 开发文档.md > README / 构建日志**。发现文档与代码不一致，先信代码，顺手把文档改对。

## 铁律速览（违反任何一条即事故，详见 逻辑手册.md §1）

1. **信号 append-only**：账本 `signals`/`settlements` 表有触发器禁止 UPDATE/DELETE；应用层不许新增任何删改方法或路由。账本错了只能注记，不许改数据。
2. **T+1 结算口径写死**：次日高开 ≥2% 竞价卖 / −3% 止损（同日与止盈同触按止损）/ +6% 止盈 / 其余次日收盘卖，收益扣 0.15% 成本。判定顺序不许动。
3. **GET 全只读**：唯一改状态入口是 `POST /api/scan` + `x-token: <SCAN_TOKEN>`。新增接口必须守此规矩。
4. **零依赖**：只许用 Node 内置模块（`node:http`、`node:sqlite`、全局 `fetch`、子进程 `curl`）。不许引入 npm 包，**不许用 Python 重写或做旁路服务**。
5. **部署只走既定通道**：打包（排除 `data/`）→ scp → 服务器解压 → `systemctl restart` → 按 部署架构手册.md §7 验证。**服务器 `data/` 是生产账本，永不覆盖、永不删除。**
6. **宁可空仓不凑数**：条件不达标就不发信号，这是产品定位，不是 bug。
7. **阈值参数不许凭感觉改**（如量比 1.8）：要有账本/复盘数据支撑，先向用户汇报再动（见 用户语汇与产品红线.md）。

## 常用命令速查

### 本地运行与测试

```bash
cd ~/workspace/stock-predictor-v2
node server.js                 # 默认端口 8850，打开 http://127.0.0.1:8850/
PORT=9000 node server.js       # 自定义端口（环境变量 DATA_DIR 可改账本目录）

node test.mjs                  # 铁律回归 31 组：板块/涨停价/结算/append-only + 集成（端口 8899）
node test2.mjs                 # 规格说明2：boot 直出/回放接口/preAuction（端口 8898，重网络，可跑数分钟）
node test3.mjs                 # 竞价口径/闸门累计/梯队连板/信号时间（纯离线构造数据，不联网）
```

三套测试**缺一不可**，改完代码必须全跑。测试里的铁律断言（触发器拒绝 UPDATE/DELETE、同日止损优先、闸门累计上限等）**不许改断言迁就代码**——断言失败先怀疑代码。

### 部署到线上（stock.jxihub.cn）

```bash
cd ~/workspace/stock-predictor-v2
# 打包必须排除 data/ 与 .git：包里没有 data/，解压才不会碰服务器账本
tar --exclude=./data --exclude=./.git -czf /tmp/spv2-deploy.tgz .
scp -i /home/hatch/.ssh/id_ed25519 -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new \
  -o 'ProxyCommand=python3 /tmp/ssh-proxy-connect.py %h %p' \
  /tmp/spv2-deploy.tgz ubuntu@32.237.90.207:/tmp/
ssh -i /home/hatch/.ssh/id_ed25519 -o IdentitiesOnly=yes \
  -o 'ProxyCommand=python3 /tmp/ssh-proxy-connect.py %h %p' \
  ubuntu@32.237.90.207 'tar -xzf /tmp/spv2-deploy.tgz -C /opt/stock-predictor-v2 && sudo systemctl restart stock-predictor-v2 && systemctl is-active stock-predictor-v2'
curl -s https://stock.jxihub.cn/api/health   # 期望 {"ok":true,...}，其余验证项见 部署架构手册.md §7
```

注意：
- SSH 必须经 `HTTPS_PROXY` 隧道（Muse 环境直连不通），隧道脚本 `/tmp/ssh-proxy-connect.py` 的原理与全文要点在 部署架构手册.md §1.4；**该脚本在 /tmp，环境重启会被清掉，部署前先确认它存在，不存在按 部署架构手册.md §1.4 重建**。
- 服务器部署钥 = `/home/hatch/.ssh/id_ed25519`（ubuntu 用户）；旧 Python 站（8848）是回滚点，**不要停它**。

### 推送 GitHub

远端：`git@github.com:jxssz/StockPredictor.git`（origin 已配）。本仓有**专用 deploy key** `/home/hatch/.ssh/id_ed25519_stockpredictor`（GitHub deploy key 一钥只能绑一仓，博客仓用的是另一把，不要混用）。exec 环境 `HOME=/root`，`~/.ssh/config` 的别名**不生效**，必须显式传参：

```bash
cd ~/workspace/stock-predictor-v2
GIT_SSH_COMMAND='ssh -i /home/hatch/.ssh/id_ed25519_stockpredictor -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o "ProxyCommand=python3 /tmp/ssh-proxy-connect.py %h %p"' git push origin HEAD:main
```

## 改代码前必看

- **已踩坑清单**（症状→根因→正解，共十余条，含信号时间造假、闸门按次计数、腾讯日K盘中无今日 bar 等）：[docs/开发文档.md](docs/开发文档.md) 的「已踩坑清单」一节。
- 改选股逻辑 → 先查 [docs/逻辑手册.md](docs/逻辑手册.md) §13 参数速查表确认参数位置与影响，改完同步更新 逻辑手册.md 与站内 `public/logic.html`。
- 改前端静态资源 → 必须同步升 `public/*.html` 里的 `?v=` 版本戳，否则 immutable 缓存会让用户一直看到旧文件（见 开发文档.md 前端结构一节）。
- 新增通道/API/前端面板 → 照 [docs/开发文档.md](docs/开发文档.md) 「新功能开发手册」的三个清单逐项做。
