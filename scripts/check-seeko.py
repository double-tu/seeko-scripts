#!/usr/bin/env python3
"""Read-only check of the Seeko app's pinned bridge copies. Never writes files."""
import argparse
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('seeko', type=Path, help='Path to the Seeko app repository')
    args = parser.parse_args()
    source = Path(__file__).resolve().parent.parent / 'egern'
    targets = [(name, 'Tools/ProxyBridges/egern/' + name) for name in
               ['seeko-bridge.js', 'seeko-bridge.yaml', 'test-seeko-bridge.mjs', 'test-module.mjs']]
    targets.append(('seeko-bridge.js', 'Packages/SeekoCore/Sources/Presentation/Resources/egern-seeko-bridge.js'))
    mismatches = []
    for name, relative in targets:
        target = args.seeko / relative
        if not target.is_file() or target.read_bytes() != (source / name).read_bytes():
            mismatches.append(relative)
    for relative in mismatches:
        print('Mismatch or missing: ' + relative)
    if not mismatches:
        print('SEEKO_BRIDGE_ASSETS_MATCH')
    return 1 if mismatches else 0


if __name__ == '__main__':
    raise SystemExit(main())
