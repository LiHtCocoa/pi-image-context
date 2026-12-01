#!/usr/bin/env python3
"""slim-session.py — 把历史 pi 会话文件瘦身到「能重新发出去」的大小。

背景：pi 每次请求都要把当前上下文整个上行。minipc 到 cliproxy 的上行实测 ~150-200 KB/s，
一个 21.6 MB 上下文的会话（21.6MB / 150KBps ≈ 2.4 分钟）会被 nginx 的 60s 级超时掐掉，
表现就是 pi 里反复 `Connection error.` / `Aborted after 2 retry attempts`。

做法：只动「内容」，不动结构——
  * 每条 message 的内容块（text / thinking / toolCall.arguments / toolResult 文本）超过 LIMIT 就
    截成 head + 尾 + 一行标记，标记里写明原长度和备份文件名，方便事后翻原文；
  * 最近 KEEP 条 message 原样保留（当前上下文不受影响）；
  * parentId / id / timestamp / usage 等一律不动，DCP 的 context_edit 条目也不动。

用法：
  python3 slim-session.py <session.jsonl> [--limit 4000] [--keep 30] [--apply]

不给 --apply 就只是试算（打印会瘦到多少），不动文件。--apply 时先写 <file>.bak-<时间戳>。
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import time

TEXT_KEYS = ("text", "thinking", "arguments")

def make_marker(n: int, bak: str, lineno: int) -> str:
    """截断标记：纯函数，写进内容里方便事后翻原文。"""
    return f"\n\n…[recovered v1: 原 {n} 字符已截断，完整原文见 {bak} 第 {lineno} 行]…\n\n"


def truncate(s, limit, bak, lineno):
    """长字符串 → head + 标记 + tail；返回 (新串, 是否改动)。"""
    if not isinstance(s, str) or len(s) <= limit:
        return s, False
    head = int(limit * 0.65)
    tail = limit - head
    marker = make_marker(len(s), bak, lineno)
    return s[:head] + marker + s[-tail:], True


def slim_block(block, limit, bak, lineno):
    """就地截断一个内容块，返回节省的字符数。"""
    if not isinstance(block, dict):
        return 0
    saved = 0
    for k in TEXT_KEYS:
        v = block.get(k)
        if isinstance(v, str):
            new, changed = truncate(v, limit, bak, lineno)
            if changed:
                saved += len(v) - len(new)
                block[k] = new
    # 嵌套（例如 toolResult 里的结构）
    for v in list(block.values()):
        if isinstance(v, dict):
            saved += slim_block(v, limit, bak, lineno)
        elif isinstance(v, list):
            for b in v:
                saved += slim_block(b, limit, bak, lineno)
    return saved


def slim_entry(obj, limit, bak, lineno):
    m = obj.get("message")
    if not isinstance(m, dict):
        return 0
    c = m.get("content")
    saved = 0
    if isinstance(c, list):
        for b in c:
            saved += slim_block(b, limit, bak, lineno)
    elif isinstance(c, str):
        new, changed = truncate(c, limit, bak, lineno)
        if changed:
            saved += len(c) - len(new)
            m["content"] = new
    return saved


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("session")
    ap.add_argument("--limit", type=int, default=4000, help="单块保留的最大字符数（默认 4000）")
    ap.add_argument("--keep", type=int, default=30, help="最近多少条 message 原样保留（默认 30）")
    ap.add_argument("--apply", action="store_true", help="真正写盘（默认只试算）")
    a = ap.parse_args()

    path = os.path.expanduser(a.session)
    if not os.path.isfile(path):
        print(f"找不到会话文件：{path}", file=sys.stderr)
        return 2

    before = os.path.getsize(path)
    bak = f"{path}.bak-{time.strftime('%Y%m%d-%H%M%S')}"

    with open(path, encoding="utf-8", errors="replace") as fh:
        lines = fh.read().splitlines()

    parsed = []
    msg_lines = []
    for i, line in enumerate(lines):
        s = line.strip()
        o = None
        if s:
            try:
                o = json.loads(s)
            except ValueError:
                o = None
        parsed.append(o)
        if isinstance(o, dict) and o.get("type") == "message":
            msg_lines.append(i)

    keep_set = set()
    if a.keep > 0 and msg_lines:
        keep_set = set(msg_lines[-a.keep :])
    keep_from = min(keep_set) + 1 if keep_set else 0

    saved_total = 0
    touched = 0
    out = []
    bakname = os.path.basename(bak)
    for i, (line, o) in enumerate(zip(lines, parsed, strict=False)):
        if o is None or i in keep_set:
            out.append(line)
            continue
        saved = slim_entry(o, a.limit, bakname, i + 1)
        if saved:
            saved_total += saved
            touched += 1
            out.append(json.dumps(o, ensure_ascii=False))
        else:
            out.append(line)

    body = ("\n".join(out) + "\n").encode("utf-8")
    print(f"文件：{path}")
    print(f"  条目 {len(lines)}，其中 message {len(msg_lines)}；原样保留最近 {len(keep_set)} 条（自第 {keep_from} 行起）")
    print(f"  改动条目 {touched}")
    print(
        f"  体积 {before / 1048576.0:.2f} MB → 约 {len(body) / 1048576.0:.2f} MB"
        f"（省 {saved_total / 1048576.0:.2f} MB）"
    )

    if not a.apply:
        print("  （试算，未写盘；加 --apply 生效）")
        return 0

    shutil.copy2(path, bak)
    tmp = path + ".tmp"
    with open(tmp, "wb") as fh:
        fh.write(body)
    os.replace(tmp, path)
    print(f"  已写盘，备份：{bak}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
