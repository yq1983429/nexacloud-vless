# nexacloud-vless

我自己写的 VLESS 节点，跑在 NexaCloud 免费容器上：Node 外壳 + sing-box 内核。

- 入站：VLESS + WebSocket、VLESS + XHTTP（XHTTP 优先，平台反代下 WS 可能不通）
- 启动时现下载 sing-box，配置现生成；UUID 从环境变量 `UUID` 读
- 订阅：`https://<项目名>.nexaclouds.online/<UUID>/sub`
- 健康检查：`/healthz`
