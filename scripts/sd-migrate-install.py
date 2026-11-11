"""Reinstall SD data/extensions without altering the source installation or weights.

Run explicitly with --apply after creating a clean AUTOMATIC1111 checkout and venv.
Extension updates preserve local changes and disabled state. Clean copies may
follow a rewritten upstream branch; the complete source stays untouched.
"""
import argparse
import concurrent.futures
import json
import os
from pathlib import Path
import shutil
import subprocess
import time

parser = argparse.ArgumentParser()
parser.add_argument('--source', required=True)
parser.add_argument('--target', required=True)
parser.add_argument('--report', required=True)
parser.add_argument('--apply', action='store_true')
parser.add_argument('--refresh-only', action='store_true', help='Only retry extension updates; do not recopy settings')
args = parser.parse_args()
source, target = Path(args.source).resolve(), Path(args.target).resolve()
if source == target or source in target.parents or target in source.parents:
    raise SystemExit('Source and target must be separate installations')
if not (source / 'launch.py').is_file() or not (target / 'launch.py').is_file():
    raise SystemExit('Both paths must be AUTOMATIC1111 checkouts')
config = json.loads((source / 'config.json').read_text(encoding='utf-8'))
disabled = config.get('disabled_extensions', [])
report = {'source': str(source), 'target': str(target), 'started': time.strftime('%Y-%m-%dT%H:%M:%S%z'), 'extensions': []}

def git(path, *argv):
    result = subprocess.run(['git', '-C', str(path), *argv], text=True, capture_output=True, timeout=150)
    if result.returncode:
        raise RuntimeError((result.stderr or result.stdout).strip()[-1800:])
    return result.stdout.strip()

def extension(path):
    item = {'name': path.name, 'enabled': path.name not in disabled, 'before': None, 'after': None, 'status': 'inspected'}
    try:
        if (path / '.git').exists():
            item['origin'] = git(path, 'config', '--get', 'remote.origin.url')
            item['before'] = git(path, 'rev-parse', 'HEAD')
            item['localChanges'] = git(path, 'status', '--porcelain', '--untracked-files=no').splitlines()
        if args.apply:
            dest = target / 'extensions' / path.name
            # Existing extension-specific model files are preserved too. Never follow
            # old symlinks: shared weights remain shared and are not duplicated.
            if not dest.exists():
                shutil.copytree(path, dest, symlinks=True, ignore=shutil.ignore_patterns('__pycache__', '.pytest_cache', 'node_modules', 'venv', '.venv'))
            if item.get('origin'):
                remote_head = git(dest, 'ls-remote', '--symref', 'origin', 'HEAD')
                head_line = next((line for line in remote_head.splitlines() if line.startswith('ref: ')), '')
                branch = head_line.split()[1] if head_line else ''
                if not branch.startswith('refs/heads/'):
                    raise RuntimeError('Upstream default branch not reported')
                git(dest, 'fetch', '--depth=1', 'origin', branch)
                upstream = git(dest, 'rev-parse', 'FETCH_HEAD')
                item['upstream'] = upstream
                if upstream != item['before']:
                    # The destination is an independent copy; the source remains a
                    # complete rollback. Only a clean fast-forward is permitted.
                    git(dest, 'fetch', '--unshallow', 'origin') if (dest / '.git' / 'shallow').exists() else None
                    try:
                        git(dest, 'merge', '--ff-only', upstream)
                    except RuntimeError:
                        if item['localChanges']:
                            raise
                        # Some abandoned extensions rewrote their default branch.
                        # The untouched source installation is the rollback copy.
                        git(dest, 'switch', '--detach', upstream)
                item['after'] = git(dest, 'rev-parse', 'HEAD')
                item['status'] = 'updated' if item['before'] != item['after'] else 'current'
            else:
                item['status'] = 'local-copy'
    except Exception as error:
        item['status'] = 'retained-update-failed'
        item['error'] = str(error)
        dest = target / 'extensions' / path.name
        if dest.exists() and (dest / '.git').exists():
            try:
                item['after'] = git(dest, 'rev-parse', 'HEAD')
            except Exception:
                pass
    print(json.dumps(item, ensure_ascii=True), flush=True)
    return item

if args.apply and not args.refresh_only:
    for filename in ('config.json', 'ui-config.json', 'styles.csv', 'deforum_settings.txt'):
        original = source / filename
        if original.is_file():
            text = original.read_text(encoding='utf-8-sig')
            for old in (str(source), str(source).replace('\\', '/'), 'Y:\\AI\\stable-diffusion'):
                text = text.replace(old.replace('\\', '\\\\'), str(target).replace('\\', '\\\\'))
                text = text.replace(old.replace('\\', '/'), str(target).replace('\\', '/'))
            (target / filename).write_text(text, encoding='utf-8')
    for folder in ('embeddings', 'localizations'):
        if (source / folder).is_dir():
            shutil.copytree(source / folder, target / folder, dirs_exist_ok=True, symlinks=True, ignore=shutil.ignore_patterns('__pycache__'))
    # A ComfyUI bridge was already disabled; keep it disabled under Workshop R-03.
    cfg_path = target / 'config.json'
    cfg = json.loads(cfg_path.read_text(encoding='utf-8'))
    cfg['disabled_extensions'] = list(dict.fromkeys([*disabled, 'sd-webui-comfyui']))
    cfg['outdir_samples'] = str(target / 'outputs')
    cfg['outdir_grids'] = str(target / 'outputs' / 'grids')
    cfg['outdir_txt2img_samples'] = str(target / 'outputs' / 'txt2img-images')
    cfg['outdir_img2img_samples'] = str(target / 'outputs' / 'img2img-images')
    cfg_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding='utf-8')

with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
    report['extensions'] = list(pool.map(extension, sorted(p for p in (source / 'extensions').iterdir() if p.is_dir())))
report['finished'] = time.strftime('%Y-%m-%dT%H:%M:%S%z')
report_path = Path(args.report)
report_path.parent.mkdir(parents=True, exist_ok=True)
report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
print(f'Report: {report_path}', flush=True)
