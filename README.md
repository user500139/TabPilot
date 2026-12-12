# Tab Pilot

Tab Pilot 是一款用自然语言操作浏览器的 Chrome 扩展。在侧栏描述目标，Agent 会读取你发送任务时的当前网页，选择下一步操作，并根据网页的实际变化继续任务。你可以查看进度、停止任务，在提交资料前核对内容。

## 指令示例

- “找出 500 元以内最便宜的三件商品，把名称、价格和链接列给我。”
- “打开刚才列表里的第二件。”
- “用我提供的资料填好报名表，等我确认后再提交。”

## 在 Mac 上使用

准备好 Chrome、Node.js 22.19 或更高版本，以及自己的 OpenAI API Key 或已配置的 LocalLLM。在仓库根目录执行以下命令。

```sh
npm ci
npm run build
npm run install:host
```

1. 在 `chrome://extensions` 打开开发者模式，选择「加载已解压的扩展程序」，选取仓库中的 `.output/chrome-mv3` 目录。如果使用 [GitHub Releases](https://github.com/user500139/TabPilot/releases) 提供的 Chrome 扩展 ZIP，可选取 ZIP 解压后的目录。两种安装方式都需要先按上面的命令安装同版本的本机组件。
2. 如需 Playwright，安装微软的 [Playwright 桥接扩展](https://github.com/microsoft/playwright-mcp#user-profile)。在目标网页的侧栏点击「连接 Playwright」，按桥接页面提示选择目标标签。默认可直接使用 DOM 和 CDP。
3. 打开要操作的网页，点击 Chrome 工具栏里的 Tab Pilot，在侧栏「模型设置」选择凭据来源。已有 LocalLLM 的 Platform Key 时，选择「LocalLLM 的 OpenAI API Key」，默认模型为 `gpt-5.4-mini`。也可以填写自己的 OpenAI API Key，或启动 LocalLLM 并选择 `codex-local` 使用 Codex 订阅。
4. 安装或更新时允许扩展访问普通 HTTP/HTTPS 网页，之后直接发送任务即可。想在提交前核对资料时，在指令里写「等我确认后再提交」，侧栏会展示待提交内容。

手动填写的 OpenAI API Key 保存在 macOS 钥匙串中。选择 LocalLLM 的 Platform Key 时，本机组件读取已有密钥并直连 OpenAI Responses API。Chrome 通过 Native Messaging 启动本机组件。移动仓库后，需要重新运行 `npm run install:host`。

## 模型接入

本机组件使用 pi-mono 的 `@earendil-works/pi-ai` 生成每轮回复和历史摘要。使用 OpenAI API Key 时，请求走 pi-ai 内置的 OpenAI Responses 接口。选择 `codex-local` 时，自定义适配器向 LocalLLM 发送非流式请求，并校验模型返回的工具名和参数。Chrome 扩展负责执行网页操作和处理提交确认。[pi-ai 文档](https://github.com/earendil-works/pi/tree/main/packages/ai)

## 执行与历史

- 发送任务时自动接入当前窗口的网页。运行中点击打开同源详情页时，任务会在新标签页继续。手动切换标签不会改变运行中任务的目标。要操作其他网站，切到该网页并发送新任务。
- 列表里有多个「详情」时，Agent 可以按主题名或同一行的文字区分入口。固定列与数据行无法可靠对应时，不提供跨表提示。普通观察找不到入口时，可进一步检查页面的点击事件。
- 坐标点击会分别记录预检目标、浏览器点击事件的命中情况和页面结果。截图时若视口短暂变化，会等待稳定后重试。若内容、布局或隐私遮罩持续变化，会舍弃该截图并说明原因。
- 写操作会读取执行后的页面。查询可以在同一次操作里等待结果、空状态或权限提示，最长 4 秒。动作失败时，后续轮次能看到目标、失败原因和次数。
- 默认情况下，同一页面上的同一操作因同一错误累计失败 3 次后停止重试。其他操作成功不影响计数，该操作成功则清零。达到上限后可改用其他操作，或提前报告已核实的进展。暂停时会列出达到上限的操作、轮次和累计次数，另外列出最近一次失败。
- 重复检测按页面、操作对象和影响结果的参数归并。对同一控件的点击可跨 DOM、Playwright 和新截图累计。已派发的操作单独记录核验结果：累计 3 次仍未观察到预期时停止重发该操作，后续观察到结果可解除限制。画布坐标、未指定预期时的页面不变、反复读取相同页面只作为换路提示。提交回执继续走单独的核查流程。
- 每个任务最多 50 轮。达到上限时，侧栏保存已核实的进展和仍待核实的结果，可在原对话继续。
- 对话原文和有序结果保存在当前 Chrome 配置的 IndexedDB。重启后可从「历史对话」续聊。中断时已发出的操作会保留核对状态。
- 上下文过长时，Agent 为较早的对话生成带来源编号的摘要，需要原话时按关键词搜索并回读。网页截图用于当前步骤，长期记录保留结果和动作摘要。

项目历次遇到的问题及处理状态见[问题记录](docs/issues.md)。开发验证和端到端用例见[验收记录](docs/verification.md)。
