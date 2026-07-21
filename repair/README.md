# visionpower-repair — 离线 transcript 救援

visionpro-suite 的**第三层**防线:当 rescue-proxy 没在跑(或豆包视觉后端不可用)时,
已经被 image content block 毒化的历史会话,事后离线修复。

## 它解决什么

Read 工具读 PDF/图片时,会把页面渲染成 `{type:"image", source:{type:"base64"}}` 写进
会话历史(transcript `.jsonl`)。如果主模型不支持图片输入(glm-5.2:cloud、DeepSeek、
Qwen 等纯文本模型),此后每一轮都带着这个 image block → 全部 `400 this model does not
support image input` → 会话卡死。

- **rescue-proxy**(在线层)在 API 层实时拦截 400,用视觉模型描述图片后重发,会话不中断。
- **本工具**(离线层)是兜底:proxy 没开时已经中毒的会话,直接外科手术式编辑 transcript,
  把 image block 原地替换成文本占位,对话上下文完整保留,会话复活。

两层互补:proxy 让新会话不中毒;repair 救已中毒的旧会话。

## 为什么 hook 做不到这个

Claude Code 的 hook 只能注入文本(`additionalContext`)或 deny 工具调用,**不能编辑对话历史**。
而 image block 住在客户端的 transcript 文件里,只有直接改文件才能剜掉它。所以在线靠 proxy,
事后靠本脚本。

## 用法

```bash
# 只报告,不改:列出所有含 image block 的会话及数量
python3 repair/visionpower_repair.py --scan

# 自动找最近一个含 image block 的会话并修复(带备份)
python3 repair/visionpower_repair.py --auto

# 修复指定会话
python3 repair/visionpower_repair.py <path/to/session.jsonl>

# 只模拟,不改(--auto 或指定路径时都可加)
python3 repair/visionpower_repair.py --auto --dry-run
```

## 修复后如何恢复会话

脚本改的是磁盘上的 transcript。Claude Code 在内存里持着当前会话,所以:

1. 退出卡死的 Claude Code 实例(Ctrl+C);
2. 重新运行:`claude --resume <sessionId>`(sessionId 是 .jsonl 文件名去掉扩展名);
3. 会话带着完整上下文继续,不再 400。

## 安全性

- 每次修复前先把原文件完整备份到 `<session>.jsonl.bak.<mtime>`,可随时回滚;
- 只替换 image block,消息结构、uuid、时间戳、其余内容全部保留;
- 解析失败的行原样保留,绝不破坏文件;
- 默认只处理含 `"type":"image"` 的行(快路径),无图片的会话零影响。

## 与 rescue-proxy 的分工

| 场景 | 谁来救 |
|---|---|
| 新会话,proxy 在跑 | proxy 实时救,无需本工具 |
| 旧会话,proxy 没开过,已中毒 | 本工具离线救 |
| proxy 在跑但豆包挂了 | proxy 优雅降级(塞占位),会话不砖;若仍想还原图片内容,事后用本工具 + 重新分析 |

## 安装位置

本脚本同时挂在 `~/.claude/hooks/visionpower_repair.py`(符号链接指向本文件),便于从 hooks
路径直接调用。改本文件即两边同步。