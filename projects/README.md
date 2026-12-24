# Atom · 全栈预览工作台

## B2-C2 独立预览

使用 `projects/preview.yaml` 创建独立工作台。仅引用已初始化的 B1 数据库，使用已有角色，启动时不执行建表或授权。仅在 B1_GENERATION=sample、B1_BOOTSTRAP=existing、B2_PREVIEW=reviewed 时开启预览。请勿配置模型凭据。

从首页选待办或书单并发送，添加记录，再通过示例修改添加统计。点历史草稿试用旧版，回到最新后可以继续修改。只运行与预审源码完全一致的四个产物。服务端对照预先固定的 C1 发布摘要和浏览器内容摘要。工作台与 C1 之间仅传递样本标识、临时会话和试用操作。试用记录仅保存在 C1 内存中，服务重启或闲置 30 分钟会丢失，请勿输入真实或敏感信息。工作台重启后试用会话也会失效。

## B1 原工作台（未启用预览时）

本分支为工作台验收版本。默认 Render 配置使用固定待办样本，不访问模型，不执行草稿源码。对话、静态检查、文件快照、历史对比和重开使用真实的工程服务与 PostgreSQL。

从首页发送预填需求。接着选择“显示已完成的任务数量”并发送，查看“变更”。点击草稿 1 可回看旧稿，回到最新后可以继续修改主题。样本只支持列出的操作。请勿输入敏感信息。清除站点 Cookie 后无法取回旧身份。免费数据库到期后不保证保留数据。

## 验证

在仓库根目录安装依赖，使用 Node 22。浏览器测试需要 Chrome，使用临时数据库和拦截请求的独立浏览器上下文。请勿设置 B1_EMPTY_TEST_DATABASE_URL 指向正在使用的数据库。

```sh
npm ci --ignore-scripts
npm ci --prefix projects --ignore-scripts
npm run test:b1:store
npm run test:b1:ui
```

## 部署

使用 projects/render.yaml 与 projects/Dockerfile，服务从根目录构建，前后端同源。需要设置 PROJECT_DATABASE_URL 和可信服务域名。B1_BOOTSTRAP=enabled 时初始化独立 b1 schema 与 atom_b1_app 事务角色。B1_GENERATION=sample 使用固定样本。未配置生成模式时仍可查看旧稿。

## 模型接入

只有服务端明确设置 `B1_GENERATION=enabled` 才启用云端模式。运行环境需提供 `API_URL`、`MODEL` 和 `CD_API_KEY`，只支持 HTTPS Responses 接口。密钥不得写入 Git、Blueprint 或前端构建变量。配置不完整时启动失败，模型故障不会自动切回样本。切换模式后需要刷新页面。公开启用后访客可以消耗服务端额度，模式校验不限制费用。

`npm run test:b1:store` 和 `npm run test:b1:ui` 包含离线接入测试，使用合成 HTTP 响应，覆盖请求协议、技术栈约束、截断、重试及历史保留。测试不需要真实模型凭据。

对话输入存放在项目消息中，未提交的输入仅保存在当前标签页。执行结果仅证明静态检查通过。B1 不开放运行、发布或采用。
