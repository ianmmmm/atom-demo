# Atom · B1 工程工作台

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

使用 projects/render.yaml 与 projects/Dockerfile，服务从根目录构建，前后端同源。需要设置 PROJECT_DATABASE_URL 和可信服务域名。B1_BOOTSTRAP=enabled 时初始化独立 b1 schema 与 atom_b1_app 事务角色。B1_GENERATION=sample 使用固定样本。未配置生成模式时仍可查看旧稿。模型接入需要单独配置，仅在后续阶段开放。

对话输入存放在项目消息中，未提交的输入仅保存在当前标签页。执行结果仅证明静态检查通过。B1 不开放运行、发布或采用。
