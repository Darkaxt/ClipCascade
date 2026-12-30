"""Verify released clipboard modules against the exact current source."""

import hashlib
import json
from pathlib import Path
import sys
import types

from PyInstaller.archive.readers import CArchiveReader

# Windows SilentCleanup deletes stale files under %TEMP%, which breaks the Tk UI of a
# long-running onefile client; the spec extracts under %LOCALAPPDATA% instead.
EXPECTED_RUNTIME_OPTION = r"pyi-runtime-tmpdir %LOCALAPPDATA%\ClipCascade\runtime"


def normalize(code):
    constants = tuple(normalize(value) if isinstance(value, types.CodeType) else value
                      for value in code.co_consts)
    return code.replace(co_filename="verified-source", co_consts=constants)


def _read_pinned_pillow_version(requirements_path):
    for raw_line in requirements_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.split("#", 1)[0].strip()
        if line.lower().startswith("pillow=="):
            return line.split("==", 1)[1].strip()
    raise RuntimeError(f"Pillow pin not found in {requirements_path}")


def verify_pillow_version(pyz, requirements_path):
    expected = _read_pinned_pillow_version(requirements_path)
    code = pyz.extract("PIL._version")
    versions = [c for c in code.co_consts if isinstance(c, str) and c and c[0].isdigit()]
    if len(versions) != 1:
        raise RuntimeError(
            f"Expected exactly one version constant in PIL._version, found {versions!r}"
        )
    actual = versions[0]
    if actual != expected:
        raise RuntimeError(
            f"Packaged Pillow version {actual!r} does not match {requirements_path.name} pin {expected!r}"
        )
    return actual


def main():
    executable = Path(sys.argv[1]).resolve()
    src = Path(__file__).resolve().parents[1] / "ClipCascade_Desktop" / "src"
    archive = CArchiveReader(str(executable))
    pyz = archive.open_embedded_archive("PYZ.pyz")
    modules = ["clipboard.windows_access", "clipboard.clipboard_manager",
               "clipboard.clipboard_monitor_win", "core.constants",
               "stomp_ws.stomp_manager", "utils.clipboard_delivery", "p2p.p2p_manager",
               "p2p.ice_candidate",
               "gui.activity", "gui.theme", "gui.login", "gui.info", "gui.tray",
               "utils.activity_presentation", "utils.activity_replay",
               "utils.pending_clipboard", "core.application"]
    for name in modules:
        actual = pyz.extract(name)
        source = src.joinpath(*name.split(".")).with_suffix(".py")
        expected = compile(source.read_bytes(), str(source), "exec", dont_inherit=True)
        if normalize(actual) != normalize(expected):
            raise RuntimeError(f"Packaged code does not match source: {name}")
    for asset in ["window-icon.ico", "window-icon.png"]:
        name = next(key for key in archive.toc if key.replace("\\", "/") == "logo/" + asset)
        if archive.extract(name) != (src.parents[1] / "logo" / asset).read_bytes():
            raise RuntimeError(f"Packaged icon changed: {asset}")
    controls = list((src.parents[1] / 'logo' / 'ui').glob('*.png'))
    controls.append(src.parents[1] / 'logo' / 'ui' / 'LUCIDE-LICENSE')
    for asset in controls:
        name = next(key for key in archive.toc if key.replace('\\', '/') == 'logo/ui/' + asset.name)
        if archive.extract(name) != asset.read_bytes():
            raise RuntimeError(f'Packaged control artwork changed: {asset.name}')
    runtime_dirs = [opt for opt in archive.options if opt.startswith("pyi-runtime-tmpdir ")]
    if runtime_dirs != [EXPECTED_RUNTIME_OPTION]:
        raise RuntimeError(f"Onefile runtime must stay out of %TEMP%: {runtime_dirs}")
    pillow_version = verify_pillow_version(pyz, src / "requirements_win.txt")
    print(json.dumps({
        "ok": True, "file": str(executable), "bytes": executable.stat().st_size,
        "sha256": hashlib.sha256(executable.read_bytes()).hexdigest(),
        "pillow_version": pillow_version,
        "source_matched_modules": modules,
        "control_assets_verified": len(controls),
        "runtime_tmpdir": EXPECTED_RUNTIME_OPTION.split(" ", 1)[1],
    }, indent=2))


if __name__ == "__main__":
    main()
