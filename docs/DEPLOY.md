# DEPLOY.md — StockPredictor V2 部署架构手册

> 适用对象：接手部署/运维的 agent 或工程师。只拿本手册应能独立完成部署、日常更新、验证、回滚与常见排障。
> 事实基准：2026-12-05 实测上线状态。代码口径以仓库 `server.js` / `lib/*.js` 为准；逻辑口径见 [LOGIC.md](LOGIC.md)；换服务器见 [MIGRATION.md](MIGRATION.md)。
> 标记约定：**「待确认」** = 当前无可靠依据、执行前必须现场核实，禁止凭手册假定。

---

## 1. 架构总览

```
用户浏览器
  │  HTTPS
  ▼
Cloudflare（DNS + CDN + TLS 边缘；域名 stock.jxihub.cn）
  │  回源 HTTPS（证书在源站 nginx，由 Certbot 管理）
  ▼
nginx（源站，/etc/nginx/sites-enabled/stock.jxihub.cn）
  │  proxy_pass http://127.0.0.1:8850（SSE 关缓冲）
  ▼
Node 进程 stock-predictor-v2（systemd 守护，监听 127.0.0.1:8850）
  ├─ server.js        HTTP 服务 / 只读 API / SSE 推送 / 静态资源
  ├─ lib/engine.js    信号引擎（三通道 + 情绪闸门 + 候选/预选/梯队）
  ├─ lib/quotes.js    行情层（新浪快照/批量、腾讯日K/分时）
  ├─ lib/ledger.js    append-only 账本（SQLite + JSONL 双写）
  ├─ lib/settle.js    T+1 结算（启动时 + 每 10 分钟）
  ├─ lib/replay.js    回放只读数据层（交易日历/历史日重构/分时降级）
  └─ lib/board.js     板块分类与涨停阈值
        │  出网（fetch 直连优先，失败回退 curl，curl 读 HTTPS_PROXY）
        ▼
  新浪 Market_Center / hq.sinajs.cn、腾讯 web.ifzq.gtimg.cn（全部免费、零 Key）
```

### 1.1 进程与端口地图

| 组件 | 位置 | 端口 | 说明 |
|---|---|---|---|
| V2 Node 服务 | systemd `stock-predictor-v2` | 127.0.0.1:8850 | 只绑本机回环，公网只能经 nginx 访问 |
| 旧站 Python 服务（回滚点） | systemd `stock-screener`，目录 `/opt/stock-screener` | 127.0.0.1:8848 | **保持运行不要停**，回滚靠它 |
| nginx | 系统服务 | 80/443 | 80 仅作跳转/拦截（Certbot 模板），443 终止 TLS |
| 博客等其他站点 | 同机其他 nginx 站点 | — | 与本站无关，改 nginx 时只动 stock 站点文件 |

### 1.2 文件地图（服务器）

| 路径 | 内容 | 备注 |
|---|---|---|
| `/opt/stock-predictor-v2/` | V2 代码根（server.js、lib/、public/、docs/、test*.mjs） | 属主 ubuntu |
| `/opt/stock-predictor-v2/data/ledger.db` | SQLite 账本（signals/settlements/events/klines 四表，WAL 模式） | **永不覆盖、永不删除**，见 §9 |
| `/opt/stock-predictor-v2/data/ledger.db-wal` / `-shm` | WAL 伴随文件（运行中存在属正常） | 备份/迁移时必须与主库成套处理，见 MIGRATION.md |
| `/opt/stock-predictor-v2/data/signals.jsonl` | 信号/结算 JSONL 追加备份（与 DB 双写） | 同上 |
| `/opt/stock-predictor-v2/data/universe.json` | 运行时缓存（如存在） | 可再生，非账本 |
| `/etc/systemd/system/stock-predictor-v2.service` | systemd unit（SCAN_TOKEN 在其中，见 §5） | 权限 644，TOKEN 只在此处 |
| `/etc/nginx/sites-enabled/stock.jxihub.cn` | 本站 nginx 配置 | 修改前先备份 |
| `/root/stock.jxihub.cn.bak-20261205-v1` | 切 V2 前的 nginx 原配置备份（指回 8848） | 回滚参照，见 §8 |
| `/etc/letsencrypt/live/stock.jxihub.cn/` | TLS 证书（Certbot 管理） | 不要手动改 |

### 1.3 服务器事实（2026-12-05 实测）

| 项 | 值 |
|---|---|
| 云厂商/区域 | AWS EC2，ap-southeast-2（悉尼） |
| 公网 IP | 32.237.90.207 |
| 系统 | Ubuntu 24.04，时区 Asia/Shanghai |
| Node | v24.22.3（`/usr/bin/node`） |
| 运行用户 | ubuntu（有 sudo） |
| 域名 | stock.jxihub.cn（Cloudflare 代理开启） |

### 1.4 SSH 接入（给 Muse 环境内的操作者）

- 用户 `ubuntu`，Muse 的 `id_ed25519` 公钥已在服务器 `~/.ssh/authorized_keys`（私钥内容严禁写入任何文档/日志）。
- Muse 的 VM 出网经 egress 代理，SSH 直连不通，必须经 `HTTPS_PROXY` 做 HTTP CONNECT 隧道：

```bash
# /tmp/ssh-proxy-connect.py：读 HTTPS_PROXY，向代理发 CONNECT 后把流量桥给 ssh
# （脚本全文在 Muse 环境的既有部署记录中；核心：解析 HTTPS_PROXY → CONNECT host:22 → select 双向转发 stdin/stdout 与 socket）
ssh -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new \
    -o ProxyCommand="python3 /tmp/ssh-proxy-connect.py %h %p" \
    -i /home/hatch/.ssh/id_ed25519 ubuntu@32.237.90.207
scp 同理加相同的 -o 参数。
```

- 人类操作者用自己的密钥从本地直连即可，不需要隧道。
- 判读：`Permission denied (publickey)` 多半是没带 `IdentitiesOnly=yes` 或用错私钥；隧道脚本报错先查 `HTTPS_PROXY` 环境变量是否存在。

---

## 2. 环境要求

| 要求 | 说明 |
|---|---|
| Node.js ≥ 24 | 代码用 `node:sqlite`（`DatabaseSync`），低于 24 直接启动失败 |
| 操作系统时区 | 必须 `Asia/Shanghai`：引擎用本地时间判断交易时段（09:15–15:05）与日期，时区错 = 模式判定全错。检查：`timedatectl` 应显示 `Time zone: Asia/Shanghai` |
| 出网能力 | 进程需能访问 `vip.stock.finance.sina.com.cn`、`hq.sinajs.cn`、`web.ifzq.gtimg.cn`；fetch 直连失败会自动回退子进程 `curl`（curl 读 `HTTPS_PROXY`），故服务器上 `curl` 必须存在 |
| 磁盘 | 代码 <10MB；`data/` 随日K缓存增长（本地实测约 2.6MB 起步），预留 ≥1GB |
| 内存 | 全市场快照约 5600 只行情驻内存，实测进程 RSS 百 MB 量级，≥1GB 可用内存即可 |

---

## 3. 首次部署（逐步命令）

> 前提：新服务器已满足 §2，且 §1.4 的 SSH 可达。以下命令中 `<...>` 为占位符。

```bash
# 0) 本地（代码所在机）打包：排除 WAL 的 -shm（易变且可再生），db 与 -wal 必须带上
cd ~/workspace/stock-predictor-v2
tar czf /tmp/stock-v2.tar.gz --exclude="data/ledger.db-shm" .

# 1) 传到服务器
scp <SSH_OPTS> /tmp/stock-v2.tar.gz ubuntu@32.237.90.207:/tmp/stock-v2.tar.gz

# 2) 服务器上解压
sudo mkdir -p /opt/stock-predictor-v2
sudo tar xzf /tmp/stock-v2.tar.gz -C /opt/stock-predictor-v2
sudo chown -R ubuntu:ubuntu /opt/stock-predictor-v2

# 3) 生成 SCAN_TOKEN 并写 unit（见 §5 模板；TOKEN 只写进 unit，不写进任何文档）
TOKEN=$(openssl rand -hex 24)
# 把模板里的 <SCAN_TOKEN> 替换为 $TOKEN 后写入 /etc/systemd/system/stock-predictor-v2.service

# 4) 启动
sudo systemctl daemon-reload
sudo systemctl enable --now stock-predictor-v2
systemctl is-active stock-predictor-v2        # 期望：active

# 5) 本机验证（先于切流量）
curl -s http://127.0.0.1:8850/api/health      # 期望见 §7
```

首次部署若不带 `data/`：服务会自动建空账本并在回放模式生成演示信号，属于正常冷启动；**但已上线环境永远连 data/ 一起带**（账本是生产数据）。

nginx 与流量切换见 §6，完成後执行 §7 验证清单。

---

## 4. 日常更新部署（逐步命令）

日常改代码后的标准流程（已上线环境的唯一正确姿势）：

```bash
# 1) 本地先过自检（三套，缺一不可）
cd ~/workspace/stock-predictor-v2
node test.mjs     # 铁律回归：板块/涨停价/结算/append-only/集成，期望 ALL TESTS PASSED (31)
node test2.mjs    # SPEC2：首屏直出/回放接口，期望 11 组全过（重网络环节偶发超时可重跑，无断言失败为准）
node test3.mjs    # 竞价口径对齐：期望 17 项全过

# 2) 打包并上传（同 §3 第 0–1 步）

# 3) 服务器上：先备份现行代码（不含 data/），再覆盖
sudo tar czf /root/stock-v2-code-bak-$(date +%Y%m%d%H%M).tar.gz -C /opt stock-predictor-v2 --exclude=stock-predictor-v2/data
sudo tar xzf /tmp/stock-v2.tar.gz -C /opt/stock-predictor-v2
sudo chown -R ubuntu:ubuntu /opt/stock-predictor-v2
```

> ⚠️ 覆盖时注意：压缩包里的 `data/` 是本地账本，**不得**覆盖服务器账本。安全做法：解压到临时目录後只同步代码文件（server.js、lib/、public/、docs/、test*.mjs），或解压前先把服务器 `data/` 移出、解压後移回。二选一并在操作记录里写明用的哪种。

```bash
# 4) 重启并验证
sudo systemctl restart stock-predictor-v2
curl -s http://127.0.0.1:8850/api/health
# 5) 公网验证：执行 §7 清单第 5–9 项
```

---

## 5. systemd unit 全文模板

路径：`/etc/systemd/system/stock-predictor-v2.service`

```ini
[Unit]
Description=Stock Predictor V2
After=network.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/opt/stock-predictor-v2
Environment=PORT=8850
Environment=TZ=Asia/Shanghai
Environment=SCAN_TOKEN=<SCAN_TOKEN>
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

说明：
- `SCAN_TOKEN`：`openssl rand -hex 24` 生成，只存放在此 unit 的 Environment 里；用途是 `POST /api/scan` 的 `x-token` 头校验（server.js 读取同名环境变量）。**任何文档、聊天、日志不得出现其明文值。**
- 可选环境变量（代码支持、当前未设置）：`DATA_DIR`（账本目录，默认 `<代码根>/data`）。
- 改 unit 後必须 `sudo systemctl daemon-reload` 再 restart。

---

## 6. nginx 配置模板

路径：`/etc/nginx/sites-enabled/stock.jxihub.cn`（证书段由 Certbot 维护，不要手改证书路径）

```nginx
server {
    server_name stock.jxihub.cn;

    location / {
        proxy_pass http://127.0.0.1:8850;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        # ↓ SSE 必需：关缓冲/缓存，否则 /api/stream 事件会被攒住不下发
        proxy_buffering off;
        proxy_cache off;
        proxy_set_header Connection "";
        chunked_transfer_encoding off;
    }

    listen 443 ssl; # managed by Certbot
    ssl_certificate /etc/letsencrypt/live/stock.jxihub.cn/fullchain.pem; # managed by Certbot
    ssl_certificate_key /etc/letsencrypt/live/stock.jxihub.cn/privkey.pem; # managed by Certbot
    include /etc/letsencrypt/options-ssl-nginx.conf; # managed by Certbot
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem; # managed by Certbot
}
```

切换/修改流程：

```bash
sudo cp /etc/nginx/sites-enabled/stock.jxihub.cn /root/stock.jxihub.cn.bak-$(date +%Y%m%d%H%M)
# 编辑後：
sudo nginx -t && sudo systemctl reload nginx
```

**待确认**：服务器现行文件与本模板逐行一致性（2026-12-05 切换时以 sed 在原文件上改出 proxy_pass 与缓冲项，模板是按当时状态整理的；改动前先 `cat` 现行文件核对）。

### 6.1 Cloudflare 侧检查项

- DNS：`stock.jxihub.cn` A 记录指向 32.237.90.207，代理（橙云）开启。
- **Rocket Loader**：必须对本站关闭（或至少排除 `/app.js`、`/replay.js`）。它会改写脚本加载方式，可能破坏 SSE 客户端与 boot 内嵌数据的执行顺序。**待确认**：2026-12-05 上线时未在 CF 控制台逐项复核当前状态；页面若出现「首屏有骨架但数据不刷新/脚本行为异常」，先查这一项（CF 控制台 → 域名 → Speed → Optimization → Rocket Loader）。
- 缓存：源站对带 `?v=` 的静态资源回 `Cache-Control: public, max-age=31536000, immutable`，HTML 回 `no-store`；CF 侧不要加覆盖这两条的 Page Rule / Cache Rule。

---

## 7. 验证清单（逐项命令 + 期望输出）

> 铁律：**健康判断只看 API，不看 HTML**。首页是 JS 渲染 + boot 内嵌，抓 HTML 判断死活曾在旧站误判过。

| # | 命令 | 期望 |
|---|---|---|
| 1 | `systemctl is-active stock-predictor-v2` | `active` |
| 2 | `curl -s http://127.0.0.1:8850/api/health`（服务器本机） | `{"ok":true,"mode":"replay"\|"live","dataDate":"<最近交易日>","quotes":<约5600>,"ts":...}`；非交易时段 mode=replay，周一至周五 09:15–15:05 应为 live |
| 3 | `sudo journalctl -u stock-predictor-v2 -n 30 --no-pager` | 有 `StockPredictor V2 listening on http://127.0.0.1:8850` 与 `[engine] snapshot 5xxx quotes in ...ms mode=...`，无 `init failed` 反复刷屏 |
| 4 | `curl -s http://127.0.0.1:8850/api/signals \| head -c 300` | JSON `{"items":[...]}`，能看到账本信号（回放期至少有 demo 信号或空数组但结构正确） |
| 5 | `curl -s https://stock.jxihub.cn/api/health`（公网） | 同 #2（证明 CF→nginx→Node 全链路通） |
| 6 | `curl -s -o /dev/null -w "%{http_code}\n" https://stock.jxihub.cn/` | `200` |
| 7 | `curl -s -N -m 6 https://stock.jxihub.cn/api/stream \| head -c 300` | 立即收到 `event: snapshot` 及含 `signals` 的 JSON（6 秒是 curl 自限超时，被断开正常） |
| 8 | `curl -s https://stock.jxihub.cn/api/lists` | `404`（旧站 API 已下线；若返回 200 说明流量还在旧站，切换未生效） |
| 9 | `curl -s https://stock.jxihub.cn/api/review \| head -c 200` | JSON，含 `live`/`demo`/`byChannel` 等统计字段 |
| 10 | 浏览器打开 https://stock.jxihub.cn/ | 顶栏有指数与情绪、信号/候选/梯队三区有内容；交易时段顶栏延迟 <10s 不变黄 |
| 11 | （首个交易日专项）周一 09:25 後 `curl -s "https://stock.jxihub.cn/api/signals?date=<当日>"` | 竞价通道信号按新口径出现（reason 含「昨涨停/昨断板」），或当日确无达标票时为空——结合 journal 中引擎日志判读，不得只凭空断言故障 |

---

## 8. 回滚步骤

回滚目标：流量切回旧站（8848），V2 进程与账本原样保留，不受影响。

```bash
# 方式 A：改现行配置（推荐，可控）
sudo cp /etc/nginx/sites-enabled/stock.jxihub.cn /root/stock.jxihub.cn.bak-rollback-$(date +%Y%m%d%H%M)
sudo sed -i 's/proxy_pass http:\/\/127.0.0.1:8850;/proxy_pass http:\/\/127.0.0.1:8848;/' /etc/nginx/sites-enabled/stock.jxihub.cn
sudo nginx -t && sudo systemctl reload nginx

# 方式 B：整文件恢复切 V2 前的备份
sudo cp /root/stock.jxihub.cn.bak-20261205-v1 /etc/nginx/sites-enabled/stock.jxihub.cn
sudo nginx -t && sudo systemctl reload nginx
```

回滚後验证：`curl -s https://stock.jxihub.cn/api/lists` 应恢复 200（旧站 API），且 `systemctl is-active stock-screener` 为 `active`。
再切回 V2：把 proxy_pass 改回 8850 并 reload，按 §7 复验。
注意：回滚期间 V2 引擎仍在跑、账本仍在记（其信号与结算不受流量切换影响）；不要为了回滚去停 `stock-predictor-v2` 或动 `data/`。

---

## 9. 安全注意事项

1. **GET 全只读**：代码里所有 GET 接口不改状态；唯一的改状态入口是 `POST /api/scan` 且必须带 `x-token: <SCAN_TOKEN>`。任何新增接口必须守此规矩（server.js 顶部注释为铁律原文）。
2. **没有删除路径**：DELETE/PUT/PATCH 一律 405；账本表有触发器禁止 UPDATE/DELETE。排障时不许绕过触发器去改账本——账本错了只能在文档/日志里注记，不能改数据。
3. **data/ 是生产数据**：部署、迁移、排障全程禁止覆盖/删除服务器 `/opt/stock-predictor-v2/data/`。本地打包带 data/ 是为了迁移连续性，覆盖线上前必须按 §4 的⚠️处理。
4. **SCAN_TOKEN 与私钥**：只存 unit / 只存本机 `~/.ssh`，不进 git、不进文档、不进聊天记录。怀疑泄露：换 TOKEN 只需改 unit + daemon-reload + restart。
5. **服务只绑 127.0.0.1**：server.js `listen(PORT, '127.0.0.1')`，不要改成 0.0.0.0 裸奔公网（绕过 nginx/CF 后所有只读 API 与账本数据将直接暴露）。
6. **安全响应头**由 server.js 统一发出（HSTS、nosniff、Referrer-Policy、frame-ancestors 'self'、X-Frame-Options SAMEORIGIN）；改 server.js 时不要丢。

---

## 10. 故障排查表

| 症状 | 定位命令 | 判读与处理 |
|---|---|---|
| 服务起不来 / 反复重启 | `systemctl status stock-predictor-v2`；`sudo journalctl -u stock-predictor-v2 -n 50 --no-pager` | 日志若报 `node:sqlite` 相关错误 → Node 版本 <24（`node --version` 核对，必须 /usr/bin/node v24.x）；报 `EADDRINUSE` → 8850 被占（`ss -tlnp \| grep 8850`）；报账本/SQLite 错误 → 查 `data/` 属主是否为 ubuntu、磁盘是否满（`df -h`） |
| 公网 502， 本机 health 正常 | `sudo nginx -t`；`curl -s http://127.0.0.1:8850/api/health`；`grep proxy_pass /etc/nginx/sites-enabled/stock.jxihub.cn` | proxy_pass 是否指 8850；nginx 是否 reload 过；CF 502 再查源站 443 与证书（`curl -vk https://127.0.0.1/ -H 'Host: stock.jxihub.cn'` 在服务器上执行） |
| 页面打开但数据不刷新 / SSE 不推 | `curl -s -N -m 6 https://stock.jxihub.cn/api/stream` | 本机直连 8850 的 /api/stream 正常而公网不推 → nginx 缓冲项被改掉（核对 §6 四行）或 CF Rocket Loader 在改写脚本（§6.1）；两者都正常 → 浏览器端 EventSource 被代理软件拦截，换网络复测 |
| 行情拉不到（quotes=0 或快照日志不出现） | `sudo journalctl -u stock-predictor-v2 -n 50`；服务器上手动 `curl -s -m 15 "https://hq.sinajs.cn/list=s_sh000001" -H "Referer: https://finance.sina.com.cn"` 与 `curl -s -m 15 "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=sh600519,day,2026-12-01,2026-12-05,10,qfq"` | 代码是 fetch 直连优先、失败回退 curl（读 HTTPS_PROXY）；直连与 curl 一条通即可用。全不通 → 查服务器出网/DNS/代理环境变量；新浪返回空/403 → 多为缺 Referer 或被限频，等 10–30 分钟再看，勿狂刷 |
| 顶栏延迟高（>10s 变黄） | 看 `/api/health` 的 mode 与 journal 里 snapshot 耗时行 | replay 模式 delaySec 恒为 null（页面显示「回放模式（非实时）」属正常）；live 模式延迟高 → 订阅行情（5s 周期）拉取慢，按上一行查数据源连通性；全市场快照约 6s/轮、60s 一轮属设计值 |
| 账本异常（信号数不对/结算不出现） | 服务器本机 `curl -s http://127.0.0.1:8850/api/signals`；`curl -s http://127.0.0.1:8850/api/review`；只读查库 `sqlite3 "file:/opt/stock-predictor-v2/data/ledger.db?mode=ro" "SELECT count(*) FROM signals;"`（需 sqlite3 CLI，**待确认**服务器是否已装；没装就只用 API 判读，严禁用任何写方式打开库） | 结算只在「信号日之後已有日K」时发生：周末/节假日无新K线，未结算属正常；同日同票同通道重复发信号会被 UNIQUE 约束忽略（设计行为）；**严禁**手工 UPDATE/DELETE 修正——触发器会拒绝，真数据问题按 §9.2 注记处理 |
| 回放页日期为空/选日 400 | `curl -s https://stock.jxihub.cn/api/replay/dates` | 交易日历以账本里茅台（600519）日K缓存为基准；缓存被清或拉取失败时 dates 为空、校验退化。先触发一次首页访问等引擎 init 完成，再查 `klines` 表 600519 的最大日期 |
| 冷启动後很久没信号 | `sudo journalctl -u stock-predictor-v2 -f` 看引擎进度 | 冷缓存首跑要逐只拉约 200 只日K，实测 5–9 分钟才出回放信号（首页/梯队/候选先行可用）；热启动数秒。超过 15 分钟仍无 → 按「行情拉不到」行排查腾讯日K |
