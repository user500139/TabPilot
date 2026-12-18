# Tab Pilot 历史迭代与架构复查

2026-12-18，以 `17f3c5a`（v0.6.4）为基线。核对了本地和远端的分支、标签、全部 11 个可达提交、[问题记录](issues.md)和[验收记录](verification.md)。仓库从 v0.2.0 开始，v0.1.0、v0.4.2、v0.6.1 等记录没有独立的 Git 快照，无法还原未提交的中间实现。

本次优先处理同一项决定由多处代码分别作出、异常分支可能改变操作结果，以及必须修改整个注入函数才能新增页面能力的问题。下表列出每次迭代与现有实现的关系。提交编号标明功能演进，无法单凭改动次数判断缺陷最早出现在哪一版。

| 提交 | 当时的变化 | 本次处理 |
| --- | --- | --- |
| `344bebb` v0.2.0 | 首次提交已含 DOM、CDP、Playwright、侧栏和本机桥接 | 保留浏览器公开调用方式，分离文档绑定、连接、截图、输入和页面内核 |
| `945df29` v0.3.0 | 引入 pi-ai，增加模型协议转换 | 旧的 `model-wire.ts` 和 `model.ts` 已在 v0.6.2 删除。当前模型配置、复核与请求处理归入 [pi-runtime.ts](../host/src/pi-runtime.ts) |
| `0f3cacf` | 新增独立防重与未达预期计数 | [防重器](../extension/agent/repetition.ts)判断是否允许重试，[页面观察](../extension/agent/page-observations.ts)提供最新证据。点击分类与网页内核共用 |
| `2227c6d` v0.4.0 | 新增自定义控件、固定列表格和点击命中验证 | [控件与行身份](../extension/browser/kernel/dom.ts)和[真实事件命中](../extension/browser/kernel/click.ts)分开。重试时允许比较稳定身份，派发时仍校验当前节点 |
| `15ccb03` v0.4.3 | 富文本输入、光标重置、签名及引用保护 | [编辑模块](../extension/browser/kernel/edit.ts)按选区计划、输入拦截和写后核对划分，CDP 与页面内编辑共用验证 |
| `0971b0f` v0.5.0 | 增加追加说明、确认与跨轮提交核对 | [派发器](../extension/agent/tool-dispatcher.ts)统一自动操作与确认后的派发入口。等待许可期间追加说明会让旧操作失效 |
| `8b6820c` v0.5.1 | 增加动态页面只读截图、可选遮罩 | [截图模块](../extension/browser/screenshots.ts)独立管理采样、裁剪、遮罩和坐标有效性。只读图不签发坐标编号 |
| `1713eac` v0.6.0 | 跨页上下文、循环跳转和历史压缩 | 旧的 `execution-context.ts` 已删除。当前网页证据只归本轮，回读和清单核对放在[会话工具](../extension/agent/session-tools.ts) |
| `215390a` v0.6.2 | 切换 Pi 持久化，增加区域滚动、脱敏和历史链接核验 | [Journal](../host/src/journal.ts)按动作恢复状态。浏览器和本机共用[遮盖规则](../host/src/shared/mask.ts)，历史链接仍按同一会话中的成功回执核验 |
| `bc73ffa` v0.6.3 | 将 `run.ts` 拆成轮次与工具派发，恢复结构化页面历史 | [PiTurn](../extension/agent/turn.ts)统一结束和释放，侧栏按运行编号接收结束事件。页面观察和日志写入各自处理失败 |
| `17f3c5a` v0.6.4 | Pi 原生消息、单次工具限长、跨轮引用更新 | 保留已有的限长和压缩算法。把 Pi 等待模型、等待回执、已暂停三种状态分开，旧回执无法重启或取消当前请求 |

## 关键约束和故障复现

| 场景 | 处理规则 | 回归入口 |
| --- | --- | --- |
| 浏览器已提交，保存回执前或保存后断开 | 回查原动作。已成功的结果保留，可能写入但未确认的动作标为未知。没有进入执行器的许可可撤销。回查不得重放工具 | [派发测试](../tests/controls.test.ts) |
| 浏览器仍有动作在途，运行已停止，随后其他对话挤占缓存 | 进程内保留派发锁直到回执到达。重启后按动作恢复孤立记录，释放旧锁，同时保留重复提交确认 | [历史恢复](../host/test/history.test.mjs) |
| 模型答复写入与用户停止同时发生，或等待确认时目标页关闭 | 一轮只执行一次收尾。侧栏按运行编号清卡，持久化异常随结束事件显示 | [轮次](../tests/turn-finalization.test.ts)、[侧栏](../tests/panel-turn.test.ts)、[浏览器对话](../tests/conversation.mjs) |
| Playwright 同文档重连、切换标签、取消连接 | 文档标记可复用，连接实例不可复用。旧探测不能清除新连接。旧连接上的预检不能授权新连接上的点击 | [扩展连接](../tests/browser-connections.test.ts)、[本机桥接](../host/test/native.test.mjs) |
| 网页包含部分重叠的敏感值，或值跨越可见范围 | 先在原文上合并遮盖区间，保持 UTF-16 偏移，再裁剪和显示。截图仍遵循用户的遮罩设置 | [内核](../tests/page-kernel.test.ts)、[网页](../tests/display-privacy.mjs)、[本机](../host/test/redaction.test.mjs) |
| 等待浏览器时模型超时，或相同回执重入 | 已暂停的请求只能返回终态。重复回执不能接管仍在等待的请求 | [Pi 会话](../host/test/pi-session.test.mjs) |

## 模块边界

- 新增浏览器工具时，在[工具定义](../extension/browser/tools.ts)描述参数，在[行为分类](../extension/browser/effects.ts)声明读取、写入或可触发提交的操作。类型检查同时约束分类表和[执行入口](../extension/browser/index.ts)。会话工具与浏览器工具共用[参数结构](../extension/tool-schema.ts)。
- [文档绑定](../extension/browser/document.ts)只在绑定时向主帧的扩展隔离环境安装 `page-kernel.js`。后续调用仍取当前主帧，检查来源、隔离环境标记、DOM 标记和 Chrome 文档编号。内核缺失时拒绝操作。没有常驻全站内容脚本或面向网页的消息接口。
- [内核状态](../extension/browser/kernel/state.ts)持有文档级引用、观察器和事件拦截器。布局、隐私和行上下文按次采集。用 Playwright 复用文档时，上一轮的控件、滚动容器、提交快照和截图坐标失效。
- [原始消息](../host/src/pi-session.ts)由 Pi 管理。[操作日志](../host/src/journal.ts)在同一个 JSONL 上维护动作索引。两者用途不同。没有增加第二份持久化历史，也没有批量改写用户旧档案。

## 验证结果与取舍

按 `extension` 和 `host/src` 下非测试 TypeScript、TSX 文件统计，文件从 36 个增至 65 个，源码从 7,358 行增至 8,058 行。用 TypeScript 语法树统计带函数体的声明和表达式，最长函数从 1,415 行降至 236 行，超过 100 行的函数从 11 个降至 6 个。拆分增加了模块间的类型和调用代码，换来的是可以独立测试的文档绑定、动作恢复和会话状态转换。

- 与 `17f3c5a` 逐项比较，系统提示词及全部 25 个工具定义一致。扩展权限和 Pi 历史格式保持不变。
- 类型检查、生产构建、扩展测试 111 项和本机组件测试 49 项均通过。两组测试合计比基线增加 43 项。
- [离线对话、浏览器和桥接测试](verification.md#复跑)均通过。在 Chromium 145.0.7632.6 和 Playwright Bridge 0.7.0 上完成 CDP → Playwright → CDP 切换，原标签页草稿保留，其他标签页误写 0 次。
- 验证使用本地测试页面和模拟模型回复，未运行真实模型任务或业务站点验收。
