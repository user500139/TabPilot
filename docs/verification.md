# Tab Pilot 0.1.0 验收记录

2026 年 12 月 4 日，在 macOS 的独立 Chrome 配置中测试。商品检索和报名验收使用 Chrome for Testing 158.0.8127.107、生产扩展的真实侧栏、Playwright Bridge 0.6.0、Playwright MCP 0.0.86 和真实模型 `gpt-5.4-mini-2026-03-17`。本机组件通过 Chrome Native Messaging 注册到测试配置。

## 真实用户任务

| 场景 | 结果 |
| --- | --- |
| 商品检索 | 5 组固定数据各运行普通页、控件重建、画布滑块、延迟结果四种变体。最终构建单批 20/20。逐项核对服务端筛选条件和排序，以及侧栏答案中前三件商品的顺序、名称、价格和链接。20 份持久化有序结果也与预期相符。 |
| 首次成功与恢复 | 19/20 个检索任务全程无工具失败；另 1 个在自动定位滑块手柄失败后改用其他操作完成。自然故障恢复 1/1。全批 173 次模型调用、431,202 个输入及输出 token、11 次整页或局部截图。各任务耗时合计约 178 秒。 |
| 报名 | 拒绝提交后服务端 0 条。正常批准后 1 条，回执号与页面一致。模拟提交响应中断后仍只有 1 条，Agent 跟随回执查询入口，返回相同编号。 |
| 执行器交接 | 在真实浏览器和官方桥接中执行 CDP → Playwright → CDP。草稿、原标签和键盘焦点目标均经页面核对，同 URL 相邻标签的写入为 0。 |
| 故障和停止 | 在首次点击派发前注入 DOM 执行器故障。真实模型改选 Playwright，在原标签完成，旁边同 URL 标签保持原状。等待模型期间停止、跨源导航这两例均未产生后续写入。 |
| 提交期间关闭并重启 | 在测试站写入报名之后、响应返回之前关闭真实侧栏，再截断响应并重启同一 Chrome 配置。历史显示“结果待核对”，业务回执仍是原编号，服务端 1 条记录、迟到派发 0 次。首个尝试尚未提交就查询了回执，未进入故障注入点，亦保留在台账中。 |
| 重启续聊和回查 | 关闭并重新启动 Chrome，保留同一浏览器配置。侧栏继续原会话，按“第二件”打开对应链接并读回详情。长会话经真实模型压缩后，按 `search_history` 返回的消息编号调用 `read_history`，核对了用户的原始理由和随机备注编号。 |

最终构建的商品检索台账、操作、预期和实际结果，连同报名回执与历史验证，见[验收数据](verification-results.json)。这些数值覆盖本仓库测试站的固定任务。

## 开发过程中的整批结果

按执行顺序，四批独立的 20 个商品任务分别通过 14、14、20、20 个。第一批的 5 个画布任务超过轮数上限，1 个延迟页面提前结束。第二批还遇到冷启动和导航超时。随后补充控件局部观察、基于截图的手柄定位、答复前复核，以及测试侧栏启动等待。每批保留原始结果。

## 复跑

在仓库根目录执行 `npm ci`、`npm run build`。浏览器测试使用 `npx playwright install chromium` 准备测试浏览器。真实模型验证使用 macOS 钥匙串中的 Key，也支持给测试进程设置 `OPENAI_API_KEY`。

| 命令 | 检查内容 |
| --- | --- |
| `npm run typecheck` 和 `npm test` | 扩展和本机组件的类型，以及历史存储、来源回读、任务取消、动作幂等、回执核对和轮数预算 |
| `npm run test:host` 和 `npm run verify:model` | Native Messaging 帧、桥接授权、错页保护，并用真实模型查询三组可独立核对的订单结果 |
| `npm run test:browser` 和 `npm run test:bridge` | 真实 Chrome 上的 DOM、CDP、局部截图与敏感字段遮盖、双缩放拖动、现有标签页桥接及双向交接 |
| `node tests/chrome.mjs matrix` 和 `node tests/chrome.mjs forms` | 运行固定 20 个商品任务以及 3 个报名任务，逐次台账写入 `test-results` |
| `node tests/interrupted-submit.mjs` | 在支持真实侧栏的 Chrome for Testing 中，验证落单后中断、重启及回执核对 |
| `node tests/recovery.mjs` 和 `node scripts/check-history-ui.mjs` | 首选执行器离线后的真实模型恢复、停止、跨源，以及进程重启后历史和摘要回读 |

重现 Chrome 158 的真实工具栏和侧栏验收时，将 `TABPILOT_CFT_EXECUTABLE` 设置为支持 `Extensions.triggerAction` 的 Chrome for Testing 可执行文件路径。若使用随 Playwright 安装的 Chrome 145，矩阵脚本会在普通标签页中加载同一侧栏界面。桥接测试可自动获取经校验的官方测试版本，或通过 `TAB_PILOT_BRIDGE_DIR` 指向已解压的桥接扩展。
