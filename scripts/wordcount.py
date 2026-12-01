# -*- coding: utf-8 -*-
"""
统一字数统计口径（仅使用标准库）。

计数单元：
  - 汉字 / 日文假名 / 韩文：每个字符算 1
  - 英文、拉丁、希腊、西里尔单词：每个单词算 1
  - 数字串：每串算 1（含小数、千分位、百分比、紧贴单位、日期）
  - 公式：每条算 1（$...$、$$...$$、\\(...\\)、\\[...\\]、latex/math/tex 代码块）

不计：
  - 中英文标点、括号引号、符号、emoji
  - Markdown 标记、HTML 标签、图片（含 alt）、URL、脚注引用标记
  - 链接文字计入，脚注定义正文计入，代码块内容按普通文本计入
"""

import html
import re

# 代码块与行内代码
FENCE_RE = re.compile(
    r"(?P<fence>`{3,}|~{3,})(?P<info>[^\n]*)\n(?P<body>[\s\S]*?)\n?[ \t]*(?P=fence)",
    re.M,
)
INLINE_CODE_RE = re.compile(r"`([^`\n]*)`")

# 计数单元
HAN_RE = re.compile(
    r"[\u3007\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U0002FA1F]"
)
KANA_RE = re.compile(r"[\u3041-\u3096\u30a1-\u30fa\u31f0-\u31ff]")
HANGUL_RE = re.compile(r"[\uac00-\ud7af]")
WORD_RE = re.compile(
    r"[A-Za-z\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u024f\u0370-\u03ff\u0400-\u04ff]"
    r"+(?:['’-][A-Za-z\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u024f\u0370-\u03ff\u0400-\u04ff]+)*"
)
MIXED_WORD_RE = re.compile(r"[A-Za-z]+\d+[A-Za-z0-9]*")
DATE_RE = re.compile(r"\d{4}[-/.]\d{1,2}[-/.]\d{1,2}")
NUMBER_RE = re.compile(r"[-+]?\d+(?:[.,:]\d+)*(?:%|‰|℃|°C)?(?:[A-Za-z]+)?")

MATH_LANGS = {"latex", "math", "tex", "katex"}


def _count_plain_text(text):
    """对纯文本计数：日期、数字、单词、汉字、假名、韩文。"""
    if not text:
        return 0

    dates = DATE_RE.findall(text)
    text = DATE_RE.sub(" ", text)

    # MP3、H2O、iPhone15 这类字母数字混合词按一个词处理
    mixed = MIXED_WORD_RE.findall(text)
    text = MIXED_WORD_RE.sub(" ", text)

    numbers = NUMBER_RE.findall(text)
    text = NUMBER_RE.sub(" ", text)

    words = WORD_RE.findall(text)
    text = WORD_RE.sub(" ", text)

    han = HAN_RE.findall(text)
    kana = KANA_RE.findall(text)
    hangul = HANGUL_RE.findall(text)

    return (
        len(dates)
        + len(mixed)
        + len(numbers)
        + len(words)
        + len(han)
        + len(kana)
        + len(hangul)
    )


def count_content_units(content):
    """统计 Markdown / 纯文本的内容字数。"""
    if not content:
        return 0

    text = str(content).replace("\r\n", "\n").replace("\r", "\n")

    formulas = 0
    code_blocks = []
    inline_codes = []

    text = re.sub(r"<!--[\s\S]*?-->", " ", text)

    # 先提取代码：数学代码块算公式，其余代码块按普通文本
    def fence_repl(match):
        nonlocal formulas
        info = (match.group("info") or "").strip()
        lang = info.split()[0].strip("{}").lower() if info else ""
        body = match.group("body") or ""
        if lang in MATH_LANGS:
            formulas += 1
        else:
            code_blocks.append(body)
        return " "

    text = FENCE_RE.sub(fence_repl, text)

    def inline_repl(match):
        inline_codes.append(match.group(1))
        return " "

    text = INLINE_CODE_RE.sub(inline_repl, text)

    # 图片整体排除（含 alt 与 URL）
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", text)
    text = re.sub(r"<img\b[^>]*>", " ", text, flags=re.I)

    # 公式：每条算 1
    def formula_repl(match):
        nonlocal formulas
        formulas += 1
        return " "

    text = re.sub(r"\$\$[\s\S]*?\$\$", formula_repl, text)
    text = re.sub(r"\\\[[\s\S]*?\\\]", formula_repl, text)
    text = re.sub(r"\\\([\s\S]*?\\\)", formula_repl, text)
    text = re.sub(r"(?<!\\)\$[^$\n]+\$", formula_repl, text)

    # 链接保留文字，去掉 URL；HTML 标签去掉但保留内部文字
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"\[\^[^\]]+\]", "", text)
    text = re.sub(r"^\[\^[^\]]+\]:\s*", "", text, flags=re.M)
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"https?://\S+", " ", text)

    # Markdown 结构标记
    text = re.sub(r"^\s*\|?[-:| \t]+\|?\s*$", " ", text, flags=re.M)
    text = re.sub(r"^\s{0,3}#{1,6}\s+", "", text, flags=re.M)
    text = re.sub(r"^\s*[-*+]\s+", "", text, flags=re.M)
    text = re.sub(r"^\s*\d+\.\s+", "", text, flags=re.M)
    text = re.sub(r"^\s*>\s?", "", text, flags=re.M)
    text = re.sub(r"^\s*(?:[-*_]\s*){3,}$", " ", text, flags=re.M)
    text = text.replace("|", " ")
    text = re.sub(r"[*_~]{1,3}", "", text)
    text = re.sub(r"\\([\\`*{}\[\]()#+\-.!_>])", r"\1", text)
    text = html.unescape(text)

    total = _count_plain_text(text) + formulas
    for code in code_blocks:
        total += _count_plain_text(code)
    for code in inline_codes:
        total += _count_plain_text(code)
    return total


if __name__ == "__main__":
    import sys

    print(count_content_units(sys.stdin.read()))
