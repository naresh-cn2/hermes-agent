"""Icon generation reports per-target failures without hiding later targets."""
import importlib.util
import io
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest
from defusedxml import ElementTree as SafeET
from PIL import Image

SVG_NS = "http://www.w3.org/2000/svg"
NS = {"svg": SVG_NS}
# The plate gradients the backgrounds define (light / dark appearance).
PLATE_GRADIENTS = {"light": "ovPlate", "dark": "ovPlateDark"}
# Their first stop, which the canary/commit flavor recolors.
PLATE_FIRST_STOPS = {"light": "#141B3D", "dark": "#0B1020"}


def load_module(monkeypatch, name: str) -> ModuleType:
    """The generator with its renderer stubbed: these tests never rasterize."""
    monkeypatch.setitem(sys.modules, "resvg_py", ModuleType("resvg_py"))
    script = Path(__file__).resolve().parents[2] / "scripts/generate_icons.py"
    spec = importlib.util.spec_from_file_location(name, script)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize("bom", [b"", b"\xef\xbb\xbf"])
@pytest.mark.parametrize("editor_export", [False, True])
def test_svg_readers_accept_bom_without_rewriting_assets(tmp_path, monkeypatch, bom, editor_export):
    module = load_module(monkeypatch, "icon_readers_under_test")
    path = tmp_path / "art.svg"
    element = '<path d="M0 0 L1 1" aria-label="café 東京"/>'
    declaration = '<?xml version="1.0" encoding="UTF-8"?>\n' if editor_export else ""
    namespaces = ' xmlns="http://www.w3.org/2000/svg" xmlns:editor="urn:editor"'
    metadata = '<editor:namedview editor:zoom="1"/>' if editor_export else ""
    document = f'<svg{namespaces} viewBox="0 0 20 30">{metadata}{element}</svg>'
    raw = bom + (declaration + document).encode("utf-8")
    path.write_bytes(raw)
    art = SimpleNamespace(marks={"light": path}, paths={}, backgrounds=tmp_path, colors=None)

    marked = module.mark_elements(art, "light")
    assert element in marked
    # An editor's prolog and metadata survive the slice instead of being parsed away.
    assert ("<editor:namedview" in marked) is editor_export

    inner, width, height = module.background_inner(art, path.name)
    composed = SafeET.fromstring(f'<svg xmlns="{SVG_NS}">{inner}</svg>')
    assert (width, height) == (20, 30)
    assert [ET.tostring(child) for child in composed] == [
        ET.tostring(child) for child in SafeET.fromstring(document)
    ]
    # Neither reader rewrites the asset it read.
    assert path.read_bytes() == raw

    path.write_bytes(bom + b"<svg></svg>")
    art.paths.clear()
    with pytest.raises(AssertionError, match="no drawable content"):
        module.mark_elements(art, "light")
    with pytest.raises(AssertionError, match="viewBox"):
        module.background_inner(art, path.name)


@pytest.mark.parametrize("failure", [None, "render", "directory", "verify"])
def test_write_status_includes_every_target(tmp_path, monkeypatch, capsys, failure):
    # The renderer is build-only. This test injects failures at its byte boundary.
    module = load_module(monkeypatch, "icon_generator_under_test")
    source = tmp_path / "immutable source"
    source.mkdir()
    monkeypatch.setattr(module, "IconArt", lambda root: root)
    monkeypatch.setattr(sys, "argv", ["scripts/generate_icons.py", "--source", str(source), "--out", str(tmp_path)])

    image = io.BytesIO()
    Image.new("RGBA", (2, 2), (0, 0, 0, 0)).save(image, "PNG")
    good_bytes = image.getvalue()
    first = "blocked/icon.png" if failure == "directory" else "first.png"
    if failure == "directory":
        (tmp_path / "blocked").write_text("not a directory", encoding="utf-8")
    monkeypatch.setattr(module, "TARGETS", [(first, "png", "first"), ("last.png", "png", "last")])

    def target_bytes(art, kind, target):
        assert art == source
        assert not list(source.iterdir())
        if target == "first":
            if failure == "render":
                raise RuntimeError("injected render failure")
            if failure == "verify":
                return b"not an image"
        return good_bytes

    monkeypatch.setattr(module, "target_bytes", target_bytes)
    code = 0
    try:
        module.main()
    except SystemExit as stopped:
        code = stopped.code
    assert bool(code) is (failure is not None)
    assert (tmp_path / "last.png").read_bytes() == good_bytes
    output = capsys.readouterr().out
    assert "last.png: PNG (2, 2)" in output
    assert ("FAILED" in output) is (failure is not None)


@pytest.mark.parametrize("platform", ["", "mac-"])
@pytest.mark.parametrize("appearance", ["light", "dark"])
@pytest.mark.parametrize("colors", [None, ("#f5cc32", "#443808"), ("#e34850", "#4a1117")])
def test_mark_sits_on_the_plain_tile_inside_the_outer_silhouette(monkeypatch, platform, appearance, colors):
    """The tile keeps the background's own geometry and fill with no stroke,
    the emblem lands in its box inside that outline, and the commit badge rides
    the same clip — neither can paint past the plate."""
    module = load_module(monkeypatch, "icon_geometry_under_test")
    source = Path(__file__).resolve().parents[2]
    art = SimpleNamespace(
        backgrounds=source / "assets/backgrounds",
        colors=colors,
        commit="0123456",
        bboxes={"light": (0.0, 0.0, 100.0, 100.0)},
        paths={"light": '<path d="M 0 0 L 100 0 L 100 100 L 0 100 z"/>'},
    )
    name = f"squircle-{platform}{appearance}.svg"
    original = SafeET.parse(art.backgrounds / name).find("svg:rect", NS)
    result = SafeET.fromstring(module.compose_svg(art, "light", name))
    tile = result.find("svg:rect", NS)
    assert original is not None and tile is not None
    geometry = tuple(float(original.attrib[key]) for key in ("x", "y", "width", "height", "rx"))
    assert tuple(float(tile.attrib[key]) for key in ("x", "y", "width", "height", "rx")) == geometry
    assert tile.get("stroke") is None and tile.get("stroke-width") is None

    # The Neon Cosmic plate is a gradient, and the embedded background keeps
    # the gradient the tile points at — recolored when the build is flavored.
    plate = PLATE_GRADIENTS[appearance]
    assert tile.get("fill") == f"url(#{plate})"
    gradient = result.find(f"svg:defs/svg:linearGradient[@id='{plate}']", NS)
    assert gradient is not None
    expected_stop = (colors or (PLATE_FIRST_STOPS["light"], PLATE_FIRST_STOPS["dark"]))[appearance == "dark"]
    assert gradient.find("svg:stop", NS).get("stop-color") == expected_stop

    clip = result.find("svg:defs/svg:clipPath/svg:rect", NS)
    assert clip is not None
    assert tuple(float(clip.attrib[key]) for key in ("x", "y", "width", "height", "rx")) == geometry

    group = result[-1]
    assert group.get("clip-path") == "url(#icon-silhouette)"
    badge, mark = [child for child in group]
    assert [child.tag for child in group] == [f"{{{SVG_NS}}}g", f"{{{SVG_NS}}}svg"]

    # The emblem keeps its aspect inside the plate's own box.
    assert mark.get("preserveAspectRatio") == "xMidYMid meet"
    assert tuple(float(mark.attrib[key]) for key in ("x", "y", "width", "height")) == module.MARK_BOXES[name]
    x, y, width, height, _rx = geometry
    mx, my, mw, mh = module.MARK_BOXES[name]
    assert x <= mx and y <= my
    assert mx + mw <= x + width and my + mh <= y + height

    # The badge is vector hex (release builds install no font) and its plate
    # sits on the tile too, shifted onto Apple's grid for the mac backgrounds.
    bx, by, bw, bh = module.BADGE_RECT
    assert (badge.get("transform") is not None) is platform.startswith("mac")
    badge_plate = badge.find("svg:rect", NS)
    assert badge_plate is not None
    assert tuple(float(badge_plate.attrib[key]) for key in ("x", "y", "width", "height")) == (bx, by, bw, bh)
    cells = re.findall(r"M(\d+) (\d+)h16", badge.find("svg:path", NS).get("d"))
    assert cells
    assert all(bx <= int(cx) and int(cx) + 16 <= bx + bw for cx, _ in cells)
    assert all(by <= int(cy) and int(cy) + 16 <= by + bh for _, cy in cells)


@pytest.mark.parametrize("fmt", ["PNG", "ICO"])
def test_rewrite_keeps_committed_bytes_when_only_the_encoding_differs(tmp_path, monkeypatch, fmt):
    # Pillow's deflate may encode the same pixels as a different stream on another run;
    # the committed file must survive that, and still be replaced when the image changes.
    module = load_module(monkeypatch, "icon_rewrite_under_test")
    monkeypatch.setattr(module, "IconArt", lambda root: root)
    monkeypatch.setattr(sys, "argv", ["scripts/generate_icons.py", "--source", str(tmp_path), "--out", str(tmp_path)])

    def encode(color, level):
        image = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
        image.paste(color, (8, 8, 56, 56))
        buf = io.BytesIO()
        extra = {"sizes": [(16, 16), (64, 64)]} if fmt == "ICO" else {}
        image.save(buf, fmt, compress_level=level, **extra)
        return buf.getvalue()

    committed, reencoded = encode((200, 10, 10, 255), 9), encode((200, 10, 10, 255), 1)
    changed = encode((10, 200, 10, 255), 1)
    assert committed != reencoded
    rel = f"icon.{fmt.lower()}"
    (tmp_path / rel).write_bytes(committed)
    produced = {"data": reencoded}
    monkeypatch.setattr(module, "TARGETS", [(rel, "png", None)])
    monkeypatch.setattr(module, "target_bytes", lambda art, kind, arg: produced["data"])
    with pytest.raises(SystemExit) as stopped:
        module.main()
    assert stopped.value.code == 0
    assert (tmp_path / rel).read_bytes() == committed
    produced["data"] = changed
    with pytest.raises(SystemExit):
        module.main()
    assert (tmp_path / rel).read_bytes() == changed


@pytest.mark.parametrize("fmt", ["ICO", "ICNS"])
def test_rewrite_replaces_a_container_whose_smaller_frame_changed(tmp_path, monkeypatch, fmt):
    module = load_module(monkeypatch, "icon_frames_under_test")

    def encode(small_color):
        large = Image.new("RGBA", (64, 64), (200, 10, 10, 255))
        buf = io.BytesIO()
        if fmt == "ICO":
            small = Image.new("RGBA", (16, 16), small_color)
            large.save(buf, "ICO", sizes=[(16, 16), (64, 64)], append_images=[small])
        else:
            # ICNS takes an appended image for the entry of the same pixel size (16@2x).
            large.save(buf, "ICNS", append_images=[Image.new("RGBA", (32, 32), small_color)])
        return buf.getvalue()

    committed, changed = encode((200, 10, 10, 255)), encode((10, 200, 10, 255))
    assert module.decoded_frames(committed)[-1] == module.decoded_frames(changed)[-1]
    assert committed != changed
    path = tmp_path / f"icon.{fmt.lower()}"
    path.write_bytes(committed)
    module.write_target(path, fmt.lower(), changed)
