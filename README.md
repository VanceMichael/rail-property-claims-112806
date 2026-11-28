# 铁路联程失物的分段保管与物主认领

本地资料使用合成业务编号和样例值。对接方服务以 HTTP 重放收件、查询和回执，可用于离线联调。

服务把“谁在保管”和“谁有权领取”分开记录：发出方与接到方分别回报，承运报告与站内实收分别保存；认领主张只是待核说法，只有失物台决定才形成按件计算的许可。实物标签始终独立，配套关系只有带凭据的核实记录才成组。

## 本地运行

使用 Node.js 22.23.4，依赖均为标准库，不需要安装依赖。

```sh
npm start        # 启动失物台服务，默认 http://127.0.0.1:4200
npm run partner  # 另开终端启动对接方重放服务，默认 http://127.0.0.1:4100
npm test         # 运行对接方协议测试和失物台业务测试
```

可用环境变量：

| 变量 | 作用 |
| --- | --- |
| `PORT` / `HOST` | 失物台监听地址，默认 `127.0.0.1:4200` |
| `STAFF_TOKEN` | 设置后失物台接口要求 `x-staff-token` |
| `PARTNER_URL` | 承运人对接方地址；设置后可用 `/api/shipments/:tracking/sync` 拉取状态 |
| `PARTNER_TOKEN` | 对接方 Bearer 令牌（如需要） |
| `PARTNER_TIMEOUT_MS` | 对接方超时，默认 5000ms |

`sim/partner.mjs` 读取 `fixtures/partner-http.json`，按各路径记录和顺序返回样例响应。对同一路径重复访问会依次读到下一条，最后一条会保留。请求结构按样例核对，业务标识和结果由样例回报给出。

`GET /health` 查看服务是否可用。对接方另有 `GET /__simulation/requests` 与 `POST /__simulation/reset`。

## 身份

服务不提供登录，本地联调通过请求头区分身份。设置 `STAFF_TOKEN` 后，失物台接口都要求 `x-staff-token`。

| 身份 | 请求头 | 能看什么 |
| --- | --- | --- |
| 乘客 | `x-claimant: P1` | 只限自己的主张、许可和交接凭据 |
| 代理人 | `x-delegate: D1` | 只限指定给自己的实物许可和交接凭据 |
| 失物台 | `x-staff-token: …` | 案件、认领证据、决定、委托、调拨与承运拦件 |

乘客与代理人视图不返回其他申请人的联系方式和记号。私密识别点（`keyPrivate`）只在核验时内部使用，任何读取接口都只返回 `keyOnFile: true`。

## 业务规则

- **发现登记**：`POST /api/objects` 记录发现地点、保管站和保管标签；私密识别点单独保存，不出现在查询结果里。
- **配套物件**：`POST /api/pairs` 建组，`POST /api/pairs/:key/verify` 必须带凭据才能核实。相同旅程、相似描述或同一乘客主张都不会自动合并标签；已核实的重叠组合要被失物台显式确认。
- **主张认领**：`POST /api/claims` 用联程标识和自述详情主张。命中只返回 `possible_match`，不表示已确认。
- **证据冲突**：同一标签有两个不同乘客都提交相符的待核证据时，该标签暂停（`PENDING_CONFLICT`）；同一主张的其它已核件仍可单独办理。组内一件被暂停不会冻结整组。
- **决定替换**：`POST /api/decisions` 可带 `replaces`，新决定替代旧决定；被替换的旧确认不再有效。许可按标签计算，配套组必须有核实凭据且组内每件都确认给同一主张。
- **领取委托**：`POST /api/delegations` 可带 `replaces` 撤销旧委托。代理人只拿到指定件的领取权，不能领取同主张的其它件。
- **站内调拨**：发出方 `POST /api/objects/:tag/dispatch` 只回报离站；接到方 `POST /api/objects/:tag/receive` 才确认实收。期间视为在途，不能站内领取。
- **承运与拦件**：`POST /api/shipments` 登记承运单，`POST /api/shipments/:tracking/delivery` 登记收件地址，`POST /api/shipments/:tracking/site-release` 由当前保管点确认可交寄。揽收后即使决定被撤销或被判错，仍按在途拦件处理（`POST /api/shipments/:tracking/intercept`），不会恢复站内领取。
- **拆件**：`POST /api/shipments/:tracking/split` 请求拆回某件。只有承运人确认能拆回、且站方实收入库后，该件才恢复站内领取；同包其它件继续按已承诺地址交付。
- **承运人退站**：`returned_to_site` 等承运报告不代替本地入库；必须有 `receive` 记录。承运人报告的退回站也不是认领凭据可以推断的，接收站与报告不一致时必须有实际交接记录。
- **自取地点变更**：`POST /api/claims/:key/pickup-site-change` 发起，`POST /api/pickup-changes/:id/accept` 由新保管站明确接收后才生效；变更未确认前不能按新地点发出或领取。
- **失物台说明**：`GET /api/cases` 与 `GET /api/cases/:tag` 返回 `whereIsItNow`（仍在站/在途/承运人）、`nextAction`（可交、等承运人、等实收、待核、暂停哪一件）和可委托对象。

## 接口一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 存活检查 |
| GET | `/api/status` | 汇总状态（失物台） |
| POST/GET | `/api/claims` | 提交主张 / 列出自己的主张 |
| GET | `/api/claims/:key` | 自己的主张详情与许可 |
| GET | `/api/claims/:key/delegate-view` | 代理人查看指定件（`x-delegate`） |
| POST | `/api/claims/:key/withdraw` | 撤回自己的主张 |
| POST | `/api/claims/:key/pickup-site-change` | 申请更改自取地点 |
| GET | `/api/permits` | 代理人的指定件许可（`x-delegate`） |
| GET | `/api/cases`、`/api/cases/:tag` | 失物台案件视图 |
| POST | `/api/objects` | 登记新捡到实物 |
| GET | `/api/objects/:tag` | 实物与认领证据（失物台） |
| POST | `/api/objects/:tag/release` | 站内领取（领取人本人或有效代理人） |
| POST | `/api/objects/:tag/dispatch` | 发出/交承运（失物台） |
| POST | `/api/objects/:tag/receive` | 接到站实收（失物台） |
| POST | `/api/decisions` | 失物台确认/驳回/暂停决定 |
| POST | `/api/delegations` | 失物台设置或撤销领取委托 |
| POST | `/api/pairs`、`/api/pairs/:key/verify` | 建配套组 / 凭据核实 |
| POST | `/api/pairs/:key/release` | 整组领取 |
| POST | `/api/shipments` | 登记承运单 |
| GET | `/api/shipments/:tracking` | 承运单与各件位置 |
| POST | `/api/shipments/:tracking/carrier-report` | 登记承运报告 |
| POST | `/api/shipments/:tracking/sync` | 从对接方拉取状态 |
| POST | `/api/shipments/:tracking/intercept` | 拦件 |
| POST | `/api/shipments/:tracking/split` | 请求拆回某件 |
| POST | `/api/shipments/:tracking/delivery` | 登记已承诺的送达地址 |
| POST | `/api/shipments/:tracking/site-release` | 当前保管点确认可交寄 |
| GET | `/api/shipments/:tracking/shipping-readiness/:tag` | 寄回前检查 |
| POST | `/api/pickup-changes/:id/accept` / `reject` | 新保管站确认/拒绝改点 |

错误统一为 `{ "error": { "code", "message", "details" } }`，并使用对应 HTTP 状态：参数问题 422/400，权限 403，找不到 404，状态冲突 409。

## 样例资料对应结果

`fixtures/intake.json` 与 `fixtures/claims.json` 启动后：

- `F3`：`C7` 与 `C8` 都给出相符证据且都无有效确认，`PENDING_CONFLICT`，暂停这一件；它在 `S4` 站。
- `F4`：`C7` 已确认，`F4` 在 `S2`；`D2` 曾被 `D3` 撤销，所以不能领取。
- `F5`：`C9` 已确认，在 `S1`。
- `F6`：无主张，在 `S4`。
- 未核实的 `link-1` 不会把 `F3`、`F4` 合并成一个号码。

## 测试

`npm test` 运行：

- `test/partner.test.mjs`：对接方路径、请求形状与重放顺序。
- `test/service.test.mjs`：状态判定、隐私视图、证据冲突、决定/委托替换、站间交接、承运拦件、拆件、改点、寄回确认与 HTTP 身份隔离。
