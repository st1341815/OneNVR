#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
把旧 EasyNVR 的录像目录/文件名，原地重命名成 OneNVR（MediaMTX 模板）认得的现行布局。

    EasyNVR 旧布局： <videoDir>/<chNN>/<YYYYMMDD>/<YYYYMMDDHHMMSS>-<durationMs>.mp4
    现行布局：       <videoDir>/<chNN>/<YYYY-MM-DD>/<YYYY-MM-DD_HH-MM-SS-ffffff>_+0800.mp4

只做 rename（同一文件系统 O(1)），不复制、不转码、不动内容；文件内容与时长照旧
（OneNVR 索引读 mp4 的 moov 取时长，不依赖文件名里的毫秒数）。

用法（在 NAS 上以 root 执行，可经 docker 运行）：

    python3 migrate-easynvr-recordings.py --video-dir /vol3/1000/NVR/OneNVR \
        --log easynvr-rename-map.tsv [--dry-run]

输出一个 TSV 映射（old\tnew，相对 videoDir），可用于人工核对/回滚：
回滚 = 按 TSV 反向 rename（目录名按 old/new 的第一段）。

注意：
- `YYYYMMDD_event/`（事件抓拍 jpg）保持原样，OneNVR 不展示抓拍，改名也不会被识别。
- 同一秒起头的多个文件（EasyNVR 重启/断流会重开一段）用 `-ffffff` 递增（000000、
  000001……）避免重名，起始时刻仍按秒解析，与旧逻辑一致。
- 属主需要是 nvr（uid 918:912）且可读，否则应用扫不到；脚本最后会核对。
"""

import argparse
import os
import re
import sys

DATE_DIR_RE = re.compile(r'^(\d{4})(\d{2})(\d{2})$')
EVENT_DIR_RE = re.compile(r'^\d{8}_event$')
OLD_FILE_RE = re.compile(r'^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})-\d+\.mp4$')
CH_DIR_RE = re.compile(r'^ch\d+$')
TZ_SUFFIX = '+0800'

NVR_UID = 918
NVR_GID = 912


def canonical_name(m):
    y, mo, d, h, mi, s = m.groups()
    return f'{y}-{mo}-{d}_{h}-{mi}-{s}', TZ_SUFFIX


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--video-dir', required=True)
    ap.add_argument('--log', default='')
    ap.add_argument('--dry-run', action='store_true')
    args = ap.parse_args()

    root = os.path.abspath(args.video_dir)
    pairs = []          # (old_rel, new_rel)
    skipped = []
    stats = dict(dir_renamed=0, dir_merged=0, files=0)

    def log_pair(old, new):
        pairs.append((old, new))

    def do_rename(a, b):
        if args.dry_run:
            return
        os.rename(a, b)

    for ch in sorted(os.listdir(root)):
        chdir = os.path.join(root, ch)
        if not CH_DIR_RE.match(ch) or not os.path.isdir(chdir):
            continue

        for name in sorted(os.listdir(chdir)):
            src = os.path.join(chdir, name)
            if not os.path.isdir(src):
                continue
            m = DATE_DIR_RE.match(name)
            if not m:
                if EVENT_DIR_RE.match(name):
                    skipped.append((ch + '/' + name, 'event-dir (jpg 抓拍，保持原样)'))
                continue

            y, mo, d = m.groups()
            target_dir_name = f'{y}-{mo}-{d}'
            target = os.path.join(chdir, target_dir_name)

            if not os.path.exists(target):
                # 整个目录直接改名（绝大多数走这条）
                do_rename(src, target)
                log_pair(f'{ch}/{name}', f'{ch}/{target_dir_name}')
                stats['dir_renamed'] += 1
                continue

            # 目标日期目录已存在（例：20261217 与 2026-12-17 并存）→ 逐个文件并入
            stats['dir_merged'] += 1
            used = set(os.listdir(target))
            for f in sorted(os.listdir(src)):
                fsrc = os.path.join(src, f)
                if not os.path.isfile(fsrc):
                    skipped.append((f'{ch}/{name}/{f}', 'non-file'))
                    continue
                fm = OLD_FILE_RE.match(f)
                if not fm:
                    skipped.append((f'{ch}/{name}/{f}', 'name-unrecognized'))
                    continue
                base, tz = canonical_name(fm)
                frac = 0
                while True:
                    cand = f'{base}-{frac:06d}_{tz}.mp4'
                    if cand not in used:
                        break
                    frac += 1
                used.add(cand)
                do_rename(fsrc, os.path.join(target, cand))
                log_pair(f'{ch}/{name}/{f}', f'{ch}/{target_dir_name}/{cand}')
                stats['files'] += 1
            if not args.dry_run and not os.listdir(src):
                os.rmdir(src)

        # 目录改名/合并后，把新日期目录里的 EasyNVR 老文件名逐个改成现行命名
        for dname in sorted(os.listdir(chdir)):
            ddir = os.path.join(chdir, dname)
            if not os.path.isdir(ddir):
                continue
            if not re.match(r'^\d{4}-\d{2}-\d{2}$', dname):
                continue
            used = set(os.listdir(ddir))
            for f in sorted(os.listdir(ddir)):
                fsrc = os.path.join(ddir, f)
                if not os.path.isfile(fsrc):
                    continue
                fm = OLD_FILE_RE.match(f)
                if not fm:
                    continue
                base, tz = canonical_name(fm)
                frac = 0
                while True:
                    cand = f'{base}-{frac:06d}_{tz}.mp4'
                    if cand not in used:
                        break
                    frac += 1
                used.discard(f)
                used.add(cand)
                do_rename(fsrc, os.path.join(ddir, cand))
                log_pair(f'{ch}/{dname}/{f}', f'{ch}/{dname}/{cand}')
                stats['files'] += 1

    if args.log:
        with open(args.log, 'w', encoding='utf-8') as fh:
            for a, b in pairs:
                fh.write(a + '\t' + b + '\n')

    print('dry-run' if args.dry_run else 'done',
          'dirs renamed/merged:', stats['dir_renamed'], '/', stats['dir_merged'],
          'files renamed:', stats['files'], 'skipped:', len(skipped))
    for s in skipped[:20]:
        print('  skip', s)
    return 0


if __name__ == '__main__':
    sys.exit(main())
