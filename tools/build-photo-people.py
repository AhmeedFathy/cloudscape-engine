"""Process the AI crowd cut-outs into multi-view texture atlases + a manifest for engine/src/photocrowd.js.

  python tools/build-photo-people.py
    -> assets/photo-people/atlas0.webp (high tier) + atlas0-low.webp (half resolution, same layout) + manifest.json
       renders/photo/head-detect.jpg (head/feet detection), renders/walk/views-azimuth.jpg (every view with its camera azimuth)

Sources (read-only):
  assets/generated/crowd-people/pNN.png                    the original photo, camera directly BEHIND the person (azimuth 0)
  assets/generated/crowd-people/views/pNN_{front,left,front-left,back-left}.png   extra views, used when they exist at build time

Azimuth convention: the camera azimuth around the person, 0 = camera directly behind the person, 180 = directly in front,
+90 = camera on the person's RIGHT side, -90 = on the person's LEFT side. A person who faces screen-left in a photo is seen by the
camera from their left (-90); facing screen-right means +90. Mirroring an image negates its azimuth.
The facing direction of every side / three-quarter view is detected (toe direction + where the bright face skin sits in the head
silhouette) and written to renders/walk/views-azimuth.jpg to be checked by eye; AZ_OVERRIDE corrects any wrong image.

Per image: alpha remap (>=240 -> 255), trim, foot baseline (lowest substantially opaque row), head-top (NOT the hands), scaled so that
head-top-to-feet = the person's real height, edge colours decontaminated (bled outwards) so linear filtering / mip-mapping never gives dark fringes.
"""
import json, os, sys
import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'assets', 'generated', 'crowd-people')
VIEWS = os.path.join(SRC, 'views')
OUT = os.path.join(ROOT, 'assets', 'photo-people')
DBG = os.path.join(ROOT, 'renders', 'walk2')
WALK = os.path.join(ROOT, 'renders', 'walk2')
for d in (OUT, DBG, WALK): os.makedirs(d, exist_ok=True)

# three-quarter-back images (the back of a person who turns a little): they have no other views and are only ever drawn far away, always as their back
THREEQ = {6, 11, 16, 22, 28, 8, 13, 19, 25}
WOMEN = {1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31}
HEIGHT = {1: 1.68, 2: 1.78, 3: 1.64, 4: 1.80, 5: 1.66, 6: 1.90, 7: 1.70, 8: 1.74, 9: 1.62, 10: 1.83, 11: 1.67, 12: 1.76, 13: 1.72,
          14: 1.79, 15: 1.65, 16: 1.77, 17: 1.69, 18: 1.82, 19: 1.71, 20: 1.75, 21: 1.58, 22: 1.73, 23: 1.63, 24: 1.88, 25: 1.68,
          26: 1.81, 27: 1.75, 28: 1.85, 29: 1.60, 30: 1.78, 31: 1.64, 32: 1.84}
AIRBORNE = {18: 0.25, 31: 0.25, 21: 0.07}   # metres the feet are off the ground (jumpers, tiptoes)
# head-top row overrides, rows in the ORIGINAL image, key = image key ('p06' or 'p05_front'); filled in after checking head-detect.jpg
HEAD_OVERRIDE = {'p06': 124, 'p15': 205, 'p23': 157, 'p25': 220}
# manual corrections after looking at views-azimuth.jpg: image key -> camera azimuth in degrees (overrides the detected sign / nominal size)
AZ_OVERRIDE = {}
# nominal camera azimuth magnitude of each requested view
# (the generated 'front-left' photos read closer to 150 than 135 degrees; 'back-left' is optional and used whenever its file exists)
NOMINAL = {'front': 180.0, 'left': 90.0, 'front-left': 150.0, 'back-left': 45.0}

PERSON_PX = 700          # head-top-to-feet pixels in the atlas, high tier (reduced until everything fits the page)
EXTRA_SCALE = 0.62       # far-only people (back-only photos) are stored at this fraction of that resolution
PAGE = 4096
PAGE_H_MAX = 5120        # 4096 x 5120 RGBA + mips = 112 MB of GPU memory (limit 128 MB); the low tier is half of that in each direction (28 MB)
PAD = 28                 # gap between atlas cells (colour bled) so mip levels do not mix neighbours
MARGIN = 6


def remap_alpha(a):
    return np.clip(a.astype(np.float32) * (255.0 / 240.0), 0, 255).astype(np.uint8)


def detect(alpha):
    """returns (y0, base, head, cx) in the trimmed image."""
    m = alpha > 128
    rows = np.where(m.any(1))[0]; y0, y1 = rows[0], rows[-1]
    cnt = m.sum(1)
    base = y1
    while base > y0 and cnt[base] < 6: base -= 1
    H = base - y0
    hip = m[base - int(0.50 * H): base - int(0.35 * H)]
    xs = np.where(hip.any(0))[0]; cx = int(np.mean(np.where(hip)[1])) if hip.any() else int((xs[0] + xs[-1]) / 2)
    # head-top: morphological opening removes thin raised arms, hands and phones (thinner than ~11 cm) but keeps the head (~15 cm wide) and the
    # shoulders; the highest surviving pixel near the body axis is the top of the head (hair included, hands never).
    r = max(2, int(0.032 * H))
    wx0, wx1 = max(0, cx - int(0.22 * H)), min(m.shape[1], cx + int(0.22 * H) + 1)
    win = np.zeros_like(m); win[:, wx0:wx1] = m[:, wx0:wx1]
    er = ndimage.distance_transform_edt(win) >= r                     # erosion by a disk of radius r (fast, via the distance transform)
    op = ndimage.distance_transform_edt(~er) <= r                     # dilation back: an opening
    op &= win
    rows_o = np.where(op[: base].any(1))[0]
    head = int(rows_o[0]) if len(rows_o) else y0
    return int(y0), int(base), int(head), int(cx)


def bleed(rgb, known, iters):
    """fill colour where not known from the nearest known pixels (iterated 8-neighbour average)."""
    rgb = rgb.astype(np.float32).copy(); known = known.copy()
    for _ in range(iters):
        if known.all(): break
        acc = np.zeros_like(rgb); wsum = np.zeros(known.shape, np.float32)
        k = known.astype(np.float32)
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                if dy == 0 and dx == 0: continue
                acc += np.roll(np.roll(rgb * k[..., None], dy, 0), dx, 1)
                wsum += np.roll(np.roll(k, dy, 0), dx, 1)
        new = (wsum > 0) & ~known
        rgb[new] = acc[new] / wsum[new][:, None]
        known = known | new
    return rgb


def load(path):
    im = Image.open(path).convert('RGBA')
    a = np.array(im)
    alpha = remap_alpha(a[..., 3])
    ys, xs = np.where(alpha > 3)
    x0, x1, y0, y1 = max(0, xs.min() - MARGIN), min(a.shape[1], xs.max() + 1 + MARGIN), max(0, ys.min() - MARGIN), min(a.shape[0], ys.max() + 1 + MARGIN)
    return a[y0:y1, x0:x1, :3], alpha[y0:y1, x0:x1], (x0, y0)


def facing_votes(rgb, al, y0, base, head, cx):
    """Which way the person faces on screen: -1 = screen-left, +1 = screen-right (0 = unsure). Two independent cues:
    (a) the toes: the foot sticks out further in front of the ankle than behind it;
    (b) the face: bright skin sits towards the facing side of the head silhouette, the hair (dark) towards the back."""
    H = base - head
    m = al > 128
    # (a) feet: the lowest 4% of the figure against the shin axis 12% above the floor
    sh = m[base - int(0.16 * H): base - int(0.09 * H)]
    if not sh.any(): fa = 0.0
    else:
        ax = np.where(sh)[1].mean()
        ft = m[base - int(0.04 * H): base + 1]; fx = np.where(ft)[1]
        fa = ((fx.max() - ax) - (ax - fx.min())) / max(1.0, H * 0.12) if len(fx) else 0.0
    # (b) head: luminance centroid of the head rows (head-top .. +13%) against the silhouette centroid
    hy1 = head + int(0.13 * H); hm = m[head:hy1]
    ys, xs = np.where(hm)
    fb = 0.0
    if len(xs):
        lum = (rgb[head:hy1].astype(np.float32) @ np.array([0.3, 0.59, 0.11], np.float32))
        w = lum[hm]
        # only the brighter half of the head counts (face skin, not the dark hair)
        thr = np.median(w); sel = w >= thr
        fb = (np.average(xs[sel], weights=w[sel] + 1e-3) - xs.mean()) / max(1.0, 0.09 * H)
    return fa, fb


def main():
    only_check = '--check' in sys.argv
    items = []   # one per image
    for n in range(1, 33):
        files = [('back', os.path.join(SRC, 'p%02d.png' % n))]
        for v in ('front', 'left', 'front-left', 'back-left'):
            f = os.path.join(VIEWS, 'p%02d_%s.png' % (n, v))
            if os.path.isfile(f) and n not in THREEQ: files.append((v, f))
        for v, f in files:
            key = 'p%02d' % n if v == 'back' else 'p%02d_%s' % (n, v)
            try:
                rgb, al, (ox, oy) = load(f)
            except Exception as e:
                print('SKIP unreadable', f, e); continue
            y0, base, head, cx = detect(al)
            if key in HEAD_OVERRIDE: head = HEAD_OVERRIDE[key] - oy
            it = dict(n=n, v=v, key=key, rgb=rgb, al=al, y0=y0, base=base, head=head, cx=cx)
            if v in ('left', 'front-left', 'back-left'):
                fa, fb = facing_votes(rgb, al, y0, base, head, cx)
                it['fa'], it['fb'] = float(fa), float(fb)
                # the toes are decisive in a profile; in a three-quarter view the head offset is the better cue
                score = fa * (1.0 if v == 'left' else 0.5) + fb * (0.7 if v == 'left' else 1.2)   # back-left: the face is hidden, the toes / head offset still say which way the body turns
                face = 1 if score > 0 else -1
                it['face'] = face
                mag = NOMINAL[v]
                it['az'] = face * mag
            elif v == 'front': it['az'] = 180.0
            else: it['az'] = 0.0
            if key in AZ_OVERRIDE: it['az'] = float(AZ_OVERRIDE[key])
            items.append(it)

    by_n = {}
    for it in items: by_n.setdefault(it['n'], []).append(it)
    for n, lst in by_n.items(): lst.sort(key=lambda t: t['az'])

    # ---- debug sheet 1: the detected head-top (green), baseline (red), body centre (yellow), bbox top (blue)
    th = 300; cells = []
    for it in items:
        im = Image.fromarray(np.dstack([it['rgb'], it['al']]), 'RGBA'); bg = Image.new('RGBA', im.size, (40, 36, 80, 255)); bg.alpha_composite(im)
        d = ImageDraw.Draw(bg)
        d.line([(0, it['head']), (bg.width, it['head'])], fill=(0, 255, 0, 255), width=3)
        d.line([(0, it['base']), (bg.width, it['base'])], fill=(255, 0, 0, 255), width=3)
        d.line([(it['cx'], 0), (it['cx'], bg.height)], fill=(255, 255, 0, 255), width=2)
        d.line([(0, it['y0']), (bg.width, it['y0'])], fill=(80, 160, 255, 255), width=2)
        s = th / bg.height; bg = bg.resize((max(1, int(bg.width * s)), th), Image.LANCZOS)
        ImageDraw.Draw(bg).text((4, 4), it['key'], fill=(255, 255, 255, 255))
        cells.append(bg.convert('RGB'))
    perrow = 16; rows = [cells[i:i + perrow] for i in range(0, len(cells), perrow)]
    W = max(sum(c.width + 4 for c in r) for r in rows); sheet = Image.new('RGB', (W, (th + 4) * len(rows)), (10, 10, 18))
    for j, r in enumerate(rows):
        x = 0
        for c in r: sheet.paste(c, (x, j * (th + 4))); x += c.width + 4
    sheet.save(os.path.join(DBG, 'head-detect.jpg'), quality=85)

    # ---- debug sheet 2: every multi-view person, the views in azimuth order, labelled
    multis = [n for n, l in by_n.items() if len(l) > 1]
    th2 = 360; rows = []
    for n in sorted(multis):
        cells = []
        for it in by_n[n]:
            im = Image.fromarray(np.dstack([it['rgb'], it['al']]), 'RGBA'); bg = Image.new('RGBA', im.size, (40, 36, 80, 255)); bg.alpha_composite(im)
            s = th2 / bg.height; bg = bg.resize((max(1, int(bg.width * s)), th2), Image.LANCZOS).convert('RGB')
            if bg.width < 300:   # wide enough for the labels
                pad = Image.new('RGB', (300, th2), (40, 36, 80)); pad.paste(bg, ((300 - bg.width) // 2, 0)); bg = pad
            d = ImageDraw.Draw(bg)
            d.rectangle([0, 0, bg.width, 34], fill=(0, 0, 0))
            arrow = ''
            if 'face' in it: arrow = '  faces ' + ('SCREEN-LEFT' if it['face'] < 0 else 'SCREEN-RIGHT') + ' (toe %+.2f head %+.2f)' % (it['fa'], it['fb'])
            d.text((4, 3), '%s  az %+.0f  (camera %s)' % (it['key'], it['az'], 'behind' if abs(it['az']) < 1 else 'in front' if abs(it['az']) > 179 else 'on their ' + ('RIGHT' if it['az'] > 0 else 'LEFT')), fill=(255, 255, 0))
            d.text((4, 18), arrow.strip() if arrow else {'back': 'camera behind', 'front': 'camera in front'}.get(it['v'], ''), fill=(180, 255, 180))
            cells.append(bg)
        rows.append(cells)
    if rows:
        W = max(sum(c.width + 4 for c in r) for r in rows); sheet = Image.new('RGB', (W, (th2 + 4) * len(rows)), (10, 10, 18))
        for j, r in enumerate(rows):
            x = 0
            for c in r: sheet.paste(c, (x, j * (th2 + 4))); x += c.width + 4
        # split into pages of 4 people so each stays readable
        per = 4; k = 0
        for i in range(0, len(rows), per):
            part = rows[i:i + per]; Wp = max(sum(c.width + 4 for c in r) for r in part)
            sh = Image.new('RGB', (Wp, (th2 + 4) * len(part)), (10, 10, 18))
            for j, r in enumerate(part):
                x = 0
                for c in r: sh.paste(c, (x, j * (th2 + 4))); x += c.width + 4
            sh.save(os.path.join(WALK, 'views-azimuth-%d.jpg' % k), quality=85); k += 1
        # the single combined sheet: all people, smaller
        small = sheet.resize((max(1, sheet.width // 2), max(1, sheet.height // 2)), Image.LANCZOS)
        small.save(os.path.join(WALK, 'views-azimuth.jpg'), quality=80)
    if only_check:
        for n in sorted(by_n): print('p%02d' % n, [(t['v'], t['az'], round(t.get('fa', 0), 2), round(t.get('fb', 0), 2)) for t in by_n[n]])
        return

    # ---- classes
    persons_src = []
    for n in range(1, 33):
        lst = by_n.get(n, [])
        vs = {t['v'] for t in lst}
        airborne = AIRBORNE.get(n, 0.0)
        if 'front' not in vs or len(vs) < 3 or n in THREEQ: cls = 'back' if 'front' not in vs else 'far'
        else: cls = 'far' if airborne > 0.1 else 'multi'
        if n in THREEQ: cls = 'back'
        persons_src.append((n, cls, lst))

    # ---- atlas: head-to-feet = px for every view, shelf-pack, shrink px until it fits the page
    def layout(px):
        S = []
        for n, cls, lst in persons_src:
            for it in lst:
                p = px * (EXTRA_SCALE if cls == 'back' else 1.0)
                sc = p / max(1, it['base'] - it['head'])
                w, h = max(1, round(it['rgb'].shape[1] * sc)), max(1, round(it['rgb'].shape[0] * sc))
                S.append((it, n, sc, w, h))
        order = sorted(S, key=lambda t: -t[4]); x = y = shelf = 0; pos = {}
        for it, n, sc, w, h in order:
            if x + w + PAD > PAGE: x = 0; y += shelf + PAD; shelf = 0
            pos[it['key']] = (x + PAD // 2, y + PAD // 2); x += w + PAD; shelf = max(shelf, h)
        return S, pos, y + shelf + PAD
    px = PERSON_PX
    while True:
        S, pos, used = layout(px)
        if used <= PAGE_H_MAX: break
        px -= 10
    PH = int(np.ceil(used / 64.0) * 64)
    print('person px', px, 'page', PAGE, 'x', PH, '(%d images)' % len(S))
    atlas_rgb = np.zeros((PH, PAGE, 3), np.uint8); atlas_a = np.zeros((PH, PAGE), np.uint8)
    cls_of = {n: cls for n, cls, _ in persons_src}
    cells = {}
    for it, n, sc, w, h in S:
        im = Image.fromarray(np.dstack([it['rgb'], it['al']]), 'RGBA').convert('RGBa').resize((w, h), Image.LANCZOS).convert('RGBA')
        a = np.array(im); al = a[..., 3]; rgb = a[..., :3]
        known = al >= 215
        filled = bleed(rgb, known, PAD)
        out = np.where(known[..., None], rgb.astype(np.float32), filled)
        part = (~known) & (al > 0)
        wgt = (al[part].astype(np.float32) / 215.0)[:, None] * 0.35
        out[part] = out[part] * (1 - wgt) + rgb[part].astype(np.float32) * wgt
        x, y = pos[it['key']]
        P = PAD // 2
        pad_rgb = np.zeros((h + 2 * P, w + 2 * P, 3), np.float32); pad_rgb[P:P + h, P:P + w] = out
        kn = np.zeros((h + 2 * P, w + 2 * P), bool); kn[P:P + h, P:P + w] = True
        pad_rgb = bleed(pad_rgb, kn, P + 2)
        atlas_rgb[y - P:y + h + P, x - P:x + w + P] = np.clip(pad_rgb, 0, 255).astype(np.uint8)
        atlas_a[y:y + h, x:x + w] = al
        cells[it['key']] = dict(k=it['v'], az=it['az'], u0=round(x / PAGE, 6), v0=round(y / PH, 6), u1=round((x + w) / PAGE, 6), v1=round((y + h) / PH, 6), w=w, h=h,
                                baseline=round((it['base'] + 1) * sc, 1), headTop=round(it['head'] * sc, 1), cx=round(it['cx'] * sc, 1))
    man = {'page': PAGE, 'pageH': PH, 'personPx': px, 'persons': []}
    stats = []
    for n, cls, lst in persons_src:
        back = next(t for t in lst if t['v'] == 'back')
        # collision radius: the body width (median over the torso and legs, arms hanging included) in metres
        m = back['al'] > 128; H = back['base'] - back['head']; k = HEIGHT[n] / max(1, H)
        wds = []
        for f in np.linspace(0.18, 0.60, 12):
            r = m[back['base'] - int(f * H)]; xs = np.where(r)[0]
            if len(xs): wds.append((xs.max() - xs.min() + 1) * k)
        wm = float(np.median(wds)) if wds else 0.5
        radius = float(np.clip(0.5 * wm * 0.78, 0.27, 0.42))
        armsup = bool((back['head'] - back['y0']) > 0.06 * (back['base'] - back['y0']))
        views = [cells[t['key']] for t in lst]
        man['persons'].append(dict(id='p%02d' % n, n=n, cls=cls, height_m=HEIGHT[n], airborne_m=AIRBORNE.get(n, 0.0), female=n in WOMEN,
                                   armsUp=armsup, radius_m=round(radius, 3), views=views))
        stats.append((n, cls, [(t['v'], t['az']) for t in lst]))
    json.dump(man, open(os.path.join(OUT, 'manifest.json'), 'w'), indent=0)
    img = Image.fromarray(np.dstack([atlas_rgb, atlas_a]), 'RGBA')
    path = os.path.join(OUT, 'atlas0.webp')
    img.save(path, 'WEBP', quality=80, alpha_quality=92, method=5, exact=True)
    # low tier: the same layout at half resolution (colour and alpha scaled separately, so the bled edge colours survive)
    lo_rgb = Image.fromarray(atlas_rgb).resize((PAGE // 2, PH // 2), Image.LANCZOS)
    lo_a = Image.fromarray(atlas_a).resize((PAGE // 2, PH // 2), Image.LANCZOS)
    low = Image.merge('RGBA', (*lo_rgb.split(), lo_a))
    pl = os.path.join(OUT, 'atlas0-low.webp')
    low.save(pl, 'WEBP', quality=78, alpha_quality=90, method=5, exact=True)
    bg = Image.new('RGBA', img.size, (70, 60, 120, 255)); bg.alpha_composite(img); bg.convert('RGB').resize((1024, int(1024 * PH / PAGE))).save(os.path.join(DBG, 'atlas-preview.jpg'), quality=85)
    mb = lambda w, h: w * h * 4 * 4 / 3 / 1048576
    print('atlas0.webp %.2f MB, atlas0-low.webp %.2f MB' % (os.path.getsize(path) / 1e6, os.path.getsize(pl) / 1e6))
    print('GPU memory incl. mips: high %.0f MB (%dx%d), low %.0f MB (%dx%d)' % (mb(PAGE, PH), PAGE, PH, mb(PAGE // 2, PH // 2), PAGE // 2, PH // 2))
    print('people: %d' % len(stats), ' classes:', {c: sum(1 for s in stats if s[1] == c) for c in ('multi', 'far', 'back')})
    nv = {}
    for n, cls, vl in stats: nv[len(vl)] = nv.get(len(vl), 0) + 1
    print('people by number of views:', nv)
    allv = {'front', 'left', 'front-left'}
    for n, cls, vl in stats:
        have = {v for v, _ in vl}
        miss = sorted(allv - have) if n not in THREEQ else ['(three-quarter back photo: back only by design)']
        print('p%02d' % n, cls.ljust(5), 'views', ', '.join('%s %+.0f' % (v, a) for v, a in vl), ('| MISSING ' + ', '.join(miss)) if miss else '')


if __name__ == '__main__':
    main()
