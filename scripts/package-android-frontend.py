#!/usr/bin/env python3
"""Build a standalone, signed Android frontend update from staged APK web assets."""

import argparse
import hashlib
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import zipfile

MIB = 1024 * 1024
SEGMENT = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}")
DEVICE = re.compile(r"(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?", re.I | re.ASCII)
SIGN = """
const fs = require('node:fs');
const crypto = require('node:crypto');
const [keyFile, manifest, sigFile] = process.argv.slice(1);
try {
  const key = crypto.createPrivateKey(fs.readFileSync(keyFile));
  const bits = key.asymmetricKeyDetails?.modulusLength;
  if (key.asymmetricKeyType !== 'rsa' || !(bits >= 2048 && bits <= 4096)) {
    throw new Error('expected a 2048–4096 bit RSA private PEM key');
  }
  const signature = crypto.sign('sha256', fs.readFileSync(manifest), {
    key, padding: crypto.constants.RSA_PKCS1_PADDING,
  });
  fs.writeFileSync(sigFile, signature, { flag: 'wx' });
} catch {
  console.error('Could not sign manifest: supply a readable 2048–4096 bit RSA private PEM key.');
  process.exitCode = 1;
}
"""


def assets(root):
    files, seen = [], set()
    total = 0
    # Explicitly walk and validate directories, even though the archive only contains files.
    def walk(directory, prefix):
        nonlocal total
        for path in sorted(directory.iterdir()):
            name = path.name
            segments = (*prefix, name)
            relative = '/'.join(segments)
            if (not SEGMENT.fullmatch(name) or name.endswith('.') or DEVICE.fullmatch(name)
                    or len(segments) > 12 or len(relative) > 200 or relative.lower() in seen):
                raise ValueError(f'unsafe or conflicting asset path: {relative}')
            seen.add(relative.lower())
            if path.is_symlink() or getattr(path, 'is_junction', lambda: False)():
                raise ValueError(f'asset cannot be a link: {relative}')
            if path.is_dir():
                walk(path, segments)
            elif path.is_file():
                with path.open('rb') as stream:
                    data = stream.read(4 * MIB + 1)
                total += len(data)
                if len(data) > 4 * MIB or len(files) >= 256 or total > 24 * MIB:
                    raise ValueError(f'asset bounds exceeded: {relative}')
                files.append((relative, data))
            else:
                raise ValueError(f'not a regular asset: {relative}')
    walk(root, ())
    if not any(name == 'index.html' and data for name, data in files):
        raise ValueError('missing nonempty root index.html')
    return files


def package(root, output, version, abi, key):
    root, output, key = root.resolve(strict=True), output.resolve(), key.resolve(strict=True)
    if not root.is_dir() or output.exists() or output == root or root in output.parents:
        raise ValueError('output must be a new directory outside the asset tree')
    if root in key.parents:
        raise ValueError('private key must be outside the asset tree')
    if not (1 <= version <= 999999999999999999 and 1 <= abi <= 2147483647):
        raise ValueError('invalid frontend version or ABI')
    files = assets(root)
    with tempfile.TemporaryDirectory(prefix='.frontend-', dir=output.parent) as tmp:
        staging = Path(tmp) / 'artifacts'
        staging.mkdir()
        archive = staging / 'frontend.zip'
        with zipfile.ZipFile(archive, 'w') as bundle:
            for name, data in files:
                bundle.writestr(zipfile.ZipInfo(name), data, zipfile.ZIP_DEFLATED, compresslevel=9)
        contents = archive.read_bytes()
        if len(contents) > 8 * MIB:
            raise ValueError('ZIP exceeds 8 MiB')
        manifest = staging / 'manifest.txt'
        manifest.write_bytes((f'xparse-frontend-v1\nversion={version}\nshellAbi={abi}\n'
                              f'size={len(contents)}\nsha256={hashlib.sha256(contents).hexdigest()}\n').encode('ascii'))
        node = shutil.which('node')
        if not node:
            raise ValueError('Node.js is required for signing')
        subprocess.run([node, '-e', SIGN, str(key), str(manifest), str(staging / 'manifest.sig')], check=True)
        staging.rename(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('asset_directory', type=Path)
    parser.add_argument('output_directory', type=Path)
    parser.add_argument('version', type=int)
    parser.add_argument('shell_abi', type=int)
    parser.add_argument('private_key', type=Path)
    args = parser.parse_args()
    try:
        package(args.asset_directory, args.output_directory, args.version, args.shell_abi, args.private_key)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f'Packaging failed: {error}\n')


if __name__ == '__main__':
    main()