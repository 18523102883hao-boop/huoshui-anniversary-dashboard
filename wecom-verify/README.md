# 企微 OAuth 第 3 步真机验收最小服务（wecom-verify）

用途：在 `28water.cn` 上挂一个**最小、只读、隔离**的验收页，验证企业微信网页授权（`snsapi_base`）在修正 state 规格后的真机行为：
首次成功并映射到预绑定隔离测试账号、过期拒绝、重放拒绝、Cookie 不一致拒绝、陌生账号拒绝且不自动建号。

边界：**不是**完整经营中枢部署，不含任何业务页面、数据库、真实客户数据；单进程、仅 Python 3 标准库、仅监听 `127.0.0.1`，
由 `28water.cn` 现有 nginx HTTPS 反代到 `/wecom-verify/`。

---

## 1. 文件清单

| 文件 | 说明 |
|---|---|
| `server.py` | 最小服务本体（Python 3.9+ 标准库，零外部依赖；`--check-config` 可校验 env） |
| `mock_wecom.py` | 本机回环模拟企微端点（gettoken / getuserinfo / authorize），**仅测试与本地演练**，不部署到服务器亦可 |
| `test_wecom_verify.py` | 回环 unittest 测试套件（30 项，随机本地端口） |
| `deploy/wecom-verify.service` | systemd 单元（低权限用户、只读文件系统、仅回环） |
| `deploy/nginx-wecom-verify.conf` | 28water.cn HTTPS server 块内 nginx location 片段（`access_log off`） |
| `deploy/wecom-verify.env.example` | 服务器 env 文件模板（只放服务器 600 文件，不填真实值进仓库） |
| `deploy/healthcheck.sh` | 健康检查（healthz + `/start` 302 + landing 200，不输出 state/code） |
| `deploy/package.sh` | 构建最小部署包到 `.release/wecom-verify-deploy.tar.gz`（不含测试与 mock） |

---

## 2. 路由

| 方法与路径 | 行为 |
|---|---|
| `GET /wecom-verify/`（或 `/wecom-verify`） | 极简验收落地页，只有一个“开始企微授权验收”链接 |
| `GET /wecom-verify/start` | 生成 state → 下发 state Cookie → `302` 到企微授权 URL（`appid=WECOM_CORP_ID`、`redirect_uri=WECOM_OAUTH_REDIRECT_URI`、`response_type=code`、`scope=snsapi_base`、`state`、`#wechat_redirect`） |
| `GET /wecom-verify/callback` | 校验 query state 与 Cookie state 一致、格式、签名、TTL、一次性防重放；通过后用 `code` **直连**企微 `auth/getuserinfo` 换成员身份；只放行预绑定映射内的测试员工 |
| `GET /wecom-verify/healthz` | 部署健康检查 JSON：`status/service/mode/state_ttl_seconds/mapped_test_accounts`（不含任何密钥、映射或 state） |

非 GET 方法返回 `405`（`Allow: GET, HEAD`），未知路径 `404`。所有响应 `Cache-Control: no-store`、`Referrer-Policy: no-referrer`，
HTML 页带 `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`。

---

## 3. 安全设计与验收口径

- **state 规格**（沿用基线 commit `707c95d` 的 `issueState/verifyState` 设计）：108 位小写十六进制，无点号，
  仅 `[0-9a-f]`、108 字节 `<= 128` 字节 = `32 位随机 nonce + 12 位毫秒过期时间(hex) + 64 位 HMAC-SHA256`，
  HMAC 输入域 `wecom_state:v2:<nonce>:<exp_hex>`。签名密钥优先取 `WECOM_STATE_SECRET`，否则由
  `WECOM_REPORT_APP_SECRET` 经独立域派生（不直接把 app secret 当 state 密钥）。
- **Cookie**：`wv_state`，`Path=/wecom-verify; HttpOnly; SameSite=Lax; Max-Age=<TTL>`；
  生产（非测试模式）始终 `Secure`，测试模式按 `X-Forwarded-Proto: https` 判定。回调无论成功失败都会清除该 Cookie。
- **一次性与重放**：仅在签名、TTL、Cookie 绑定全部通过后消费 nonce（加锁原子判定）；失败校验不消耗 state；
  已用 nonce 内存记录并按过期时间清理。单进程多线程，无持久化。
- **直连企微**：`urllib` 使用 `ProxyHandler({})` 绕过系统/环境变量代理，禁用重定向；`access_token` 仅驻留内存、
  提前 300 秒刷新、遇 `40014/42001` 清缓存重试一次；**不打印** token、URL 查询串、原始异常。
- **账号映射**：只有 `getuserinfo` 返回的成员 `userid` 命中 `WECOM_TEST_USER_MAP` / `WECOM_TEST_USER_IDS` 预绑定映射才成功；
  未映射成员 → `陌生账号拒绝`（2001），仅返回 `openid` 的外部联系人 → `陌生账号拒绝`（2002）；
  服务没有任何建号/写库逻辑，不会自动创建账号，不写任何真实客户数据。
- **隐私**：结果页与日志只出现测试结论、数值错误码、映射别名；绝不出现 `code`、`state` 原文、`UserId`、`access_token`、
  app secret 或任何密钥。nginx 片段对该 location `access_log off`，避免回调查询串写入 nginx 日志。
- **不信任 Host**：授权 URL 的 `redirect_uri` 只取配置的 `WECOM_OAUTH_REDIRECT_URI`，不读 `Host` / `X-Forwarded-Host`。

### 结果页数值错误码

| 错误码 | 结论 | 说明 |
|---|---|---|
| `0` | 登录成功 | 已映射到预绑定隔离测试账号（页面显示别名） |
| `1001` | 登录失败：缺少 state 或 Cookie | query state 或 Cookie 缺失 |
| `1002` | 登录失败：Cookie 与 state 不一致 | CSRF 防护拒绝 |
| `1003` | 登录失败：state 不合规 | 非 `[0-9a-f]{108}` / 超过 128 字节（含旧版含点号格式） |
| `1004` | 登录失败：state 签名无效 | 篡改或未签发 state |
| `1005` | 过期拒绝 | 超过 `STATE_TTL_SECONDS` |
| `1006` | 重放拒绝 | 同一 state 二次使用 |
| `1007` | 登录失败：缺少授权 code | 未调用企微接口 |
| `2001` | 陌生账号拒绝 | 成员 UserId 不在隔离测试员工映射内；未建号 |
| `2002` | 陌生账号拒绝 | 未返回企业成员身份（如外部联系人 openid）；未建号 |
| `3001` | 登录失败：获取企微凭证失败 | 附企微数值 `errcode`（如 40013） |
| `3002` | 登录失败：企微用户信息接口返回错误 | 附企微数值 `errcode`（如 40029） |
| `3003` | 登录失败：企微接口不可达 | 网络/响应异常（含出口 IP 不在可信 IP 时可能返回的 60020 会走 3001/3002） |

HTTP 状态：成功 `200`；state/Cookie/code 拒绝 `400`；陌生账号拒绝 `403`；企微接口失败 `502`。

---

## 4. 本地回环测试（模拟企微端点）

要求：Python 3.9+（本机 `/usr/bin/python3` 3.9.6），零第三方依赖，无需 node。

```bash
cd <repo 根目录>
/usr/bin/python3 -m unittest discover -s wecom-verify -p 'test_*.py' -v
```

原始结果：`Ran 30 tests in ~2.5s` → `OK`。覆盖：
首次成功并映射测试账号、同 state 重放拒绝（1006）、过期拒绝（短 TTL=1，1005）、Cookie 不一致/缺失（1002/1001）、
陌生账号与外部联系人拒绝且不建号（2001/2002）、state 仅字母数字且 ≤128 字节（108 位 hex、无点号、旧格式/超长/非字母数字拒绝）、
并发重放仅一次成功、签名/过期/篡改、token 42001 自动刷新一次、企微 errcode 数值透传（40029/40013）、上游不可达（3003）、
日志与页面不泄露敏感值、健康检查/路由/方法限制/生产 HTTPS 契约/Cookie Secure、CLI `--check-config` 与子进程启动冒烟。

### 本地手工演练（mock 企微端点）

```bash
# 终端 1：启动模拟企微端点（回环 8782）
MOCK_CORP_ID=ww_test_corp MOCK_APP_SECRET=test-secret \
  /usr/bin/python3 wecom-verify/mock_wecom.py --port 8782

# 终端 2：以测试模式启动验收服务（回环 8781）
WECOM_VERIFY_TEST_MODE=1 \
WECOM_CORP_ID=ww_test_corp WECOM_REPORT_AGENT_ID=1000017 \
WECOM_REPORT_APP_SECRET=test-secret \
WECOM_OAUTH_REDIRECT_URI=http://127.0.0.1:8781/wecom-verify/callback \
WECOM_TEST_USER_MAP=test-user-known=test-account-A1 \
WECOM_API_BASE=http://127.0.0.1:8782 \
WECOM_AUTHORIZE_URL=http://127.0.0.1:8782/connect/oauth2/authorize \
PORT=8781 STATE_TTL_SECONDS=300 \
  /usr/bin/python3 wecom-verify/server.py
```

浏览器打开 `http://127.0.0.1:8781/wecom-verify/` → 开始 → 模拟授权页默认回跳 `known`（登录成功）。
在模拟授权 URL 后追加 `&mock_user=stranger` / `&mock_user=external` / `&mock_user=api_error` 可分别演练陌生拒绝（2001）、
外部联系人拒绝（2002）、企微 errcode 40029（3002）。测试模式仅允许回环 HTTP 端点，**生产服务器禁止设置 `WECOM_VERIFY_TEST_MODE`**。

---

## 5. 部署到 28water.cn（最小验收页，不是完整经营中枢）

> 本节只给步骤与模板；当前本地交付**未部署**到任何服务器、未改生产配置/线上库、未 push。由浩哥或管理员在服务器执行。

### 5.1 部署前置（必须先确认）

1. `28water.cn` 的域名解析、HTTPS 证书、nginx 托管方已确认，且有管理员可执行部署/ reload nginx。
2. **服务器出站 IP 必须等于企微企业可信 IP `43.161.232.24`（已通过探针验证的腾讯云出口）或被其覆盖**：
   本服务的 `gettoken`/`getuserinfo` 需直连 `qyapi.weixin.qq.com`；若 28water.cn 所在主机出口 IP 不同，企微会返回
   数值错误码（可能为 60020 等），需管理员把该服务器出站 IP 加入企业可信 IP，或把本服务部署在出口为 `43.161.232.24` 的同一台主机。
3. 企微后台：AgentId `1000017` 已启用、可信域名 `28water.cn` 已生效（探针 5/5 已确认）、隔离测试员工的
   UserId 已知且该员工在应用可见范围内。
4. 已将隔离测试员工的企微 UserId 与合成别名写入**服务器本地** env 文件（不进聊天/仓库/文档/命令历史）。
5. 需要 Linux + systemd + nginx；若是面板/容器托管，需提供等价的“仅反代到 127.0.0.1 端口 + 持久守护 + 600 env”方案。

### 5.2 构建并上传部署包（在本地或构建机）

```bash
bash wecom-verify/deploy/package.sh
# 产出：wecom-verify/.release/wecom-verify-deploy.tar.gz（仅 server.py、README、deploy 模板）
scp wecom-verify/.release/wecom-verify-deploy.tar.gz <管理员用户>@28water.cn:/tmp/
```

### 5.3 服务器安装（SSH 到 28water.cn，按顺序）

```bash
# 1) 专用低权限用户（仅一次）
sudo useradd --system --no-create-home --shell /usr/sbin/nologin wecom-verify

# 2) 解包到 /opt/wecom-verify（只读代码，root 所有）
sudo tar -xzf /tmp/wecom-verify-deploy.tar.gz -C /opt
sudo chown -R root:root /opt/wecom-verify
sudo chmod -R go-w /opt/wecom-verify
sudo chmod 755 /opt/wecom-verify/deploy/healthcheck.sh

# 3) 准备 600 权限环境变量文件（只在这里填写真实值；不要 cat/echo 到终端日志或聊天）
sudo install -d -m 700 /etc/wecom-verify
sudo install -m 600 -o root -g root /opt/wecom-verify/deploy/wecom-verify.env.example /etc/wecom-verify/wecom-verify.env
sudoedit /etc/wecom-verify/wecom-verify.env   # 按模板填写：CORP_ID / APP_SECRET / REDIRECT_URI / 测试员工映射 / PORT / STATE_TTL_SECONDS
sudo chmod 600 /etc/wecom-verify/wecom-verify.env
sudo ls -l /etc/wecom-verify/wecom-verify.env   # 确认 -rw------- root root（只看权限，不看内容）

# 4) 安装并启动 systemd 服务
sudo install -m 644 /opt/wecom-verify/deploy/wecom-verify.service /etc/systemd/system/wecom-verify.service
sudo systemctl daemon-reload
sudo systemctl enable --now wecom-verify
sudo systemctl status wecom-verify --no-pager
sudo journalctl -u wecom-verify -n 20 --no-pager   # 期望看到 event=start bind=127.0.0.1 port=8781 mode=live ...

# 5) 本机回环健康检查（只输出状态码/健康 JSON）
PORT=8781 bash /opt/wecom-verify/deploy/healthcheck.sh
```

配置错误时服务以退出码 2 结束，`journalctl -u wecom-verify` 只会显示 `config_error: <字段名/原因>`（不打印任何值）；
按提示修 env 后 `sudo systemctl restart wecom-verify`。

### 5.4 nginx 配置（仅 HTTPS 443 server 块）

1. 先备份现有 28water.cn 配置：`sudo cp -a <28water.cn 配置文件> /root/nginx-28water.cn.bak-$(date +%Y%m%d%H%M)`。
2. 将 `deploy/nginx-wecom-verify.conf` 中的 `location = /wecom-verify`、`location ^~ /wecom-verify/` 两段
   放入 **监听 443 的 `server_name 28water.cn`** 的 `server { }` 内；确认 80 端口已有 301 跳转到 HTTPS（没有则加模板底部注释段）。
   - 环境变量 `PORT` 若改了，同步改 `proxy_pass http://127.0.0.1:<PORT>;`。
   - `proxy_pass` 末尾不要加斜杠，保留 `/wecom-verify/...` 路径。
   - 片段已包含 `X-Forwarded-Proto https`、`access_log off`、仅允许 GET。
3. 校验并热加载：`sudo nginx -t && sudo systemctl reload nginx`。

### 5.5 公网验收（部署后）

```bash
# 只输出健康 JSON 与 302/200 布尔结果，不打印 Location/state
bash /opt/wecom-verify/deploy/healthcheck.sh https://28water.cn/wecom-verify

# 确认 HTTP 自动跳 HTTPS（期望 301）
curl -sS -o /dev/null -w '%{http_code}\n' --noproxy '*' http://28water.cn/wecom-verify/

# 确认仅监听回环（不应出现 0.0.0.0/公网监听）
ss -ltnp | grep 8781   # 期望 127.0.0.1:8781
```

`healthcheck.sh` 第 2 步会访问 `/start`（会签发一个 state 并下发 Cookie，但脚本不输出其内容）；server 日志只有 `event=start`。
如需人工核对 `Set-Cookie` 属性，只检查是否含 `Secure; HttpOnly; SameSite=Lax; Path=/wecom-verify`，**不要把 `Location` 或 Cookie 原文贴到聊天/文档**。

---

## 6. 第 3 步真机验收清单（隔离测试员工）

前置：部署完成且公网 healthcheck 通过；`/etc/wecom-verify/wecom-verify.env` 中已绑定隔离测试员工映射
（如 `WECOM_TEST_USER_MAP=<测试员工UserId>=test-account-A1`）；服务器日志可看（`sudo journalctl -u wecom-verify -f`）。
只记录布尔值/数值错误码，不记 code、state、UserId、Token，不截含敏感信息的页面。

| # | 场景 | 操作 | 通过判定 |
|---|---|---|---|
| 1 | 首次成功 | 隔离测试员工在**手机企微内**打开 `https://28water.cn/wecom-verify/` → 点“开始企微授权验收” | 结果页显示“登录成功 / 错误码 0 / 映射测试账号 test-account-A1”；日志 `result=ok result_code=0` |
| 2 | 再次登录 | 重新打开落地页再次点击开始 | 再次“登录成功”（新 state 生效，旧 state 不可复用） |
| 3 | 陌生账号拒绝 | 用管理员指定的未映射测试账号（非真实客户）打开同一入口 | 结果页“陌生账号拒绝 / 错误码 2001”（外部联系人为 2002）；不显示测试账号别名；日志 `result=unknown_account`；无自动建号 |
| 4 | 过期拒绝 | 临时把 `STATE_TTL_SECONDS` 调短（如 30/1）并重启服务；开始授权后在授权/回跳前等待超过 TTL 再完成 | 结果页“过期拒绝 / 错误码 1005”；日志 `result=state_expired`。若企微静默回跳过快无法制造延迟，以回环测试 `test_expired_state_rejected` 为准并记“不适用” |
| 5 | 重放拒绝 | 成功回跳后，再次打开历史里的回调 URL（或回环测试重复同一 state+Cookie） | 真机因 Cookie 已在回调时清除，通常为“1001 缺少 state 或 Cookie”，若仍带旧 Cookie 则为“1006 重放拒绝”；两者均为安全拒绝。1006 已由回环测试确定性验证 |
| 6 | Cookie 缺失/不一致 | 无痕窗口直接打开回调 URL（无 Cookie） | 结果页“1001”；日志 `result=state_missing` |
| 7 | 日志与隐私复核 | `sudo journalctl -u wecom-verify --no-pager \| tail -n 50`；确认 nginx 该 location 无 access log | 日志仅 `event/result/result_code/wecom_errcode/status` 等脱敏字段，无 code/state/UserId/token/secret；结果页无这些原文 |

测完恢复 `STATE_TTL_SECONDS=300` 并 `sudo systemctl restart wecom-verify`（若已结束验收，按第 7 节停用）。

---

## 7. 回滚 / 停用

无数据库迁移、无业务表、无生产配置改动，回滚只涉及本服务进程、文件与 nginx 两段 location：

```bash
# 1) 停服务并取消开机启动
sudo systemctl disable --now wecom-verify

# 2) 移除 nginx 片段（恢复备份或手工删掉两个 location）后校验并重载
sudo cp -a /root/nginx-28water.cn.bak-<时间戳> <28water.cn 配置文件>   # 或手工删除 location
sudo nginx -t && sudo systemctl reload nginx
# 确认已下线（期望 404 或由主站处理，不再返回 healthz JSON）
curl -sS -o /dev/null -w '%{http_code}\n' --noproxy '*' https://28water.cn/wecom-verify/healthz

# 3) 清理程序、单元与 600 密钥文件
sudo rm -f /etc/systemd/system/wecom-verify.service
sudo systemctl daemon-reload
sudo rm -rf /opt/wecom-verify
sudo shred -u /etc/wecom-verify/wecom-verify.env 2>/dev/null || sudo rm -f /etc/wecom-verify/wecom-verify.env
sudo rmdir /etc/wecom-verify 2>/dev/null || true
sudo userdel wecom-verify

# 4) 清理上传包与浏览器残留
rm -f /tmp/wecom-verify-deploy.tar.gz
```

---

## 8. 需要浩哥 / 管理员提供或确认的清单

**浩哥：**
- [ ] 确认 `28water.cn` 托管方（nginx + systemd 是否可用）与部署执行人（本交付未部署、未 push、未改生产）。
- [ ] 确认 **28water.cn 服务器的公网出站 IP 是否为 `43.161.232.24`**（企微企业可信 IP）；不是则需管理员加白或换到该出口主机。
- [ ] 确定为验收提供**隔离测试员工的企微 UserId** 的传递方式（只写入服务器 600 env 文件；不要发到聊天、文档、截图或 CLI 参数）。
- [ ] 安排一位**未绑定的陌生/测试账号**专用于“陌生账号拒绝”验收（不用真实客户）。
- [ ] 安排手机 + 电脑真机测试时间与记录人；验收只记布尔值与数值错误码。

**企微管理员（可由浩哥转达确认，无需再要密钥）：**
- [ ] 确认 AgentId `1000017` 已启用、应用可见范围包含隔离测试员工、客户联系权限与三项交集已生效（探针 5/5 已通过）。
- [ ] 确认可信域名 `28water.cn` 已生效（`snsapi_base` 网页授权回调域名受可信域名约束，无需按路径单独登记）。
- [ ] 确认企业可信 IP 白名单包含本服务实际出口 IP（理想为 `43.161.232.24` 所在主机）。
- [ ] 确认隔离测试员工 UserId 与那位未映射测试账号可用（UserId 由浩哥/管理员在服务器侧填写，不进聊天）。
- [ ] 无需新增预算、无需采购第三方、无需发送任何证明原件或密钥。
