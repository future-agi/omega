"""Draws the desktop wallpaper once, at image build time: a dark diagonal gradient, the name and a one-line hint, and the terminal's icon.

Usage: python3 wallpaper.py <wallpaper.png> [xterm-icon.png [wallpaper-bare.png]]. Runs in the image's wallpaper build stage only; nothing of
it reaches the desktop image but the PNGs. wallpaper-bare.png is the same wallpaper without the hint: the desktop shows it while an app
window is open (see window-background.sh).

The hint sits at the bottom of the screen, just above the task bar, so a window opened in the middle of the screen (the terminal opens
centred) does not cover half of it and leave a cut fragment of the text beside the window.
"""

import sys

from PIL import Image, ImageDraw, ImageFont

WIDTH, HEIGHT = 1280, 800
TOP_LEFT, BOTTOM_RIGHT = (0x2E, 0x34, 0x40), (0x4C, 0x56, 0x6A)
NAME, HINT = "Omega", "Desktop ready. Apps open here when the agent starts them."
TRAY_HEIGHT = 28
HINT_BOTTOM_MARGIN = 10
HINT_SIZE = 24
FONTS = "/usr/share/fonts/truetype/dejavu/"


def draw_xterm_icon(out: str) -> None:
    """The terminal's icon: a dark rounded square with a cyan prompt, 32 by 32, for the title bar and the task bar."""
    size = 32
    icon = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(icon)
    draw.rounded_rectangle((1, 3, size - 2, size - 4), radius=5, fill=(0x1E, 0x22, 0x2A, 255), outline=(0x88, 0xC0, 0xD0, 255), width=2)
    draw.line((8, 11, 14, 16, 8, 21), fill=(0x88, 0xC0, 0xD0, 255), width=3, joint="curve")
    draw.line((17, 22, 24, 22), fill=(0xEC, 0xEF, 0xF4, 255), width=3)
    icon.save(out, "PNG", optimize=True)


def main(out: str, icon_out: str = "", bare_out: str = "") -> None:
    image = Image.new("RGB", (WIDTH, HEIGHT))
    pixels = image.load()
    span = WIDTH + HEIGHT - 2
    for y in range(HEIGHT):
        for x in range(WIDTH):
            t = (x + y) / span
            pixels[x, y] = tuple(round(a + (b - a) * t) for a, b in zip(TOP_LEFT, BOTTOM_RIGHT))
    draw = ImageDraw.Draw(image)
    name_font = ImageFont.truetype(FONTS + "DejaVuSans-Bold.ttf", 120)
    left, top, right, bottom = draw.textbbox((0, 0), NAME, font=name_font)
    draw.text(((WIDTH - (right - left)) / 2 - left, HEIGHT / 2 - 60 - (bottom - top) / 2 - top), NAME, font=name_font, fill=(0xEC, 0xEF, 0xF4))
    if bare_out:
        image.save(bare_out, "PNG", optimize=True)
    hint_font = ImageFont.truetype(FONTS + "DejaVuSans.ttf", HINT_SIZE)
    left, top, right, bottom = draw.textbbox((0, 0), HINT, font=hint_font)
    hint_y = HEIGHT - TRAY_HEIGHT - HINT_BOTTOM_MARGIN - bottom
    draw.text(((WIDTH - (right - left)) / 2 - left, hint_y), HINT, font=hint_font, fill=(0x88, 0xC0, 0xD0))
    image.save(out, "PNG", optimize=True)
    if icon_out:
        draw_xterm_icon(icon_out)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "", sys.argv[3] if len(sys.argv) > 3 else "")
