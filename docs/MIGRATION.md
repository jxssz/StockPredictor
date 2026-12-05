# MIGRATION.md — StockPredictor V2 迁移手册

> 场景：把 stock.jxihub.cn 的 V2 服务从现服务器迁到新服务器（换云厂商、现机到期、扩容等）。
> 部署细节与验证清单在 [DEPLOY.md](DEPLOY.md)，本手册只写迁移特有部分，验证环节引用 DEPLOY 不重复抄。
> 逻辑/账本口径见 [LOGIC.md](LOGIC.md)。

---

## 1. 触发场景与总原则

触发场景（任一）：现服务器到期/下线（如云免费额度到期）、故障不可恢复、需要升配、换区域。

总原则：
1. **账本是唯一不可再生资产**：代码、配置、证书都能重建，只有 `data/ledger.db` + `data/signals.jsonl` 丢了无法恢复（信号 append-only、战绩不可重造）。迁移成败只看账本是否完整过去。
2. **先新后旧**：新服务器先完整跑起来并通过验证，最後才切流量；旧服务器保留到新站稳定运行至少一个交易日後再下线。
3. **停写窗口最小化**：账本写入发生在旧服务器进程里（信号/结算）。切换前要停旧进程写入（停服务），在停写状态下做最终备份，避免迁走的是半截账本。

---

## 2. 迁移清单（迁 / 不迁）

### 2.1 必须迁

| 项 | 现位置 | 说明 |
|---|---|---|
| 代码 | 本地仓库 `~/workspace/stock-predictor-v2/`（server.js、lib/、public/、docs/、test*.mjs、*.md） | 以仓库为准打包，不必从旧服务器往回拉（旧服务器代码可能被热改过——迁移前先 diff 核对，见 §4 第 0 步） |
| **账本数据库** | 旧服务器 `/opt/stock-predictor-v2/data/ledger.db`（+ `-wal`/`-shm` 处理见 §3 坑 1） | 含 signals/settlements/events/klines 四表：信号、结算、事件流水、日K缓存全在里面 |
| **JSONL 备份** | 旧服务器 `/opt/stock-predictor-v2/data/signals.jsonl` | 与 DB 双写的追加备份，一并带走 |
| 运行时缓存 | 同目录 `universe.json`（如存在） | 可再生，带上可省冷启动时间，不带也不算事故 |
| systemd unit | 旧服务器 `/etc/systemd/system/stock-predictor-v2.service` | 模板见 DEPLOY.md §5；照抄到新机 |
| **SCAN_TOKEN** | 旧 unit 的 Environment 里 | **迁移方式**：由操作者在旧机上直接读出并写进新机 unit，全程不经过聊天/文档/日志。也可以在新机重新生成（`openssl rand -hex 24`）——TOKEN 只是内部扫描接口口令，换新更干净，旧值随旧机下线作废 |
| nginx 本站配置 | 旧服务器 `/etc/nginx/sites-enabled/stock.jxihub.cn` | 模板见 DEPLOY.md §6；证书段在新机要重签（见 2.2） |
| SSH 公钥 | Muse 的 `id_ed25519.pub`、用户自己的公钥 | 加到新机 `ubuntu` 用户的 `~/.ssh/authorized_keys`；私钥永不迁移、永不外传 |

### 2.2 不用迁

| 项 | 为什么 |
|---|---|
| Cloudflare 账号/DNS 配置本体 | 在 Cloudflare 账号侧，与服务器无关；迁移只改 A 记录指向（§5） |
| TLS 证书 | 新机上用 Certbot 对同域名重新签发即可（DNS 切过去或用 DNS 验证）；旧证书文件不必搬 |
| Node.js 本体 | 新机按 DEPLOY.md §2 装 Node ≥24 |
| 旧站 Python 代码与服务（/opt/stock-screener） | 那是回滚点，只属于旧机。**注意**：新机上没有 8848 回滚点了——迁移後若要保留回滚能力，需把旧站一并迁过去或接受「回滚 = 切回旧服务器」（§6 据此二选一，迁移前先定） |
| 博客等其他站点 | 不在本手册范围，各走各的迁移 |

---

## 3. 新服务器准备

按 DEPLOY.md §2 的环境要求逐项备齐，并额外确认：

```bash
node --version                 # 必须 v24.x
timedatectl | grep "Time zone" # 必须 Asia/Shanghai（引擎靠本地时间判交易时段）
which curl                     # 必须有（行情 fetch 兜底走 curl）
sudo mkdir -p /opt/stock-predictor-v2 && sudo chown ubuntu:ubuntu /opt/stock-predictor-v2
# nginx 已安装；ubuntu 用户与 sudo 可用；~/.ssh/authorized_keys 已加好操作者公钥
```

---

## 4. 迁移步骤

```bash
# 0) 迁移前核对：旧服务器代码与仓库是否一致（防热改丢失）
#    在旧服务器上对 server.js、lib/*.js 与仓库版本做 diff，有差异先回收进仓库再迁。

# 1) 选停写窗口：优先收盘后（15:05 之后）或周末。盘中迁会丢当日盘中通道信号，禁止。
# 2) 停旧进程写入（旧机）：
sudo systemctl stop stock-predictor-v2
systemctl is-active stock-predictor-v2   # 期望 inactive

# 3) 备份账本（旧机，停写状态下做）：
#    首选 sqlite3 在线备份命令（自动处理 WAL）：
sqlite3 /opt/stock-predictor-v2/data/ledger.db ".backup /tmp/ledger-backup.db"
#    待确认：旧机是否装了 sqlite3 CLI（which sqlite3）。没装时改用文件法：
#    服务已停、进程已退的前提下，把 ledger.db、ledger.db-wal、ledger.db-shm 三件套一起打包，缺一不可。
cp /opt/stock-predictor-v2/data/signals.jsonl /tmp/signals-backup.jsonl

# 4) 打包（旧机或经本地中转）：代码包（DEPLOY.md §3 第 0 步的 tar）+ 上一步的账本备份
#    账本备份单独打包，不要混进代码包，避免日常更新流程误覆盖：
tar czf /tmp/stock-v2-data-backup.tar.gz -C /tmp ledger-backup.db signals-backup.jsonl

# 5) 传输到新机（scp，Muse 环境需带隧道参数，见 DEPLOY.md §1.4）

# 6) 新机恢复：
sudo tar xzf /tmp/stock-v2.tar.gz -C /opt/stock-predictor-v2          # 代码
mkdir -p /opt/stock-predictor-v2/data
cp /tmp/ledger-backup.db /opt/stock-predictor-v2/data/ledger.db      # .backup 产物是单文件库，无需 -wal
cp /tmp/signals-backup.jsonl /opt/stock-predictor-v2/data/signals.jsonl
sudo chown -R ubuntu:ubuntu /opt/stock-predictor-v2
#    若用的是文件法三件套：ledger.db / ledger.db-wal / ledger.db-shm 三个文件同名放回 data/ 即可。

# 7) 写 unit（DEPLOY.md §5 模板，SCAN_TOKEN 按 §2.1 处理）→ daemon-reload → enable --now
# 8) 写 nginx 本站配置（DEPLOY.md §6 模板）→ nginx -t
#    证书：DNS 还没切过来时先用 certbot 的 DNS 验证或等 §5 切完再签 HTTP 验证；签好前 nginx 的 443 段不要启用占位证书路径。
```

---

## 5. DNS / Cloudflare 切换

1. 先把 Cloudflare 里 `stock.jxihub.cn` 的 A 记录 TTL 调低（300s），提前至少一小时（可选但推荐）。
2. 新机本机验证通过（§7 前半）後，把 A 记录改指新服务器公网 IP。
3. 等待传播（以 TTL 为准），期间新旧两台的服务都保持运行：旧机进程已停写（§4 第 2 步）但 nginx 可暂时保留——**注意**：停写後旧机若仍接到流量，页面是旧进程的静态壳/API 已停（进程停了就是 502）。为避免用户撞上 502，推荐顺序是：先切 DNS 再停写做不到（账本会继续写）——正确取舍是**接受分钟级 502 窗口**：停写 → 备份 → 恢复新机 → 切 DNS，全程熟练操作约 5–15 分钟，选在收盘后时段把影响降到最低。
4. 证书：DNS 生效後在新机 `sudo certbot --nginx -d stock.jxihub.cn` 签发并自动写入配置，`sudo nginx -t && sudo systemctl reload nginx`。
5. Cloudflare 侧复核 §6.1 检查项（DEPLOY.md）：Rocket Loader 关闭状态、不要有覆盖静态缓存头的规则。

---

## 6. 回切方案

| 时点 | 回切动作 |
|---|---|
| DNS 未切 | 直接放弃新机，旧机 `sudo systemctl start stock-predictor-v2` 恢复写入，零影响 |
| DNS 已切、新站未产生新信号 | A 记录改回旧机 IP → 旧机 start 服务 → 按 DEPLOY.md §7 验旧站（此时旧站跑的仍是 V2/8848 视旧机配置而定，按现场实际验） |
| DNS 已切、新站已产生新信号/新结算 | **不能简单回切**：新账本比旧账本新，回切 = 丢新信号。正确做法：停新机服务 → 按 §4 第 3 步把新机账本备份 → 覆盖回旧机 data/（这是唯一允许「覆盖账本」的场景，操作前后各留一份备份并记录）→ 旧机 start → 再切 DNS |

回切决策人：用户本人。执行 agent 只负责把状态（新站是否已落新信号）查清并报告，不擅自决定。

---

## 7. 迁移后验证清单

完整执行 [DEPLOY.md](DEPLOY.md) §7 验证清单（第 1–10 项），并追加迁移专项三项：

| # | 命令 | 期望 |
|---|---|---|
| M1 | `curl -s https://stock.jxihub.cn/api/signals \| head -c 500` | 能看到迁移前就存在的历史信号（至少含 2026-12-04 的 2 条 demo 信号 #1 002086、#2 000536——若迁移时账本已增长，以迁移前旧机 `/api/signals` 的条数为准逐条对上） |
| M2 | `curl -s https://stock.jxihub.cn/api/review \| head -c 300` | 统计数字与迁移前旧机同接口输出一致（totalSignals/totalDemo 不变） |
| M3 | 新机 `sudo journalctl -u stock-predictor-v2 -n 30 --no-pager` | 无 SQLite/账本报错；出现 `[engine] ready mode=...` |

迁移前先在旧机跑一遍 `/api/signals` 条数与 `/api/review` 并把输出存档，作为 M1/M2 的对照基准——没有基准就没法证明账本没丢。

---

## 8. 常见坑

1. **WAL 三件套**：账本是 WAL 模式（lib/ledger.js 建库时 `PRAGMA journal_mode = WAL`）。运行中直接 `cp ledger.db` 会漏掉 `-wal` 里未落盘的最新信号/结算。正确姿势只有两个：停服务后用 `sqlite3 .backup`（自动含 WAL 内容），或停服务后三件套一起拷。**服务运行中禁止拷库。**
2. **node:sqlite 版本**：新机 Node <24 时服务直接起不来且日志容易误读成账本损坏——先查 `node --version` 再查库。
3. **时区**：新机默认时区多为 UTC。不设 Asia/Shanghai，引擎会把北京时间 09:15 的开盘判成凌晨、整天 replay，是迁移最常见「没报错但全天不对」的根因。`timedatectl` 与 unit 里的 `TZ=Asia/Shanghai` 双保险都要有。
4. **代理环境差异**：行情拉取是 fetch 直连优先、失败回退 curl（curl 读 `HTTPS_PROXY`）。新机网络环境与旧机不同（有无代理、代理地址）会导致「旧机好好的、新机 quotes=0」。判读：按 DEPLOY.md §10「行情拉不到」行，在新机手动 curl 两个数据源验证连通，再决定是否给 unit 加 `Environment=HTTPS_PROXY=...`。
5. **属主与权限**：解压/拷库后 `data/` 属主必须是 ubuntu（服务以 ubuntu 运行），root 属主的库文件会让服务打开库失败或只读报错。每次恢复后 `chown -R ubuntu:ubuntu /opt/stock-predictor-v2`。
6. **SCAN_TOKEN 断档**：新机用了新 TOKEN 后，任何存有旧 TOKEN 的定时任务/脚本调 `/api/scan` 会 403。迁移后全局搜一遍引用方（cron、其他 agent 的脚本）再下线旧机。
7. **日K缓存不必单独迁**：它在 ledger.db 的 klines 表里，随账本走；若只迁了 signals 而漏了整库，新机冷启动要重拉约 200 只日K（5–9 分钟才出回放信号），不是故障，别误判。
8. **Cloudflare 缓存假象**：切 DNS 后个别地区仍解析到旧 IP 属传播期正常现象，用 `curl --resolve stock.jxihub.cn:443:<新IP> https://stock.jxihub.cn/api/health` 绕过 DNS 直接验新机，不要对着缓存结果反复改配置。
