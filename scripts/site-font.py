# /// script
# requires-python = ">=3.11"
# dependencies = ["fonttools==4.60.1", "brotli==1.1.0"]
# ///
"""
Cut site/display.woff2 from Smiley Sans (得意黑, OFL 1.1): only the characters the page sets in it.
Run again after changing a heading, then raise the ?v= on display.woff2 in site/index.html and site/styles.css:

    uv run scripts/site-font.py path/to/SmileySans-Oblique.otf

The font comes from https://github.com/atelier-anchor/smiley-sans/releases. "Smiley" and "得意黑" are
reserved names, so the cut carries another one ("SAG Display").
"""
import re
import sys
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont

site = Path(__file__).resolve().parent.parent / "site"
page = (site / "index.html").read_text(encoding="utf-8")
# Elements styles.css sets in the display face, and the poke's lines are not among them.
parts = re.findall(r"<h[1-3][^>]*>(.*?)</h[1-3]>", page, re.S)
parts += re.findall(r'<p class="(?:bye|r-top|r-sum)">(.*?)</p>', page, re.S)
parts += re.findall(r'<dl class="facts">(.*?)</dl>', page, re.S)
ascii_ = "".join(map(chr, range(0x20, 0x7F)))
chars = set(re.sub(r"<[^>]+>|\s", "", "".join(parts))) | set(ascii_ + "¥，。？、：")

font = TTFont(sys.argv[1])
missing = sorted(c for c in chars if ord(c) not in font.getBestCmap())
if missing:
    print("not in the font, will fall back:", "".join(missing))
options = subset.Options(flavor="woff2", layout_features=["kern", "palt", "liga"], name_IDs=[0, 1, 2, 4, 6, 13, 14], hinting=False)
cutter = subset.Subsetter(options)
cutter.populate(text="".join(chars))
cutter.subset(font)
for record in font["name"].names:
    if record.nameID in (1, 4, 6):
        record.string = "SAGDisplay" if record.nameID == 6 else "SAG Display"
if "CFF " in font:
    cff = font["CFF "].cff
    cff.fontNames = ["SAGDisplay"]
    for key in ("FullName", "FamilyName"):
        if hasattr(cff.topDictIndex[0], key):
            setattr(cff.topDictIndex[0], key, "SAG Display")
font.flavor = "woff2"
font.save(site / "display.woff2")
print(f"{len(chars)} characters, {(site / 'display.woff2').stat().st_size / 1024:.0f} KB")
