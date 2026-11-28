#!/usr/bin/env python3
"""Run the updater's JVM checks and package one disposable signed fixture (offline)."""

from pathlib import Path
import subprocess
import sys
import tempfile

REPO = Path(__file__).resolve().parent.parent
SRC = REPO / 'android/app/src/main/java/cc/awacat/xparse/FrontendUpdater.java'
TEST = REPO / 'test/android/FrontendUpdaterTest.java'
PAGE = '<!doctype html><title>XParse</title>'
KEYGEN = """
const crypto = require('node:crypto');
const fs = require('node:fs');
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
fs.writeFileSync(process.argv[1], privateKey.export({ format: 'pem', type: 'pkcs8' }), {mode: 0o600, flag: 'wx'});
process.stdout.write(publicKey.export({ format: 'der', type: 'spki' }).toString('base64'));
"""


def main():
    with tempfile.TemporaryDirectory(prefix='xparse-frontend-test-') as temporary:
        root = Path(temporary)
        web = root / 'web'
        (web / 'static').mkdir(parents=True)
        (web / 'index.html').write_text(PAGE, encoding='ascii')
        for name in ('app.js', 'entry.js', 'style.css', 'favicon.svg'):
            (web / name).write_text('fixture', encoding='ascii')
        (web / 'static/app.js').write_text('"use strict";', encoding='ascii')
        key = root / 'fixture.pem'
        pin = subprocess.check_output(['node', '-e', KEYGEN, str(key)], text=True).strip()
        artifacts = root / 'artifacts'
        subprocess.run([sys.executable, str(REPO / 'scripts/package-android-frontend.py'),
                        str(web), str(artifacts), '7', '1', str(key)], check=True)
        subprocess.run(['javac', '--release', '17', '-Xlint:all', '-d', str(root), str(SRC), str(TEST)], check=True)
        subprocess.run(['java', '-cp', str(root), 'cc.awacat.xparse.FrontendUpdaterTest',
                        str(root), str(artifacts), pin], check=True)


if __name__ == '__main__':
    main()
