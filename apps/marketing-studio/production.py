"""Render first-party media with local fonts and optionally a local video encoder."""
import hashlib
import math
import os
import shutil
import subprocess
import tempfile
import uuid
import wave
from array import array
from functools import lru_cache
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, ImageOps
from engine import find,record,result

SIZES={"square":(720,720),"portrait":(576,1024),"landscape":(1024,576)}
STYLES={"banner":"배너","comparison":"비교표","cards":"카드뉴스","short":"숏폼","ugc":"UGC","demo":"시연","story":"스토리"}
def ffmpeg():
    configured=os.environ.get("YK_FFMPEG")
    if configured: return configured
    binary=shutil.which("ffmpeg")
    if binary: return binary
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except ImportError:
        raise ValueError("영상 제작에는 FFmpeg 또는 imageio-ffmpeg가 필요합니다.")
@lru_cache(maxsize=80)
def font(size):
    candidates=[os.environ.get("YK_KOREAN_FONT"),"C:/Windows/Fonts/malgun.ttf","/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
                "/System/Library/Fonts/AppleSDGothicNeo.ttc"]
    for name in candidates:
        if name and Path(name).is_file(): return ImageFont.truetype(name,size)
    raise ValueError("한글 표시용 글꼴을 설치하거나 YK_KOREAN_FONT 경로를 지정하세요.")
def lines(draw,text,face,width):
    output=[]
    for paragraph in text.splitlines():
        line=""
        for c in paragraph:
            if line and draw.textlength(line+c,font=face)>width:
                output.append(line.rstrip()); line=""
            line+=c
        if line.strip(): output.append(line.strip())
    return output
def put(draw,text,x,y,w,h,size,color):
    for s in range(size,15,-2):
        face=font(s); parts=lines(draw,str(text)[:800],face,w)
        if len(parts)*(s+7)<=h: break
    max_lines=max(1,h//(s+7))
    if len(parts)>max_lines: parts=parts[:max_lines-1]+[parts[max_lines-1][:-1]+"…"]
    for row in parts:
        draw.text((x,y),row,font=face,fill=color); y+=s+7
def upload(ctx,identifier,pid):
    if not identifier: return None
    r=find(ctx,"uploads",identifier)
    if r.get("productId")!=pid or not r.get("rightsConfirmed"): raise ValueError("상품에 연결된 사용 허가 이미지가 필요합니다.")
    name=r["filename"]
    if Path(name).name!=name or not str(r["mime"]).startswith("image/"): raise ValueError("이미지 정보가 유효하지 않습니다.")
    with Image.open(ctx.files/name) as im:
        return ImageOps.exif_transpose(im).convert("RGBA")
def paste_fit(canvas,im,box):
    if im is None: return
    x,y,w,h=box
    fit=ImageOps.contain(im,(w,h),method=Image.Resampling.LANCZOS)
    canvas.paste(fit,(x+(w-fit.width)//2,y+(h-fit.height)//2),fit)
def frame(size,style,brand,heading,body,cta,product,logo,index,caption="",background=None):
    w,h=size; m=w//16
    themes=[("#142932","#88d7be","#f4f5e8"),("#29233c","#d9b8ed","#fff8eb"),("#263322","#d3df83","#faf9ed")]
    dark,accent,light=themes[int(hashlib.sha256((style+brand).encode()).hexdigest()[:4],16)%3]
    canvas=Image.new("RGB",size,light)
    if background is not None:
        canvas=Image.blend(ImageOps.fit(background.convert("RGB"),size),canvas,0.78)
    d=ImageDraw.Draw(canvas)
    d.rectangle((0,0,w,h//10),fill=dark)
    put(d,brand,m,8,w-m*4,h//12,24,light); paste_fit(canvas,logo,(w-m*3,6,m*2,h//12))
    upper=h//8; separator=h*48//100
    if style in {"comparison","비교표"}:
        d.line((w//2,upper,w//2,separator),fill=dark,width=2)
        put(d,"선택 기준",m,upper,w//2-m*2,h//13,22,dark)
        put(d,"자료에서 확인",w//2+m,upper,w//2-m*2,h//13,22,dark)
        put(d,heading,m,upper+h//12,w//2-m*2,h//4,32,dark)
        put(d,body,w//2+m,upper+h//12,w//2-m*2,h//4,26,dark)
        paste_fit(canvas,product,(m,separator,w-2*m,h//3))
    else:
        put(d,heading,m,upper,w-2*m,h*27//100,48 if style in {"banner","배너"} else 42,dark)
        d.rounded_rectangle((m,separator-12,w-m,separator-5),4,fill=accent)
        if product is not None:
            paste_fit(canvas,product,(m,separator,w//2-m,h*32//100))
            put(d,body,w//2+m,separator,w//2-2*m,h*32//100,26,dark)
        else: put(d,body,m,separator,w-2*m,h*30//100,32,dark)
    if caption:
        d.rectangle((0,h*80//100,w,h),fill=dark)
        put(d,caption,m,h*81//100,w-2*m,h*18//100,26,light)
    else:
        d.rectangle((0,h*85//100,w,h),fill=accent)
        put(d,cta,m,h*86//100,w-2*m,h//10,25,dark)
    if index>=0: d.rectangle((0,h-6,w*(index+1)//3,h),fill=dark)
    return canvas
def make_music(path,duration):
    track=array("h"); rate=16000
    tones=(220,261.63,329.63,293.66)
    for i in range(int(duration*rate)):
        t=i/rate; envelope=min(1,(t%1)*8,(1-t%1)*8)
        track.append(int(850*envelope*math.sin(2*math.pi*tones[int(t)%4]*t)))
    with wave.open(str(path),"wb") as out:
        out.setparams((1,2,rate,0,"NONE","")); out.writeframes(track.tobytes())
def speak(path,script):
    if os.name=="nt":
        command=("Add-Type -AssemblyName System.Speech; $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; "
                 "$v=$s.GetInstalledVoices() | Where-Object {$_.Enabled -and $_.VoiceInfo.Culture.Name -like 'ko*'} | Select-Object -First 1; "
                 "if (-not $v) {exit 2}; $s.SelectVoice($v.VoiceInfo.Name); $s.SetOutputToWaveFile($env:YK_RENDER_WAV); $s.Speak($env:YK_RENDER_SCRIPT); $s.Dispose()")
        args=["powershell.exe","-NoProfile","-NonInteractive","-Command",command]
    else:
        exe=shutil.which("espeak-ng")
        if not exe: raise ValueError("로컬 한국어 TTS 엔진이 설치되어 있지 않습니다.")
        args=[exe,"-v","ko","-w",str(path),"--stdin"]
    try:
        subprocess.run(args,input=script.encode(),env={**os.environ,"YK_RENDER_WAV":str(path),"YK_RENDER_SCRIPT":script},capture_output=True,timeout=90,check=True)
    except (OSError,subprocess.SubprocessError) as exc:
        raise ValueError("한국어 음성 합성을 완료하지 못했습니다. 로컬 한국어 음성을 확인하세요.") from exc
def encode(tmp,dest,frames,bgm,narration):
    duration=6
    if narration:
        speak(tmp/"voice.wav",narration)
        with wave.open(str(tmp/"voice.wav")) as f: duration=max(6,math.ceil(f.getnframes()/f.getframerate()))
    if duration>240: raise ValueError("나레이션을 4분 이내로 줄여 주세요.")
    duration=3*math.ceil(duration/3)
    for i,im in enumerate(frames): im.save(tmp/f"{i}.png")
    cmd=[ffmpeg(),"-hide_banner","-loglevel","error","-y","-framerate",f"3/{duration}","-i",str(tmp/"%d.png")]
    sounds=[]
    if bgm: make_music(tmp/"bgm.wav",duration); sounds.append(tmp/"bgm.wav")
    if narration: sounds.append(tmp/"voice.wav")
    for s in sounds: cmd.extend(["-i",str(s)])
    if len(sounds)==2: cmd.extend(["-filter_complex","[1:a][2:a]amix=inputs=2:duration=longest[a]","-map","0:v","-map","[a]"])
    if sounds: cmd.extend(["-c:a","aac"])
    cmd.extend(["-vf","fps=12","-t",str(duration),"-c:v","libx264","-preset","veryfast","-pix_fmt","yuv420p","-movflags","+faststart",str(dest)])
    try: subprocess.run(cmd,check=True,capture_output=True,timeout=180)
    except (OSError,subprocess.SubprocessError) as exc: raise ValueError("영상 인코딩에 실패했습니다. FFmpeg의 H.264 지원을 확인하세요.") from exc
    return duration
def render(p,ctx):
    ctx.list("sources")
    msg=find(ctx,"messages",p.get("messageId")); pid=msg["productId"]
    if p.get("productId") and p["productId"]!=pid: raise ValueError("선택한 상품과 메시지가 다릅니다.")
    prod=find(ctx,"products",pid); plan=find(ctx,"plans",msg["planId"])
    kind=p.get("type","image"); fmt=p.get("format","square"); formats=p.get("formats") or [fmt]
    if kind not in {"image","video"} or not isinstance(formats,list) or not 1<=len(formats)<=3 or any(f not in SIZES for f in formats): raise ValueError("지원하는 제작 형식과 규격을 선택하세요.")
    style=str(p.get("style") or ("short" if kind=="video" else "banner"))[:80]
    image_id=p.get("imageId") or prod.get("imageId"); logo_id=p.get("logoId") or prod.get("logoId")
    product,logo=upload(ctx,image_id,pid),upload(ctx,logo_id,pid)
    f=msg["fields"]; brand=prod.get("name") or prod.get("title","")
    source_ids=msg.get("sourceIds",[]); outputs=[]; paths=[]
    try:
        for fmt in dict.fromkeys(formats):
            size=SIZES[fmt]; cards=style in {"cards","카드뉴스"} and kind=="image"
            background=None
            if p.get("generateBackground") is True:
                from media_provider import generate_background
                prompt="Abstract editorial background, soft light, generous negative space; no text, logos or products. Layout: "+(style if style in STYLES else "banner")
                background=generate_background(prompt,size)
                if background is None: raise ValueError("관리자가 로컬 배경 생성 모델을 설정해야 합니다.")
            slides=[(f["headline"],f["hook"]),(f["topic"],f["core"]),(f["headline"],f["cta"])]
            if style in {"demo","시연","제품 시연 영상"}: slides=[(a,b) for a,b in zip(("준비","확인","다음 단계"),(f["hook"],f["core"],f["cta"]))]
            if style in {"ugc","UGC","UGC형 영상"}: slides=[("궁금한 점",f["hook"]),("등록 정보에서 확인",f["core"]),("내 선택 기준",f["cta"])]
            if style in {"story","스토리","스토리텔링 영상"}: slides=[("선택을 앞둔 순간",f["hook"]),("자료를 읽는 시간",f["core"]),("결정하기 전에",f["cta"])]
            if kind=="image" and not cards: slides=[(f["hook"] if style in {"comparison","비교표"} else f["imageText"],f["core"])]
            captions=[]
            if kind=="video":
                captions=str(f.get("captions","")).split("\n",2)
                script=str(f.get("script") or "").strip().split("\n",2)
                if script[0]:
                    slides=[(head,script[i] if i<len(script) else body) for i,(head,body) in enumerate(slides)]
            frames=[frame(size,style,brand,h,b,f["cta"],product,logo,i if len(slides)>1 else -1,
                          captions[i] if i<len(captions) else "",background) for i,(h,b) in enumerate(slides)]
            with tempfile.TemporaryDirectory(dir=ctx.output_dir) as folder:
                tmp=Path(folder); duration=None
                count=len(frames) if cards else 1
                for i in range(count):
                    name=uuid.uuid4().hex+(".mp4" if kind=="video" else ".png"); dest=ctx.output_dir/name
                    if kind=="video": duration=encode(tmp,tmp/name,frames,p.get("bgm") is True,f["narration"] if p.get("narration") is True else "")
                    else: frames[i].save(tmp/name)
                    (tmp/name).replace(dest); paths.append(dest)
                    data=dict(productId=pid,planId=plan["id"],messageId=msg["id"],messageVersion=msg["version"],type=kind,format=fmt,style=style,version=1,status="draft",
                          title=f["headline"]+(f" · {i+1}/{count}" if cards else ""),fileUrl="/files/"+name,filename=name,mime="video/mp4" if kind=="video" else "image/png",
                          sourceIds=source_ids,imageId=image_id,logoId=logo_id,width=size[0],height=size[1],duration=duration,bgm=bool(p.get("bgm")),narration=bool(p.get("narration")),
                          checks={"readability":"needs-human-review","rightsConfirmed":True,"evidenceCount":len(source_ids)},provider="local-pillow-ffmpeg")
                    data["backgroundProvider"]="stable-diffusion-local" if background is not None else "template"
                    if background is not None: data["backgroundModel"]=background.info.get("model") or "stable-diffusion-local"
                    from adops import quality_checks
                    data["checks"].update(quality_checks(ctx,data,msg))
                    outputs.append(ctx.add("assets",data))
            ctx.progress(min(95,20+70*len(outputs)//(len(formats)*count)))
        for role in (("video" if kind=="video" else "image"),"producer"):
            record(ctx,role,"asset.render",{"messageId":msg["id"],"messageVersion":msg["version"]},{"resultIds":[r["id"] for r in outputs]},model="pillow-ffmpeg",provider="local-renderer")
    except Exception:
        for path in paths: path.unlink(missing_ok=True)
        raise
    return result(outputs)
def run(action,payload,ctx):
    if action=="asset.render": return render(payload,ctx)
    import adops
    return adops.run(action,payload,ctx)
