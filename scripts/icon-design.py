import sys
from PIL import Image, ImageDraw, ImageFilter
logo=Image.open("/home/claude/nugulient-gh/brand/neogul-logo.png").convert("RGBA")
S=512
def rr(size,r,fill,outline=None,w=0):
    im=Image.new("RGBA",(size,size),(0,0,0,0));d=ImageDraw.Draw(im)
    d.rounded_rectangle([0,0,size-1,size-1],r,fill=fill,outline=outline,width=w);return im
def fit(img,box):
    b=img.getbbox();img=img.crop(b);k=box/max(img.size);return img.resize((round(img.width*k),round(img.height*k)),Image.LANCZOS)
def paste_c(base,img,dy=0):
    base.alpha_composite(img,((base.width-img.width)//2,(base.height-img.height)//2+dy))
# A: 나무 간판 판 (런처 상단 간판과 같은 원목 + 크림)
A=Image.new("RGBA",(S,S),(0,0,0,0))
A.alpha_composite(rr(S,96,(94,58,36,255)))
inner=rr(S-36,80,(138,90,59,255)); A.alpha_composite(inner,(18,18))
plate=rr(S-96,62,(247,238,214,255),(94,58,36,255),8); A.alpha_composite(plate,(48,48))
for x,y in [(40,40),(S-56,40),(40,S-56),(S-56,S-56)]:
    ImageDraw.Draw(A).rectangle([x,y,x+16,y+16],fill=(232,196,150,255),outline=(94,58,36,255),width=4)
paste_c(A,fit(logo,370))
# B: 로고 + 오른쪽 아래 실행(▶) 배지
B=Image.new("RGBA",(S,S),(0,0,0,0)); paste_c(B,fit(logo,470),-45)
badge=Image.new("RGBA",(170,170),(0,0,0,0));d=ImageDraw.Draw(badge)
d.ellipse([0,0,169,169],fill=(242,166,90,255),outline=(255,255,255,255),width=12)
d.polygon([(66,44),(66,126),(130,85)],fill=(255,255,255,255))
B.alpha_composite(badge,(S-176,S-176))
# C: 런처 화면색 어두운 타일 + 주황 테두리
C=rr(S,110,(30,25,20,255),(242,166,90,255),18)
glow=Image.new("RGBA",(S,S),(0,0,0,0));ImageDraw.Draw(glow).ellipse([90,90,S-90,S-90],fill=(242,166,90,70));glow=glow.filter(ImageFilter.GaussianBlur(40))
C.alpha_composite(glow); paste_c(C,fit(logo,410))
for n,im in [("A",A),("B",B),("C",C)]: im.save(f"opt{n}.png")
# 미리보기: 각 안을 큰 크기 + 작업표시줄 크기(32px) + 바탕화면 크기(48px), 밝은/어두운 바탕
W=3*300+40; prev=Image.new("RGB",(W,430),(240,240,240)); dd=ImageDraw.Draw(prev)
dd.rectangle([0,300,W,430],fill=(32,32,36))
for i,(n,im) in enumerate([("A",A),("B",B),("C",C)]):
    x=20+i*300
    prev.paste(im.resize((240,240),Image.LANCZOS),(x+20,20),im.resize((240,240),Image.LANCZOS))
    for j,sz in enumerate([48,32,24]):
        s=im.resize((sz,sz),Image.LANCZOS); prev.paste(s,(x+40+j*75,330+(48-sz)//2),s)
    dd.text((x+140,272),n,fill=(0,0,0))
prev.save("preview.png"); print("ok")
