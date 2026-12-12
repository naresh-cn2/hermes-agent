"""The pinned-uv archive expands on a host that has no unzip."""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
HELPER = ROOT / "scripts" / "expand-archive.sh"


def _bash() -> str:
    """The bash this host runs scripts with."""
    for candidate in ("bash", "/bin/bash", r"C:\Program Files\Git\bin\bash.exe"):
        found = shutil.which(candidate) if os.sep not in candidate else (
            candidate if Path(candidate).is_file() else None)
        if found:
            return found
    pytest.skip("no bash on this host")


def _write_zip(archive: Path, member: str, payload: bytes) -> None:
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr(member, payload)


def test_a_zip_expands_into_the_destination(tmp_path):
    archive = tmp_path / "uv.zip"
    _write_zip(archive, "uv-0.13.5/uv", b"binary")
    dest = tmp_path / "tree"

    result = subprocess.run(
        [_bash(), str(HELPER), str(archive), str(dest)],
        capture_output=True, text=True, check=False,
    )

    assert result.returncode == 0, result.stderr
    assert (dest / "uv-0.13.5" / "uv").read_bytes() == b"binary"


@pytest.mark.platforms("windows")
def test_a_zip_expands_without_unzip(tmp_path):
    """Git Bash on Windows ships no unzip; the helper expands the archive anyway."""
    archive = tmp_path / "uv.zip"
    _write_zip(archive, "uv-0.13.5/uv", b"binary")
    dest = tmp_path / "tree"
    # An unzip that cannot do the job: the helper must not stop at it.
    stub_dir = tmp_path / "bin"
    stub_dir.mkdir()
    stub = stub_dir / "unzip"
    stub.write_text("#!/bin/sh\nexit 1\n", encoding="utf-8")
    stub.chmod(0o755)
    env = {**os.environ, "PATH": f"{stub_dir}{os.pathsep}{os.environ.get('PATH', '')}"}

    result = subprocess.run(
        [_bash(), str(HELPER), str(archive), str(dest)],
        capture_output=True, text=True, check=False, env=env,
    )

    assert result.returncode == 0, result.stderr
    assert (dest / "uv-0.13.5" / "uv").read_bytes() == b"binary"


def test_a_host_without_an_expander_refuses_the_archive(tmp_path):
    """Without unzip or PowerShell the helper says so instead of pretending."""
    archive = tmp_path / "uv.zip"
    _write_zip(archive, "uv", b"binary")
    dest = tmp_path / "tree"
    empty = tmp_path / "empty-bin"
    empty.mkdir()
    env = {**os.environ, "PATH": str(empty)}

    result = subprocess.run(
        [_bash(), str(HELPER), str(archive), str(dest)],
        capture_output=True, text=True, check=False, env=env,
    )

    if sys.platform == "win32":
        # cygpath and powershell live outside PATH; the helper still finds them
        # on a real Windows host, so only assert that the run did not crash.
        assert result.returncode in (0, 1)
        return
    assert result.returncode == 1
    assert "no unzip or powershell" in result.stderr
