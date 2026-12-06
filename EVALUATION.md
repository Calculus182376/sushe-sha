# 评审访问说明

## 在线体验

- 正式站：http://47.93.200.42/
- 测试站：http://47.93.200.42/test/
- 测试服版本管理：http://47.93.200.42/test/test-admin

## 本地运行

需要 Node.js 18+，零 npm 依赖：

```bash
cp .env.example .env
# 在 .env 中填写自己的 DeepSeek key
node server.js
```

浏览器打开 http://localhost:18080。

## 评审说明

- 仓库不包含任何真实 API key、密码或服务器凭据；
- `.env.example` 只有占位符；
- 在线体验站已配置运行环境，评委无需申请 key；
- 若需要私密仓库访问，请把评委的 GitHub 用户名加入仓库 Collaborator。

## 主要文档

- `README.md`：运行、规则、模拟与回滚说明；
- `SUSPICION_RULES.md`：嫌疑值打分标准。
