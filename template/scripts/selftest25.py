# -*- coding: utf-8 -*-
"""四层记忆框架 · 25 题自测（全部为虚构数据，不含任何真实个人信息）

题目在 data/eval25.json（25 条，自定义 eval 格式，可直接配 eval_memory.py 使用）。
识海 = 官方 15 条合成样本 + 本脚本 EXTRA_FACTS 的 10 条虚构事实。

用法：
  python scripts/selftest25.py
  python scripts/selftest25.py --verbose --json
  python scripts/selftest25.py --state-dir <目录>   # 额外保存测试识海，便于用 eval_memory.py 复核
"""
from __future__ import annotations

import argparse
import json
import tempfile
from pathlib import Path

import memory as mem
import eval_memory as ev

ROOT = Path(__file__).resolve().parent.parent
QUESTIONS_FILE = ROOT / 'data' / 'eval25.json'

# 在官方 15 条合成样本之外追加的 10 条虚构事实（第 16–25 题）
EXTRA_FACTS = [
    ("小鲸鱼养了一只叫豆包的小狗", "normal", ["宠物", "狗"], "self"),
    ("最喜欢的颜色是墨绿色", "normal", ["颜色", "喜好"], "self"),
    ("第一次学会做的菜是番茄炒蛋", "normal", ["做饭", "第一次"], "self"),
    ("姐姐住在杭州", "normal", ["家人", "城市"], "self"),
    ("常用手机号的尾号是4821", "normal", ["号码", "联系方式"], "self"),
    ("上次考试考了87分", "normal", ["考试", "成绩"], "self"),
    ("每周四晚上去游泳", "normal", ["运动", "游泳"], "self"),
    ("书架上的《百年孤独》还没读完", "normal", ["书", "阅读"], "self"),
    ("阿哲推荐了巷口的那家面馆", "normal", ["朋友", "餐馆"], "self"),
    ("下个月的旅行计划是去大理看洱海", "normal", ["旅行", "计划"], "self"),
]


def build_selftest_graph(state_dir_hint: str) -> dict:
    """官方 15 条 + 追加 10 条，全部是虚构人物“小鲸鱼”的数据。"""
    g = ev.build_demo_graph()
    for text, level, tags, source in EXTRA_FACTS:
        mem.add_node(g, text, level, tags, source, state_dir_hint=state_dir_hint)
    return g


def main() -> int:
    ap = argparse.ArgumentParser(description='四层记忆框架 25 题自测（虚构数据）')
    ap.add_argument('--state-dir', default='', help='可选：把 25 条测试识海额外保存到这个目录')
    ap.add_argument('--top', type=int, default=5)
    ap.add_argument('--verbose', action='store_true')
    ap.add_argument('--json', action='store_true', help='在结果后追加机器可读 JSON')
    args = ap.parse_args()

    questions = [(str(x['q']), str(x['expect'])) for x in
                 json.loads(QUESTIONS_FILE.read_text(encoding='utf-8'))]
    if len(questions) != 25:
        raise SystemExit(f'题库应为 25 题，实际 {len(questions)} 题：{QUESTIONS_FILE}')

    with tempfile.TemporaryDirectory(prefix='mindgraph_selftest25_') as td:
        g = build_selftest_graph(td)
        if args.state_dir:
            sd = Path(args.state_dir)
            mem.save(sd, g)
            print(f'测试识海已写入：{sd / "mind_graph.json"}（{len(g["nodes"])} 个节点）')
        print(f'题库：{QUESTIONS_FILE}（{len(questions)} 题）')
        result = ev.run_eval(g, questions, args.top, args.verbose)

    if args.json:
        print(json.dumps(result, ensure_ascii=False))
    return 0 if result['hit'] == result['total'] else 1


if __name__ == '__main__':
    raise SystemExit(main())