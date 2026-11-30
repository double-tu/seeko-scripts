import subprocess
import sys
import tempfile
from pathlib import Path

repo = Path(__file__).resolve().parent.parent
with tempfile.TemporaryDirectory() as directory:
    target = Path(directory)
    copies = {name: 'Tools/ProxyBridges/egern/' + name for name in
              ['seeko-bridge.js', 'seeko-bridge.yaml', 'test-seeko-bridge.mjs', 'test-module.mjs']}
    for name, relative in copies.items():
        path = target / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes((repo / 'egern' / name).read_bytes())
    bundled = target / 'Packages/SeekoCore/Sources/Presentation/Resources/egern-seeko-bridge.js'
    bundled.parent.mkdir(parents=True)
    bundled.write_bytes((repo / 'egern/seeko-bridge.js').read_bytes())
    command = [sys.executable, str(repo / 'scripts/check-seeko.py'), str(target)]
    assert subprocess.run(command, capture_output=True).returncode == 0
    bundled.write_bytes(b'wrong script')
    assert subprocess.run(command, capture_output=True).returncode == 1
    assert bundled.read_bytes() == b'wrong script', 'Checker must never overwrite a file'
    bundled.unlink()
    assert subprocess.run(command, capture_output=True).returncode == 1
    assert not bundled.exists()
print('READ_ONLY_ASSET_CHECK_TESTS_PASSED')
