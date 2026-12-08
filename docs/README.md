# 文档

| 文档 | 内容 | 什么时候看 |
|---|---|---|
| [architecture.md](architecture.md) | 技术栈、总体结构、工作流程、代码结构、AI 分析、安全边界、配置、私信指令 | 想了解它是怎么工作的 |
| [decisions.md](decisions.md) | 每个重要技术决定的背景、可选方案和原因 | 想知道"为什么这样做" |
| [status.md](status.md) | 里程碑进度、卡在哪里、待决定的事、下一步 | 想知道现在做到哪了 |
| [PLAN.md](PLAN.md) | 最初的架构与开发计划（部分内容已被 decisions.md 里的决定更新） | 回顾最初的设计 |

上手和验收步骤在根目录的 [README.md](../README.md)。

## 维护约定

- 新的技术决定写进 `decisions.md`，加在最后，不改旧条目，被推翻的标注"已被 #N 取代"。
- 每完成一个里程碑，更新 `status.md` 和根目录 README 的进度清单。
- 新增模块、工具或配置项时，同步更新 `architecture.md` 对应的小节。
