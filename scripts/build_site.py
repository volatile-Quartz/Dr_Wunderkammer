# -*- coding: utf-8 -*-
"""
构建 Dr_Wunderkammer 静态站点。

从 posts/ 下的 Markdown 与 posts/index.json 生成：
  _site/
    index.html            自定义前端入口
    assets/               前端样式与脚本
    404.html              Pages 兜底
    viewer.html           旧版单篇渲染器（兼容旧链接）
    feed.xml              原 RSS
    posts/**/*.md         原文（前端按需拉取）
    data/posts.json       文章元数据 + 摘要
    data/search.json      全文检索索引（按需加载）

用法：
  python3 scripts/build_site.py --out _site
仅使用标准库，供 GitHub Actions 直接调用。
"""

import argparse
import json
import os
import re
import shutil
import sys
from datetime import datetime, timezone

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
POSTS_DIR = os.path.join(ROOT, "posts")
INDEX_FILE = os.path.join(POSTS_DIR, "index.json")
SITE_DIR = os.path.join(ROOT, "site")

MATH_BLOCK_RE = re.compile(r"\$\$[\s\S]*?\$\$")
MATH_INLINE_RE = re.compile(r"\$[^$\n]+\$")
MATH_PAREN_RE = re.compile(r"\\\([\s\S]*?\\\)")
FENCE_RE = re.compile(r"```[\s\S]*?```")
IMAGE_RE = re.compile(r"!\[[^\]]*\]\([^)]*\)")
LINK_RE = re.compile(r"\[([^\]]*)\]\([^)]*\)")
RAW_HTML_RE = re.compile(r"<[^>]+>")
HEADING_RE = re.compile(r"^\s{0,3}#{1,6}\s*", re.M)
FN_DEF_RE = re.compile(r"^\[\^[^\]]+\]:.*$", re.M)
FN_REF_RE = re.compile(r"\[\^[^\]]+\]")
MD_MARKS_RE = re.compile(r"[*_`>|]")


def strip_markdown(md):
    """把 Markdown 压成用于摘要/检索的纯文本。"""
    text = FENCE_RE.sub(" ", md)
    text = MATH_BLOCK_RE.sub(" ", text)
    text = MATH_PAREN_RE.sub(" ", text)
    text = MATH_INLINE_RE.sub(" ", text)
    text = IMAGE_RE.sub(" ", text)
    text = LINK_RE.sub(r"\1", text)
    text = RAW_HTML_RE.sub(" ", text)
    text = FN_DEF_RE.sub(" ", text)
    text = FN_REF_RE.sub(" ", text)
    text = HEADING_RE.sub("", text)
    text = MD_MARKS_RE.sub(" ", text)
    text = text.replace("\u3000", " ")
    text = re.sub(r"\s+", " ", text)
    return text.strip()


def first_heading(md):
    m = re.search(r"^\s{0,3}#\s+(.+)$", md, re.M)
    return m.group(1).strip() if m else ""


def parse_date_fields(title):
    """返回 (start_date, end_date, date_label)。"""
    m = re.search(
        r"（(\d{4})\.(\d{1,2})\.(\d{1,2})\s*[-–—]\s*(\d{4})\.(\d{1,2})\.(\d{1,2})）",
        title,
    )
    if m:
        a = "%04d-%02d-%02d" % (int(m.group(1)), int(m.group(2)), int(m.group(3)))
        b = "%04d-%02d-%02d" % (int(m.group(4)), int(m.group(5)), int(m.group(6)))
        return a, b, "%s – %s" % (a.replace("-", "."), b.replace("-", "."))

    m = re.search(r"（(\d{4})\.(\d{1,2})\.(\d{1,2})\s*[-–—]\s*(\d{1,2})\.(\d{1,2})）", title)
    if m:
        y = int(m.group(1))
        a = "%04d-%02d-%02d" % (y, int(m.group(2)), int(m.group(3)))
        b = "%04d-%02d-%02d" % (y, int(m.group(4)), int(m.group(5)))
        return a, b, "%s – %s" % (a.replace("-", "."), b.replace("-", "."))

    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", title)
    if m:
        d = "%s-%s-%s" % (m.group(1), m.group(2), m.group(3))
        return d, d, d.replace("-", ".")

    m = re.search(r"(\d{4})年(\d{1,2})月", title)
    if m:
        d = "%04d-%02d" % (int(m.group(1)), int(m.group(2)))
        return d + "-01", d + "-28", d.replace("-", ".")

    return "", "", ""


def parse_week(title):
    m = re.search(r"第\s*(\d+)\s*周", title)
    return int(m.group(1)) if m else 0


def parse_anchor(title):
    """札记锚点 = 周记标题日期括号之后的部分。"""
    m = re.match(r"^第\s*\d+\s*周\s*（[^）]*）\s*(.*)$", title)
    if not m:
        return ""
    anchor = m.group(1).strip()
    anchor = re.sub(r"^[·・,，、;；\s]+", "", anchor)
    return anchor


def parse_seq(filename):
    m = re.match(r"^(\d+)_", filename)
    return int(m.group(1)) if m else 0


def guess_year(collection, title, date_start):
    # 单年份合集以合集名为准（跨年周记归入所属年份）
    m = re.match(r"Diary-(\d{4})$", collection)
    if m:
        return int(m.group(1))
    # 跨年合集（如 Diary-2002-2003）按篇目标题归年
    m = re.search(r"Diary-(\d{4})-(\d{4})", collection)
    if m:
        tm = re.search(r"(19|20)\d{2}", title)
        if tm:
            return int(tm.group(0))
        return int(m.group(1))
    m = re.search(r"(19|20)\d{2}", title)
    if m:
        return int(m.group(0))
    if date_start:
        return int(date_start[:4])
    return 0


def year_label(year):
    return str(year) if year else "专题"


# ==================== 札记提取 ====================

NOTE_TAG_RE = re.compile(r"<note\b([^>]*)>([\s\S]*?)</note>", re.I)
TITLE_ATTR_RE = re.compile(r"title\s*=\s*(?:\"([^\"]*)\"|'([^']*)')", re.I)
ANCHOR_SPLIT_RE = re.compile(r"[；;、,，与和及/]")
MATCH_STRIP_RE = re.compile(r"[\s\-_·・—–~～（）()《》「」“”\"'.,:：;；/]")


def split_anchor_parts(anchor):
    return [p.strip() for p in ANCHOR_SPLIT_RE.split(anchor) if len(p.strip()) >= 2]


def normalize_for_match(text):
    text = re.sub(r"<[^>]+>", "", text)
    text = re.sub(r"\$[^$]*\$", "", text)
    return MATCH_STRIP_RE.sub("", text).lower()


def part_matches(part, text):
    needle = normalize_for_match(part)
    if not needle or not text:
        return False
    if needle in text:
        return True
    # 容忍标题与正文的轻微改写，如「圣瓦伦丁节」对应正文「圣瓦伦丁日」
    for cut in (1, 2):
        if len(needle) - cut >= 3 and needle[:-cut] in text:
            return True
    return False


def collect_list_items(lines):
    """收集顶层 Markdown 列表项，保持原文顺序。"""
    items = []
    i = 0
    while i < len(lines):
        m = re.match(r"^[-*+]\s+(.*)$", lines[i])
        if not m:
            i += 1
            continue
        order = i
        buf = [m.group(1)]
        i += 1
        while i < len(lines):
            nxt = lines[i]
            if (
                re.match(r"^[-*+]\s+", nxt)
                or re.match(r"^#{1,6}\s+", nxt)
                or nxt.strip() in ("", "---")
                or nxt.lstrip().startswith("<note")
            ):
                break
            buf.append(nxt)
            i += 1
        items.append({"order": order, "kind": "li", "head": "", "text": "\n".join(buf).strip()})
    return items


def collect_sections(lines):
    """收集 h2-h4 小节，供以标题承载札记的写法使用。"""
    sections = []
    for i, line in enumerate(lines):
        m = re.match(r"^(#{2,4})\s+(.*)$", line)
        if not m:
            continue
        level = len(m.group(1))
        j = i + 1
        buf = []
        while j < len(lines):
            nxt = re.match(r"^(#{1,6})\s+", lines[j])
            if nxt and len(nxt.group(1)) <= level:
                break
            buf.append(lines[j])
            j += 1
        sections.append(
            {"order": i, "kind": "hd", "head": m.group(2), "text": "\n".join(buf).strip()}
        )
    return sections


def parse_note_titles(title):
    """从周记 H1 标题中取出分号分隔的固定札记标题。"""
    anchor = parse_anchor(title)
    if not anchor:
        return []
    return [t.strip() for t in re.split(r"[；;]", anchor) if t.strip()]


def extract_note_blocks(md):
    """解析 <note title="...">…</note> 块，保留行号范围。"""
    blocks = []
    for m in NOTE_TAG_RE.finditer(md):
        attrs = m.group(1) or ""
        tm = TITLE_ATTR_RE.search(attrs)
        title = ""
        if tm:
            title = (tm.group(1) if tm.group(1) is not None else (tm.group(2) or "")).strip()
        body = m.group(2).strip()
        if not body:
            continue
        blocks.append(
            {
                "title": title,
                "body": body,
                "start": md[: m.start()].count("\n"),
                "end": md[: m.end()].count("\n"),
            }
        )
    return blocks


def note_candidates(md):
    """把周记拆成候选块（列表项、h2-h4 小节），用于自动定位。"""
    masked = re.sub(r"```[\s\S]*?```", lambda m: "\n" * m.group(0).count("\n"), md)
    lines = masked.split("\n")
    result = []
    for item in collect_list_items(lines) + collect_sections(lines):
        source = item["head"] if item["kind"] == "hd" else item["text"]
        result.append(
            {
                "order": item["order"],
                "kind": item["kind"],
                "text": item["text"],
                "norm": normalize_for_match(source),
            }
        )
    return result


def select_candidate(candidates, title, used_ranges):
    """为单个标题选一个尚未使用、匹配度最高的候选块。"""
    parts = split_anchor_parts(title)
    best = None
    best_key = None
    hits = 0
    for cand in candidates:
        if any(a <= cand["order"] <= b for a, b in used_ranges):
            continue
        matched = sum(1 for p in parts if part_matches(p, cand["norm"]))
        if matched == 0:
            continue
        key = (matched, len(cand["text"]))
        if best_key is None or key > best_key:
            best = cand
            best_key = key
            hits = matched
    return best, hits, len(parts)


def collect_footnote_defs(md):
    """收集完整周记里的脚注定义，供独立札记页复用。"""
    defs = {}
    lines = md.split("\n")
    i = 0
    while i < len(lines):
        m = re.match(r"^\[\^([^\]]+)\]:\s*(.*)$", lines[i])
        if not m:
            i += 1
            continue
        fid = m.group(1)
        buf = [lines[i]]
        i += 1
        while i < len(lines) and lines[i].strip() != "" and not re.match(r"^\[\^[^\]]+\]:", lines[i]):
            buf.append(lines[i])
            i += 1
        defs[fid] = "\n".join(buf)
    return defs


def append_footnote_defs(body, md):
    """把周记末尾与札记相关的脚注定义附到札记正文。"""
    if not body:
        return ""
    defs = collect_footnote_defs(md)
    refs = []
    for fid in re.findall(r"\[\^([^\]]+)\]", body):
        if fid not in refs and not re.search(r"^\[\^" + re.escape(fid) + r"\]:", body, re.M):
            refs.append(fid)
    extra = [defs[fid] for fid in refs if fid in defs]
    if extra:
        body = body.rstrip() + "\n\n" + "\n".join(extra)
    return body


def build_post_notes(md, post_title):
    """按分号标题把一篇周记拆成多篇札记。

    优先级：<note title="..."> 标签 > 无标题标签按顺序 > 按标题自动定位。
    返回 (notes, warnings)。
    """
    titles = parse_note_titles(post_title)
    if not titles:
        return [], []

    blocks = extract_note_blocks(md)
    used_ranges = [(b["start"], b["end"]) for b in blocks]
    assigned = {}
    untitled = []

    for block in blocks:
        if not block["title"]:
            untitled.append(block)
            continue
        key = normalize_for_match(block["title"])
        found = None
        for i, t in enumerate(titles):
            if i in assigned:
                continue
            if normalize_for_match(t) == key:
                found = i
                break
        if found is None:
            for i, t in enumerate(titles):
                if i in assigned:
                    continue
                nt = normalize_for_match(t)
                if key and (key in nt or nt in key):
                    found = i
                    break
        if found is None:
            untitled.append(block)
        else:
            assigned[found] = block

    for block in untitled:
        for i in range(len(titles)):
            if i not in assigned:
                assigned[i] = block
                break

    candidates = note_candidates(md)
    notes = []
    warnings = []

    for i, t in enumerate(titles):
        if i in assigned:
            body = assigned[i]["body"].strip()
            method = "tag"
        else:
            cand, hits, parts_n = select_candidate(candidates, t, used_ranges)
            if cand:
                body = cand["text"].strip()
                method = "auto"
                used_ranges.append((cand["order"], cand["order"]))
                if hits < parts_n and len(titles) > 1:
                    warnings.append(
                        {"title": t, "kind": "partial", "hits": hits, "parts": parts_n,
                         "order": cand["order"], "text": body}
                    )
            else:
                body = ""
                method = "missing"
                warnings.append(
                    {"title": t, "kind": "missing", "hits": 0,
                     "parts": len(split_anchor_parts(t)), "order": None, "text": ""}
                )

        note_words = len(re.sub(r"\s", "", strip_markdown(body))) if body else 0
        notes.append(
            {
                "t": t,
                "i": i,
                "md": append_footnote_defs(body, md) if body else "",
                "wc": note_words,
                "m": method,
            }
        )

    # 标签数量多于标题、或标题属性无法匹配时，保留为额外札记
    assigned_ids = {id(b) for b in assigned.values()}
    for block in blocks:
        if id(block) in assigned_ids:
            continue
        t = block["title"] or ("未命名札记 %d" % (len(notes) + 1))
        if any(n["t"] == t for n in notes):
            t = t + "（续）"
        body = block["body"].strip()
        notes.append(
            {
                "t": t,
                "i": len(notes),
                "md": append_footnote_defs(body, md),
                "wc": len(re.sub(r"\s", "", strip_markdown(body))),
                "m": "tag",
            }
        )
        warnings.append(
            {"title": t, "kind": "extra", "hits": 0, "parts": 0,
             "order": block["start"], "text": body}
        )

    return notes, warnings


def load_index():
    if not os.path.exists(INDEX_FILE):
        return {}, ""
    with open(INDEX_FILE, "r", encoding="utf-8") as f:
        data = json.load(f)
    entries = {e.get("path", ""): e for e in data.get("entries", [])}
    return entries, data.get("generated_at", "")


def build_entries():
    index_map, index_generated = load_index()
    entries = []
    all_notes = []
    note_warnings = []

    for root, _dirs, files in os.walk(POSTS_DIR):
        for name in files:
            if not name.endswith(".md"):
                continue
            full = os.path.join(root, name)
            rel = os.path.relpath(full, POSTS_DIR).replace(os.sep, "/")
            with open(full, "r", encoding="utf-8") as f:
                md = f.read()

            meta = index_map.get(rel, {})
            label = meta.get("label") or "/".join(rel.split("/")[:-1])
            group, _, collection = label.partition("/")
            if not collection:
                group, collection = label, label

            title = (meta.get("title") or first_heading(md) or name).strip()
            is_index = name.startswith("00_index")
            date_start, date_end, date_label = parse_date_fields(title)
            week = parse_week(title)
            anchor = parse_anchor(title)
            seq = parse_seq(name)
            year = guess_year(collection, title, date_start)
            plain = strip_markdown(md)
            word_count = meta.get("word_count") or len(re.sub(r"\s", "", plain))
            image_count = meta.get("image_count") or 0

            post_notes = []
            if not is_index:
                post_notes, warnings = build_post_notes(md, title)
                for n in post_notes:
                    n.update(
                        {
                            "id": rel + "::" + str(n["i"]),
                            "p": rel,
                            "y": year,
                            "yl": year_label(year),
                            "w": week,
                            "d": date_label,
                            "s": seq,
                        }
                    )
                all_notes.extend(post_notes)
                note_warnings.extend([dict(w, p=rel) for w in warnings])

            entries.append(
                {
                    "p": rel,
                    "t": title,
                    "l": label,
                    "g": group,
                    "c": collection,
                    "y": year,
                    "yk": str(year) if year else "misc",
                    "yl": year_label(year),
                    "w": week,
                    "s": seq,
                    "a": anchor,
                    "nc": len(post_notes),
                    "d": date_label,
                    "ds": date_start,
                    "de": date_end,
                    "wc": int(word_count),
                    "ic": int(image_count),
                    "ex": plain[:180],
                    "idx": is_index,
                    "_text": plain,
                }
            )

    # 札记按年份、周次、篇内顺序排列
    all_notes.sort(key=lambda n: (n["y"], n["s"], n["i"]))

    # 自然阅读顺序：年份、日期/序号
    entries.sort(key=lambda e: (e["y"], e["ds"] or "", e["c"], e["s"]))

    # 为每篇文章补上同合集内的 prev/next（按序号）
    by_coll = {}
    for e in entries:
        if e["idx"]:
            continue
        by_coll.setdefault(e["l"], []).append(e)
    for _label, items in by_coll.items():
        items.sort(key=lambda e: (e["ds"] or "", e["s"]))
        for i, e in enumerate(items):
            e["prev"] = items[i - 1]["p"] if i > 0 else ""
            e["next"] = items[i + 1]["p"] if i + 1 < len(items) else ""

    content = [e for e in entries if not e["idx"]]

    stats = {
        "posts": len(content),
        "words": sum(e["wc"] for e in content),
        "images": sum(e["ic"] for e in content),
        "notes": len(all_notes),
        "collections": len({e["c"] for e in content}),
        "years": len({e["y"] for e in content if e["y"]}),
        "generated_at": index_generated
        or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }

    year_map = {}
    for e in content:
        key = e["yk"]
        item = year_map.setdefault(
            key, {"key": key, "label": e["yl"], "count": 0, "words": 0}
        )
        item["count"] += 1
        item["words"] += e["wc"]

    years = sorted(
        year_map.values(),
        key=lambda x: (x["key"] == "misc", -int(x["key"]) if x["key"].isdigit() else 0),
    )

    collections = []
    coll_map = {}
    for e in content:
        item = coll_map.setdefault(
            e["l"],
            {
                "label": e["l"],
                "group": e["g"],
                "collection": e["c"],
                "year": e["y"],
                "count": 0,
                "words": 0,
            },
        )
        item["count"] += 1
        item["words"] += e["wc"]
    collections = sorted(
        coll_map.values(), key=lambda x: (-x["year"] if x["year"] else 1, x["label"])
    )

    return entries, content, stats, years, collections, all_notes, note_warnings


def write_json(path, payload):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default="_site", help="输出目录")
    args = parser.parse_args()

    out = os.path.abspath(args.out)
    if out in (os.path.abspath("/"), ROOT):
        raise SystemExit("拒绝写入危险输出目录：%s" % out)
    if os.path.isdir(out):
        shutil.rmtree(out)
    os.makedirs(out)

    if not os.path.isdir(SITE_DIR):
        raise SystemExit("缺少 site/ 目录（前端源码）")

    entries, content, stats, years, collections, notes, note_warnings = build_entries()

    # 1. 前端静态文件
    shutil.copytree(SITE_DIR, out, dirs_exist_ok=True)

    # 2. 原 Markdown（供前端按需拉取）
    dst_posts = os.path.join(out, "posts")
    shutil.copytree(
        POSTS_DIR,
        dst_posts,
        ignore=shutil.ignore_patterns("index.json", "*.pyc", "__pycache__"),
    )

    # 3. 旧链接兼容与 RSS
    for name in ("viewer.html", "feed.xml"):
        src = os.path.join(ROOT, name)
        if os.path.exists(src):
            shutil.copy2(src, os.path.join(out, name))

    # 4. 数据
    public_entries = []
    for e in entries:
        public_entries.append({k: v for k, v in e.items() if not k.startswith("_")})

    write_json(
        os.path.join(out, "data", "posts.json"),
        {
            "generated_at": stats["generated_at"],
            "stats": stats,
            "years": years,
            "collections": collections,
            "entries": public_entries,
            "notes": notes,
        },
    )

    search_entries = [
        {
            "p": e["p"],
            "t": e["t"],
            "l": e["l"],
            "y": e["y"],
            "a": e["a"],
            "s": e["s"],
            "x": e["_text"][:60000],
        }
        for e in content
    ]
    write_json(
        os.path.join(out, "data", "search.json"),
        {"generated_at": stats["generated_at"], "entries": search_entries},
    )

    # 5. 404 兜底：hash 路由下直接回首页
    with open(os.path.join(out, "404.html"), "w", encoding="utf-8") as f:
        f.write(
            "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
            "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
            "<title>未找到 · Dr_Wunderkammer</title>"
            "<script>var p=location.pathname.split('/').filter(Boolean);"
            "location.replace('/'+(p.length>1?p[0]+'/':''));</script>"
            "</head><body><p>页面不存在，正在返回首页…</p>"
            "<p><a href=\"./\">手动返回</a></p></body></html>"
        )

    print("站点已生成：%s" % out)
    print(
        "文章 %d 篇 · %d 字 · %d 图 · %d 篇札记 · %d 个合集 · %d 个年份"
        % (
            stats["posts"],
            stats["words"],
            stats["images"],
            stats["notes"],
            stats["collections"],
            stats["years"],
        )
    )

    if note_warnings:
        print("札记待核对 %d 条：" % len(note_warnings), file=sys.stderr)
        for w in note_warnings:
            print("  [%s] %s | %s" % (w.get("kind"), w.get("p", ""), w.get("title", "")), file=sys.stderr)


if __name__ == "__main__":
    try:
        main()
    except BrokenPipeError:
        sys.exit(0)
