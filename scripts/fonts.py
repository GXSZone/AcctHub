"""按需维护商城的同源可变字体。构建及运行商城均无需 Python。"""

import hashlib
import sys
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

REVISION = "d50d12f162efc7bde4ce60f64b03949c56c9f317"
SHA256 = {
    "inter-Inter[opsz,wght].ttf": "29160a80ff49ddcab2c97711247e08b1fab27a484a329ce8b813d820dc559031",
    "jetbrainsmono-JetBrainsMono[wght].ttf": "48715a42ec242c21e9f02692891e147d022299a52e48d5e413e1a942193ffeda",
    "newsreader-Newsreader[opsz,wght].ttf": "8a08d13f8a6c0d51be379a60af84f945f65369a67e509ee3c3bdcc421254d7c1",
    "newsreader-Newsreader-Italic[opsz,wght].ttf": "796668611f80b64d5adf182fde3b6f29ed83b4e7cbec7b96937e84ac01364792",
    "notosanssc-NotoSansSC[wght].ttf": "a3041811a78c361b1de50f953c805e0244951c21c5bd412f7232ef0d899af0da",
    "notoserifsc-NotoSerifSC[wght].ttf": "050080d9255a86808f2945bffac582b31ef32bc36411ce29563b4961670c66f9",
}
# 首屏常用字按码位去重，店铺自定义文案仍可从其余字库按段加载。
SANS = (
    "。おすせたってでにのへべめられをアイウエォカキクグコサシジスセタダチッツテデトドナバパフプヘポマムメ"
    "モャラリルレロワン・ー一上不与专个中主么乐买交享人仅今仕付代件价优会位低体余作使供価保修值價儲充入內"
    "全公共关具内冊册准分切列创利券力务动助動務勿匹区单卡即厳发台号合后含告员周品員售商單团固图圖在型城報"
    "売备多天媒字存完官定实客容密対専尋属工已师带席帮帳幫平库店度座庫开式弹彈录後心必応怎惠意慧成或户报换"
    "控推提換援搜播擇操支收改政数數文料新方无日时明星時智暂暫替最會月服朗期本条极果架查标格案档條検極様模"
    "權款每池法注活流浅消深淺清演热無熱片版物独獨球理產用発登發直看真知码确確示私程稳空窗立站策筛简算管篩"
    "类精約納索細絞網線繁线编缺网置美者聚能自至與色荐薦藏號补表要規視规视訊設註証試詳語计订认设词试请貨販"
    "買費資質購账货质购资超路跳車轉车转软输込返迷退选透通速選部配重金録鍵钥销键門開間關门间阅队限隐隱音页"
    "顾频额风首验體高麼（），？"
)
SERIF = (
    "おすめカゴテリー下中今付会位余全册分单员品商席录心情户推搜支日注点热物理登确站算管类精索结荐薦订认详"
    "账购车选部门類额"
)
WEB = Path(__file__).resolve().parents[1] / "apps/web/classic"
DEST = WEB / "src/fonts"


def spans(points, gap=0):
    ranges = []
    for cp in sorted(points):
        if ranges and cp <= ranges[-1][1] + 1 + gap:
            ranges[-1][1] = cp
        else:
            ranges.append([cp, cp])
    return ", ".join(f"U+{x:X}" if x == y else f"U+{x:X}-{y:X}" for x, y in ranges)


def partitions(family, chars):
    if family.startswith("Noto"):
        shell = set(map(ord, SANS if family == "Noto Sans SC" else SERIF))
        shell.update(map(ord, "、。！？「」【】（）·：，；…￥"))
        # 让标点落在同一分段，避免为单个字符取整段扩展字库。
        ui = set()
        for file in (WEB / "src/i18n").rglob("*.ts"):
            ui.update(ord(c) for c in file.read_text(encoding="utf8") if ord(c) >= 0x3000)
        ui = (ui & chars) - shell
        rest = sorted(chars - ui - shell)
        # 字库按优先级从低到高声明。先列扩展字，后列通用界面及首屏字。
        for offset in range(0, len(rest), 1800):
            part = set(rest[offset : offset + 1800])
            yield f"ext-{min(part):04x}", part, spans(part, 20)
        yield "ui", ui, spans(ui)
        yield "home", chars & shell, spans(chars & shell)
    else:
        core = {
            c
            for c in chars
            if c < 0x100
            or 0x2000 <= c <= 0x206F
            or c
            in (
                0x131,
                0x152,
                0x153,
                0x2013,
                0x20AC,
                0x2122,
                0x2191,
                0x2193,
                0x2212,
                0x2215,
                0x2318,
                0xFEFF,
                0xFFFD,
            )
        }
        yield "ext", chars - core, spans(chars - core)
        yield "latin", core, spans(core)


def write_font(src, family, name, style, weight, label, points, ranges):
    file = f"{name}-{label}.woff2"
    options = subset.Options()
    options.name_IDs = ["*"]
    options.recalc_timestamp = False
    # 对称标点各在其指定的字库中，禁止子集工具把另一侧重复复制到当前分段。
    options.bidi_closure = False
    options.layout_features += ["tnum", "calt", "locl"]
    font = TTFont(src, recalcTimestamp=False, lazy=True)
    worker = subset.Subsetter(options=options)
    worker.populate(unicodes=points)
    worker.subset(font)
    if not family.startswith("Noto"):
        axes = {"wght": 400 if style == "italic" else (400, 400, int(weight.split()[-1]))}
        if family == "Inter":
            axes["opsz"] = 14
        instantiateVariableFont(font, axes, inplace=True)
    font.flavor = "woff2"
    font.save(DEST / file)
    font.close()
    with TTFont(DEST / file) as web:
        if set(web.getBestCmap()) != points:
            raise ValueError("字符集不一致 " + file)
    print(file, len(points), (DEST / file).stat().st_size, flush=True)
    return f"""@font-face {{
  font-family: "{family}";
  font-style: {style};
  font-weight: {weight};
  font-display: swap;
  src: url("./{file}") format("woff2");
  unicode-range: {ranges};
}}"""


def build(download):
    DEST.mkdir(parents=True, exist_ok=True)
    blocks = ["/* 由 scripts/fonts.py 生成。修改分段时需复核首屏与五语。 */"]
    notices = [
        "本地字体的来源、变更与许可",
        "https://github.com/google/fonts/tree/" + REVISION + "/ofl",
        "保留原字体设计，按字符范围拆分并转换为 WOFF2。字体文件遵循各自的 SIL Open Font License。",
    ]
    families = {
        "inter": ("Inter", "400 700"),
        "jetbrainsmono": ("JetBrains Mono", "400 600"),
        "newsreader": ("Newsreader", "400 600"),
        "notosanssc": ("Noto Sans SC", "400 700"),
        "notoserifsc": ("Noto Serif SC", "500 700"),
    }
    for filename, expected in SHA256.items():
        name = filename.split("-")[0]
        family, weight = families[name]
        src = download / filename
        if hashlib.sha256(src.read_bytes()).hexdigest() != expected:
            raise ValueError("字体来源不符 " + filename)
        style = "italic" if "Italic" in filename else "normal"
        if style == "italic":
            weight, name = "400", name + "-italic"
        else:
            notices.extend([family, (download / (name + "-OFL.txt")).read_text(encoding="utf8").strip()])
        with TTFont(src, lazy=True) as font:
            chars = set(font.getBestCmap())
        done = set()
        for label, points, ranges in partitions(family, chars):
            if not points or done & points:
                raise ValueError("分段不合法")
            blocks.append(write_font(src, family, name, style, weight, label, points, ranges))
            done.update(points)
        if done != chars:
            raise ValueError("分段不完整")
    (DEST / "faces.css").write_text("\n\n".join(blocks) + "\n", encoding="utf8", newline="\n")
    terms = "\n".join(line.rstrip() for line in "\n\n".join(notices).splitlines())
    (WEB / "public/fonts-OFL.txt").write_text(terms + "\n", encoding="utf8", newline="\n")


if __name__ == "__main__":
    build(Path(sys.argv[1]))
