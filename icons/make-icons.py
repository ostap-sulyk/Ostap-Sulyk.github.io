# Writes icon.svg (rounded, for tabs and Android) and icon-full.svg (square, for iPhone and maskable icons).
# The PNGs are those two rendered at 512px with headless Chromium, then scaled with sips.
import math
C=256
COLORS=["#7BA3CE","#6DC382","#BB954E","#9888BF"]
HELD=[.30,.27,.23,.20]     # inner ring: what's held
TARGET=[.24,.31,.25,.20]   # outer ring: the targets, so its edges fall elsewhere; both rings start at the top
GAP=14   # straight gap between neighbours, the same width at every radius, so both rings' edges sit on one line

def pt(r,a): return (C+r*math.sin(a), C-r*math.cos(a))   # 0 rad = 12 o'clock, clockwise
def sector(a0,a1,r0,r1,round_):
    """Ring piece between two boundary lines offset GAP/2 from the radial lines at a0 and a1. The shape is drawn
    inset by `round_` and stroked 2*round_ wide with round joins, so its outline lands exactly on those lines and radii."""
    off=GAP/2+round_; ri,ro=r0+round_,r1-round_
    s=lambda r: math.asin(off/r)
    p=[pt(ro,a0+s(ro)),pt(ro,a1-s(ro)),pt(ri,a1-s(ri)),pt(ri,a0+s(ri))]
    big=lambda r:1 if (a1-s(r))-(a0+s(r))>math.pi else 0
    f=lambda q:f"{q[0]:.2f} {q[1]:.2f}"
    return (f'M{f(p[0])} A{ro} {ro} 0 {big(ro)} 1 {f(p[1])} L{f(p[2])} A{ri} {ri} 0 {big(ri)} 0 {f(p[3])}Z')

def ring(shares,r0,r1,round_,extra):
    out=[]; a=0
    for color,share in zip(COLORS,shares):
        a0,a1=a,a+share*2*math.pi; a=a1
        out.append(f'<path d="{sector(a0,a1,r0,r1,round_)}" fill="{color}" stroke="{color}" stroke-width="{2*round_}" stroke-linejoin="round"{extra}/>')
    return out

def art():
    return "\n    ".join(ring(TARGET,191,205,4,' opacity=".55"')+ring(HELD,106,162,10,""))

def svg(rounded):
    bg='<rect width="512" height="512" rx="112" fill="#1c1c1c"/>' if rounded else '<rect width="512" height="512" fill="#1c1c1c"/>'
    scale=.9
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  {bg}
  <g transform="translate(256 256) scale({scale}) translate(-256 -256)">
    {art()}
  </g>
</svg>
'''
open("icon.svg","w").write(svg(True)); open("icon-full.svg","w").write(svg(False))
