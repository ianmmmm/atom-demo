# Atom · AI 应用开发工作台

[打开在线 Demo](https://atom-demo.onrender.com/) · [实现思路、取舍和后续计划](DEMO.md) · [源代码](https://github.com/ianmmmm/atom-demo)

用自然语言创建应用，直接操作预览，在项目对话里查看源码、继续修改或恢复历史版本。无需注册。首次打开可能需要等待免费服务唤醒。

## 用一个库存清单走完流程

1. 在首页直接输入「做一份库存清单，商品名称和库存数量需要保存在云端。用内置数据接口，支持添加商品和直接修改库存数量。」模型会根据需求选择技术栈。提交后可展开执行摘要，也可从最近项目重新进入。
2. 预览出现后添加「铅笔，12」。确认工作台显示云端草稿且修订号增加，再刷新页面。记录应该还在。采用为 V1 时保留「同时采用云端草稿数据」的勾选。
3. 继续输入「保留现有字段和操作，在列表上方增加库存总量。」试用后采用为 V2，检查总量是否为 12。
4. 点击对话里的 V1 卡片预览，选择恢复。恢复会创建 V3，V2 仍可查看，最新兼容的正式数据保留。

这是供你输入的测试需求，提交后由云端模型实时生成，输出可能不同。纯前端可试「用 React 做一个能加一、减一和重置的计数器」。

## 试用依赖和重试

- 输入「用 React 做一个圣诞小游戏，点击礼物得分，用 clsx 2.1.0 切换礼物样式」。构建成功后，在源码页打开 `atom-lock.json` 查看实际版本。采用后可要求升级到 2.1.1，再恢复第一个版本并继续修改。
- 首稿失败时，展开执行摘要查看诊断。可点击「重新尝试」或在同一项目输入「重试任务」。重试会再次请求模型，沿用原目标和已完成的澄清。失败记录只在当前修订内有限保留。

## 体验边界

- 项目依赖当前浏览器的匿名 Cookie，服务端会话有效期为 30 天。清除 Cookie、换浏览器或换站点后无法通过项目链接找回。请使用测试数据，免费演示库不提供长期保管承诺。
- 纯前端应用的运行状态刷新后重置。全栈应用支持单集合查询、新增和更新，最多 50 条记录。最新草稿与正式数据分开保存，历史预览中的操作仅用于试用。
- 纯前端、使用内置 Node.js 数据接口的应用可自动构建。自定义 Node.js 源码仍需人工审核，可能无法在体验期间完成。演示不支持任意依赖、多表业务或外部 API。
- 纯前端支持静态导入公开 npm 包的根入口，直接和间接依赖合计最多 8 个。支持精确版本和 `^`、`~` 范围。平台校验并打包 JS 和 JSON，不运行安装脚本，不支持第三方 CSS 和原生扩展。全栈项目仍使用内置模块。
- 提交时会向云端模型发送需求和相关源码。请勿输入个人资料或密钥。模型调用由站点提供方付费，公开模式未设置全站每日消费上限。

## 开发与验证

使用 Node.js 22 和 npm。以下命令在仓库根目录执行，测试使用合成模型响应和临时数据库，无需模型凭据。

```bash
npm ci
npm ci --prefix projects
npm run build:b1
npm run build:b1:server
npm run test:b1
npm run test:b1:store
npm run test:b1:ui
```

浏览器测试需要本机可用的 Chrome。当前工作台入口在 [projects/main.ts](projects/main.ts)，前端在 [projects/web](projects/web)，Agent 在 [server/agent](server/agent)。根目录 Dockerfile 和旧版 T1 命令用于早期实验。

设置 `M3_REGISTRY_TEST=1 npm run test:b1:ui` 可加入真实 npm 下载、依赖升级和历史恢复测试，模型仍使用合成响应。另见[断网重建验证](validation/m3/rebuild.mjs)，需先运行 `docker build -f projects/Dockerfile -t atom-m307:local-smoke .`，再运行 `node validation/m3/rebuild.mjs`。

## 部署

正式站从 `main` 的 [projects/Dockerfile](projects/Dockerfile) 构建。[render.yaml](render.yaml) 引用当前工作区已有的数据库、模型配置和执行器。其他工作区需要替换资源引用，不能直接复用这些名称。

独立部署时，先在专用 PostgreSQL 中依次应用 [schema.sql](projects/schema.sql)、[access.sql](projects/access.sql)、[versions.sql](projects/versions.sql)，使用可初始化角色的数据库账号。按 [执行器配置](projects/unified.yaml) 部署独立执行器，仅提供执行器令牌和集合开关。工作台启动时创建正式站的 `atom_demo` 表，测试站使用 `b35`，不共享待执行任务。

工作台服务端设置 `B1_BOOTSTRAP=existing`、`B35_UNIFIED=production`、`PROJECT_DATABASE_URL`、`RUNNER_HOST`、`RUNNER_TOKEN`、`OPERATOR_DIGEST`（审核令牌的 SHA-256 摘要）、`API_URL`、`MODEL` 和 `CD_API_KEY`。站点使用 HTTPS，主机名由 Render 提供或通过 `PUBLIC_HOSTNAME` 指定。配置就绪后使用 `npm run start:b1` 启动已构建前端的开发工作台，或部署镜像并检查 `/healthz`。

仅在愿意承担访客模型用量时显式设置 `B35_PUBLIC=enabled`，不同时设置 `B35_BROWSER`。停用时关闭公开开关并重新部署，不切换数据库。凭据仅存于服务端环境变量。
