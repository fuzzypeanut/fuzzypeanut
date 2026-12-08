"""Create the Shell logo and favicons from the unmodified repository artwork."""
from collections import Counter, deque
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
OUTPUT = Path(__file__).resolve().parent / "public/assets"
source = Image.open(ROOT / "logo.png").convert("RGB")
width, height = source.size
pixels = list(source.get_flattened_data())
border = [*range(width), *range((height - 1) * width, width * height)]
border += [y * width + x for y in range(1, height - 1) for x in (0, width - 1)]
matte = Counter(pixels[index] for index in border).most_common(1)[0][0]

def neighbors(index):
    x, y = index % width, index // width
    if x: yield index - 1
    if x < width - 1: yield index + 1
    if y: yield index - width
    if y < height - 1: yield index + width

def background(index):
    return all(value >= channel - 6 for value, channel in zip(pixels[index], matte))

# Connected light regions can reach the canvas edge. Enclosed whites never enter
# this mask. Only the adjacent exterior antialiasing fringe is unmatted.
outside = bytearray(width * height)
queue = deque(border)
while queue:
    index = queue.popleft()
    if not outside[index] and background(index):
        outside[index] = 1
        queue.extend(neighbors(index))

rgba = []
for index, color in enumerate(pixels):
    if outside[index]:
        rgba.append((0, 0, 0, 0))
    elif max(color) - min(color) <= 6 and 24 < max(color) and any(outside[n] for n in neighbors(index)):
        alpha = max(1, round(255 * (1 - min(color[channel] / matte[channel] for channel in range(3)))))
        ink = tuple(max(0, min(255, round((value * 255 - (255 - alpha) * bg) / alpha)))
                    for value, bg in zip(color, matte))
        rgba.append((*ink, alpha))
    else:
        rgba.append((*color, 255))
artwork = Image.new("RGBA", source.size)
artwork.putdata(rgba)
left, top, right, bottom = artwork.getbbox()
OUTPUT.mkdir(parents=True, exist_ok=True)

bounds = (max(0, left - 28), max(0, top - 28), min(width, right + 28), min(height, bottom + 28))
cropped = artwork.crop(bounds)
cropped.save(OUTPUT / "fuzzypeanut-logo.png", optimize=True)
for size in (16, 32, 48, 180):
    icon = Image.new("RGBA", (size, size))
    mark = cropped.copy()
    mark.thumbnail((size, size), Image.Resampling.LANCZOS)
    icon.alpha_composite(mark, ((size - mark.width) // 2, (size - mark.height) // 2))
    icon.save(OUTPUT / f"favicon-{size}.png", optimize=True)
