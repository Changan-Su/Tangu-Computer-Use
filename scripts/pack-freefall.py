"""Build the standalone add-on. No native code or engine folders travel with it."""
import json
import sys
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

root = Path(__file__).resolve().parents[1]
src = root / 'addons' / 'freefall'
manifest = json.loads((src / 'manifest.json').read_text(encoding='utf8'))
parent = json.loads((root / 'manifest.json').read_text(encoding='utf8'))
if manifest['apiVersion'] != 2 or manifest['extends']['id'] != parent['id'] or manifest['main'] != 'main.js':
    raise ValueError('Invalid Freefall add-on manifest')
out = Path(sys.argv[1]) if len(sys.argv) > 1 else root / 'dist'
out.mkdir(parents=True, exist_ok=True)
target = out / (manifest['id'] + '-' + manifest['version'] + '.zip')
with ZipFile(target, 'w') as archive:
    for name in ('manifest.json', 'main.js', 'README.md', 'LICENSE.freefall', 'spaces/freefall/space.json'):
        entry = ZipInfo(name)
        entry.create_system = 3
        entry.external_attr = 0o100644 << 16
        archive.writestr(entry, (src / name).read_bytes(), compress_type=ZIP_DEFLATED)
print(target)
