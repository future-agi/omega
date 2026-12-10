#!/usr/bin/env python3
"""Download pinned Omega benchmark source material into a separate local cache."""
import argparse
import fnmatch
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import urllib.parse
import urllib.request

HERE = Path(__file__).resolve().parent


def digest(path, algorithm='sha256', prefix=b''):
    h = hashlib.new(algorithm)
    h.update(prefix)
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def destination(root, relative):
    rel = Path(relative)
    if rel.is_absolute() or '..' in rel.parts:
        raise ValueError('Unsafe destination: ' + relative)
    result = root / rel
    if not result.resolve().is_relative_to(root.resolve()):
        raise ValueError('Destination escapes the data directory')
    if result.is_symlink():
        raise ValueError('Refusing to replace a symlink: ' + str(result))
    return result


class SafeRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if urllib.parse.urlparse(newurl).scheme != 'https':
            raise ValueError('Refusing non-HTTPS redirect')
        result = super().redirect_request(req, fp, code, msg, headers, newurl)
        if urllib.parse.urlparse(req.full_url).netloc != urllib.parse.urlparse(newurl).netloc:
            result.remove_header('Authorization')
        return result


def fetch_file(asset, root):
    target = destination(root, asset['path'])
    expected = asset['sha256']
    if not re.fullmatch(r'[0-9a-f]{64}', expected):
        raise ValueError('Expected a pinned SHA-256')
    if target.exists():
        if digest(target) != expected:
            raise ValueError('Existing file differs; preserved without overwrite: ' + str(target))
        return {'path': asset['path'], 'sha256': expected, 'bytes': target.stat().st_size}
    url = urllib.parse.urlparse(asset['url'])
    if url.scheme != 'https':
        raise ValueError('Only HTTPS source URLs are accepted')
    headers = {'User-Agent': 'omega-benchmark-downloads/1'}
    token = os.environ.get('HF_TOKEN')
    if url.hostname == 'huggingface.co' and token:
        headers['Authorization'] = 'Bearer ' + token
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix='.' + target.name + '-', suffix='.partial', dir=target.parent)
    partial = Path(temporary)
    try:
        request = urllib.request.Request(asset['url'], headers=headers)
        with os.fdopen(fd, 'wb') as stream, urllib.request.build_opener(SafeRedirect()).open(request, timeout=90) as response:
            shutil.copyfileobj(response, stream, length=1024 * 1024)
        if digest(partial) != expected:
            raise ValueError('Downloaded bytes fail SHA-256: ' + asset['path'])
        # Atomic publication without overwriting a concurrently created file.
        os.link(partial, target)
        return {'path': asset['path'], 'sha256': expected, 'bytes': target.stat().st_size}
    finally:
        partial.unlink(missing_ok=True)


def git(*args):
    env = {**os.environ, 'GIT_TERMINAL_PROMPT': '0', 'GIT_LFS_SKIP_SMUDGE': '1'}
    return subprocess.check_output(['git', '-c', 'core.hooksPath=/dev/null', *map(str, args)], env=env, text=True).strip()


def git_checkout(name, entry, root):
    target = destination(root, name)
    commit = entry['revision']
    if not re.fullmatch(r'[0-9a-f]{40}', commit):
        raise ValueError('Git sources require a full commit SHA')
    if target.exists():
        if not (target / '.git').exists():
            raise ValueError('Existing directory is not a checkout: ' + str(target))
        if git('-C', target, 'rev-parse', 'HEAD') != commit or git('-C', target, 'status', '--porcelain'):
            raise ValueError('Existing checkout differs; preserved without reset: ' + str(target))
    else:
        root.mkdir(parents=True, exist_ok=True)
        temp = Path(tempfile.mkdtemp(prefix='.' + name + '-', dir=root))
        try:
            git('init', temp)
            git('-C', temp, 'remote', 'add', 'origin', entry['url'])
            git('-C', temp, 'fetch', '--depth=1', 'origin', commit)
            git('-C', temp, 'checkout', '--detach', 'FETCH_HEAD')
            if git('-C', temp, 'rev-parse', 'HEAD') != commit:
                raise ValueError('Fetched commit does not match the pin')
            # rename refuses to replace a nonempty destination.
            temp.rename(target)
        finally:
            if temp.exists():
                shutil.rmtree(temp)
    return {'path': name, 'revision': commit, 'note': 'Git source only; LFS blobs and submodules are not downloaded.'}


def hf_snapshot(name, entry, root):
    try:
        from huggingface_hub import HfApi, hf_hub_download
    except ImportError:
        raise ValueError('This source needs huggingface_hub. Install requirements-optional.txt in a virtual environment.') from None
    token = os.environ.get('HF_TOKEN')
    info = HfApi(token=token).dataset_info(entry['dataset'], revision=entry['revision'], files_metadata=True)
    if info.sha != entry['revision']:
        raise ValueError('Hub revision differs from the lock')
    files = []
    patterns = entry.get('allow_patterns', ['*'])
    for sibling in info.siblings:
        filename = sibling.rfilename
        if not any(fnmatch.fnmatch(filename, p) for p in patterns):
            continue
        target = destination(root, name + '/' + filename)
        lfs = sibling.lfs
        def matches(path):
            if lfs:
                return digest(path) == lfs.sha256
            prefix = ('blob ' + str(path.stat().st_size) + '\0').encode()
            return digest(path, 'sha1', prefix) == sibling.blob_id
        if target.exists() and not matches(target):
            raise ValueError('Existing file differs; preserved: ' + str(target))
        if not target.exists():
            hf_hub_download(entry['dataset'], filename, repo_type='dataset', revision=entry['revision'], token=token, local_dir=root / name)
        if not matches(target):
            raise ValueError('Hub source content hash failed: ' + filename)
        files.append({'path': str(target.relative_to(root)), 'sha256': digest(target), 'bytes': target.stat().st_size})
    if not files:
        raise ValueError('No files matched the pinned snapshot')
    if entry.get('expected_bytes') and sum(f['bytes'] for f in files) != entry['expected_bytes']:
        raise ValueError('Snapshot size differs from the lock')
    return {'revision': entry['revision'], 'files': files}


def verify(name, entry, root):
    receipt_path = destination(root, '.receipts/' + name + '.json')
    receipt = json.loads(receipt_path.read_text())
    if receipt['entry_sha256'] != hashlib.sha256(json.dumps(entry, sort_keys=True).encode()).hexdigest():
        raise ValueError('Catalog changed since download')
    if entry['kind'] == 'git':
        target = destination(root, name)
        if git('-C', target, 'rev-parse', 'HEAD') != entry['revision'] or git('-C', target, 'status', '--porcelain'):
            raise ValueError('Git checkout differs from receipt')
    else:
        files = receipt['material']['files']
        if not files:
            raise ValueError('Empty file receipt')
        for item in files:
            if digest(destination(root, item['path'])) != item['sha256']:
                raise ValueError('Receipt hash mismatch: ' + item['path'])
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['list', 'plan', 'fetch', 'verify'], nargs='?', default='list')
    parser.add_argument('benchmark', nargs='?')
    parser.add_argument('--data-dir', type=Path, default=Path(os.environ.get('OMEGA_BENCHMARK_DATA', '~/.cache/omega/benchmark-downloads')).expanduser())
    args = parser.parse_args()
    catalog = json.loads((HERE / 'catalog.json').read_text())
    if args.command == 'list':
        for name, entry in sorted(catalog.items()):
            print(f"{name:25s} {entry['kind']}")
        return
    if args.benchmark not in catalog:
        parser.error('Choose a benchmark from the list command')
    entry = catalog[args.benchmark]
    root = args.data_dir.expanduser().resolve()
    if args.command == 'plan':
        print(json.dumps({'benchmark': args.benchmark, 'data_dir': str(root), **entry}, indent=2))
        return
    try:
        if args.command == 'verify':
            verify(args.benchmark, entry, root)
            print('Verified:', args.benchmark)
            return
        if entry['kind'] == 'files':
            material = {'files': [fetch_file(asset, root) for asset in entry['files']]}
        elif entry['kind'] == 'git':
            material = git_checkout(args.benchmark, entry, root)
        elif entry['kind'] == 'hf-snapshot':
            material = hf_snapshot(args.benchmark, entry, root)
        else:
            raise ValueError(entry['note'])
        receipt = {'benchmark': args.benchmark, 'entry_sha256': hashlib.sha256(json.dumps(entry, sort_keys=True).encode()).hexdigest(), 'material': material}
        receipt_path = destination(root, '.receipts/' + args.benchmark + '.json')
        receipt_path.parent.mkdir(parents=True, exist_ok=True)
        receipt_path.write_text(json.dumps(receipt, indent=2) + '\n')
        verify(args.benchmark, entry, root)
        print('Downloaded and verified:', args.benchmark, 'in', root)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f'{args.benchmark}: {error}\n')


if __name__ == '__main__':
    main()
