#!/usr/bin/env python3
"""visionpower_repair — 卡死会话的"事后救援"。

为什么需要它:
  当 Read 工具被用来读 PDF/图片时,会把页面渲染成 base64 image content block
  写进会话历史(transcript .jsonl)。如果当前模型不支持图片输入(如 glm-5.2:cloud),
  此后每一轮 API 调用都会带着这个 image block → 全部 400 → 会话"卡死"。
  /clear 会丢掉整段重要对话,/compact 也会因为重发图片而 400。
  hook 只能注入文本或 deny 工具调用,**不能编辑历史**,所以预防靠 hook,
  事后救援只能靠这个脚本直接改 transcript 文件。

它做什么:
  扫描一个会话 .jsonl,把每个 image content block 原地替换成文本占位
  (消息结构、uuid、时间戳、其余内容全部保留),先备份原文件到 .bak。
  修复后,退出 Claude Code 并 `claude --resume <sessionId>` 即可带着完整上下文继续。

用法:
  python3 visionpower_repair.py --scan            # 只报告,不改:列出各会话 image block 数
  python3 visionpower_repair.py <session.jsonl>   # 修复指定会话
  python3 visionpower_repair.py --auto            # 自动找最近一个含 image block 的会话并修复
  python3 visionpower_repair.py --auto --dry-run  # 找到但只报告不改
  python3 visionpower_repair.py --auto --cwd /abs/path   # 只在该 cwd 对应的 project 里找,避免修错会话
  python3 visionpower_repair.py --scan --project -Users-me-proj   # 限定某个 encoded project 目录

注意:修复的是磁盘上的历史文件。Claude Code 在内存里持有当前会话,所以
正在运行的那个卡死实例要先退出,再 --resume 才会加载修复后的历史。

触发方式:本脚本是**手动**离线救援(会话卡死后你另开终端运行)。Claude Code
的 hook 没有 "API 返回 400" 事件,无法自动触发;在线实时救生靠 rescue-proxy。
可以用根目录 install.sh 把本脚本软链到 ~/.claude/hooks/visionpower_repair.py 方便调用。
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

PROJECTS_ROOT = Path.home() / ".claude" / "projects"

PLACEHOLDER = (
    "[visionpower-repair: 已剥离一个 image content block ({media}, {kb}) —— "
    "原为 Read 渲染出的图片/PDF 页,已移除以解除不支持视觉的模型的 400 卡死。"
    "如需该图内容,请改用 pdftotext 抽文本或 mcp__visionpro__describe_image 重新分析。]"
)


def _img_kb(block: dict) -> str:
    src = block.get("source", {}) or {}
    data = src.get("data", "") or ""
    return f"{len(str(data)) // 1024} KB"


def _strip_images_in_content(content):
    """递归把 content 数组里的 image block 换成文本占位。返回 (新content, 剥离数)。"""
    n = 0
    if not isinstance(content, list):
        return content, 0
    new = []
    for block in content:
        if not isinstance(block, dict):
            new.append(block)
            continue
        if block.get("type") == "image":
            media = (block.get("source", {}) or {}).get("media_type", "image/?")
            new.append({"type": "text", "text": PLACEHOLDER.format(media=media, kb=_img_kb(block))})
            n += 1
            continue
        # tool_result 可能再把 image 嵌在它自己的 content 里
        if block.get("type") == "tool_result" and isinstance(block.get("content"), list):
            sub, sn = _strip_images_in_content(block["content"])
            block = dict(block)
            block["content"] = sub
            n += sn
        new.append(block)
    return new, n


def repair_file(path: Path, dry_run: bool = False) -> tuple[int, int]:
    """修复单个 .jsonl。返回 (总行数, 剥离 image 数)。"""
    total = stripped = 0
    out_lines: list[str] = []
    raw = path.read_text(encoding="utf-8")
    for line in raw.splitlines():
        total += 1
        if not line.strip():
            out_lines.append(line)
            continue
        if '"type":"image"' not in line and '"type": "image"' not in line:
            out_lines.append(line)  # 快路径:99% 的行不含图片,原样保留
            continue
        try:
            obj = json.loads(line)
        except Exception:
            out_lines.append(line)  # 解析失败不动,避免破坏文件
            continue
        msg = obj.get("message")
        if isinstance(msg, dict):
            new_content, sn = _strip_images_in_content(msg.get("content"))
            if sn:
                msg["content"] = new_content
                stripped += sn
        out_lines.append(json.dumps(obj, ensure_ascii=False))

    if dry_run:
        return total, stripped

    bak = path.with_suffix(path.suffix + f".bak.{int(path.stat().st_mtime)}")
    bak.write_text(raw, encoding="utf-8")
    path.write_text("\n".join(out_lines) + "\n", encoding="utf-8")
    os.chmod(path, 0o600)
    return total, stripped


def encode_project_dir(cwd: str) -> str:
    """Encode a cwd path the way Claude Code names project transcript dirs:
    absolute path with path separators replaced by '-'. e.g.
    /Users/me/proj -> -Users-me-proj"""
    return cwd.replace("\\", "/").rstrip("/").replace("/", "-")


def iter_session_files(project: str | None = None):
    """Yield session .jsonl files. If `project` is given (an encoded project
    dir name, or a raw cwd path), restrict to that one project folder -- so
    --auto doesn't accidentally repair a session from a different project."""
    if not PROJECTS_ROOT.exists():
        return
    if project:
        # If it looks like a filesystem path (absolute, or it exists), treat
        # it as a raw cwd and encode it into a project dir name. Otherwise
        # assume it's already an encoded project dir name.
        p = Path(project).expanduser()
        if p.is_absolute() or p.exists():
            project = encode_project_dir(str(p.resolve()))
        proj = PROJECTS_ROOT / project
        if proj.is_dir():
            yield from proj.glob("*.jsonl")
        return
    for proj in PROJECTS_ROOT.iterdir():
        if not proj.is_dir():
            continue
        for f in proj.glob("*.jsonl"):
            yield f


def count_images(path: Path) -> int:
    try:
        txt = path.read_text(encoding="utf-8")
    except Exception:
        return 0
    return txt.count('"type":"image"') + txt.count('"type": "image"')


def cmd_scan(project: str | None = None) -> int:
    rows = []
    for f in iter_session_files(project):
        n = count_images(f)
        if n:
            rows.append((f.stat().st_mtime, n, f))
    if not rows:
        print("没有发现含 image block 的会话。")
        return 0
    rows.sort(reverse=True)
    print(f"{'image块数':>8}  {'会话文件'}")
    for _, n, f in rows:
        print(f"{n:>8}  {f}")
    scope = f" (project={project})" if project else ""
    print(f"\n共 {len(rows)} 个会话含 image block{scope}。修复:visionpower_repair.py <文件> 或 --auto [--cwd <path>]")
    return 0


def cmd_auto(dry_run: bool, project: str | None = None) -> int:
    cand = [(f.stat().st_mtime, f) for f in iter_session_files(project) if count_images(f) > 0]
    if not cand:
        print("没有发现含 image block 的会话,无需修复。")
        return 0
    cand.sort(reverse=True)
    _, target = cand[0]
    scope = f" (project={project})" if project else ""
    print(f"目标会话(最近修改、含 image block{scope}):\n  {target}\n")
    return repair_and_report(target, dry_run=dry_run)


def repair_and_report(path: Path, dry_run: bool = False) -> int:
    before = count_images(path)
    if before == 0:
        print(f"该会话不含 image block,无需修复: {path}")
        return 0
    total, stripped = repair_file(path, dry_run=dry_run)
    after = count_images(path)
    verb = "将剥离" if dry_run else "已剥离"
    bk = "" if dry_run else f",已备份原文件(.bak.*)"
    print(f"{verb} {stripped} 个 image block(共 {total} 行,修复前 {before} → 修复后 {after}{bk})。")
    if not dry_run and after == 0:
        sid = path.stem
        print(f"\n修复完成。恢复步骤:\n"
              f"  1. 退出当前卡死的 Claude Code 实例;\n"
              f"  2. 重新运行: claude --resume {sid}\n"
              f"  3. 会话带着完整上下文继续,不再 400。")
    return 0 if after == 0 else 1


def _opt_value(args, name):
    """Return the value of a --name <value> option from args, or None."""
    if name in args:
        i = args.index(name)
        if i + 1 < len(args):
            return args[i + 1]
    return None


def main() -> int:
    args = sys.argv[1:]
    if not args or args[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    # --project <encoded-dir-or-cwd> and --cwd <path> both restrict scope to
    # one Claude Code project, so --auto targets the session you actually
    # care about instead of the globally most-recent one.
    project = _opt_value(args, "--project") or _opt_value(args, "--cwd")
    if args[0] == "--scan":
        return cmd_scan(project=project)
    if args[0] == "--auto":
        return cmd_auto(dry_run="--dry-run" in args, project=project)
    path = Path(args[0]).expanduser().resolve()
    if not path.exists():
        print(f"找不到文件: {path}", file=sys.stderr)
        return 2
    return repair_and_report(path, dry_run="--dry-run" in args)


if __name__ == "__main__":
    sys.exit(main())