# -*- coding: utf-8 -*-
"""生成 sherpa-onnx KWS 的 keywords.txt（拼音：声母 + 韵母）。

输入文件 kw_raw.txt 每行一条，例如：
    你好小杨 :3.0 #0.35 @你好小杨
输出形如：
    n ǐ h ǎo x iǎo y áng :3.0 #0.35 @你好小杨

用法：python make_keywords.py <tokens.txt> <输出文件>
"""
import io
import os
import sys

from pypinyin import Style, pinyin

from paths import ensure_data_dir, path_in_data, write_atomic

ensure_data_dir()

INITIALS = [
    "zh", "ch", "sh",
    "b", "p", "m", "f", "d", "t", "n", "l",
    "g", "k", "h", "j", "q", "x", "r", "z", "c", "s",
    "y", "w",
]


def split_syllable(syl):
    """jiǎ -> ['j', 'iǎ']；zhōng -> ['zh', 'ōng']；ǎn -> ['ǎn']"""
    for ini in INITIALS:
        if syl.startswith(ini) and len(syl) > len(ini):
            return [ini, syl[len(ini):]]
    return [syl]


def phrase_tokens(phrase):
    toks = []
    for ch in phrase:
        py = pinyin(ch, style=Style.TONE, heteronym=False, errors="ignore")
        if not py or not py[0]:
            raise ValueError("无法取到拼音: %r" % ch)
        for syl in py[0]:
            toks.extend(split_syllable(syl))
    return toks


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        return 2
    tokens_path, out_path = sys.argv[1], sys.argv[2]
    # 唤醒词源在数据目录（用户改过），不在包内。
    raw_path = path_in_data("kw_raw.txt")
    if not os.path.exists(raw_path):
        raw_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "kw_raw.txt")

    known = set()
    with io.open(tokens_path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                known.add(line.split()[0])

    results = []
    with io.open(raw_path, "r", encoding="utf-8-sig") as f:
        for raw in f:
            raw = raw.strip()
            if not raw or raw.startswith("#"):
                continue
            words, extras = [], []
            for part in raw.split():
                if part.startswith((":", "#", "@")):
                    extras.append(part)
                else:
                    words.append(part)
            phrase = "".join(words).replace("_", " ").strip()
            if not phrase:
                continue
            toks = phrase_tokens(phrase)
            missing = [t for t in toks if t not in known]
            if missing:
                print("[warn] token 不在表里: %s（词 %s）" % (missing, phrase))
            line_out = " ".join(toks + extras)
            results.append(line_out)
            print("%s -> %s" % (phrase, line_out))

    # 原子写：keywords.txt 可能是随包分发的（npm 安装时是硬链接到 store），
    # 原地写会污染整个 pnpm store。
    write_atomic(out_path, "\n".join(results) + "\n")
    print("已写出 %s（%d 条）" % (out_path, len(results)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
