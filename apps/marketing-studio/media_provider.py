"""Optional text-only background generator on a trusted local loopback service."""
import base64
import binascii
import http.client
import io
import ipaddress
import json
import os
from urllib.parse import urlsplit

from PIL import Image, ImageOps


def provider_name():
    return "stable-diffusion-local" if os.environ.get("STUDIO_SD_URL") else "template"


def generate_background(prompt, size):
    """Return an RGB canvas in the requested size. The default template uses no model."""
    address=os.environ.get("STUDIO_SD_URL")
    if not address:
        return None
    try:
        target=urlsplit(address)
        host=ipaddress.ip_address(target.hostname or "")
        port=target.port or 7860
        if (target.scheme!="http" or not host.is_loopback or target.username is not None or
                target.password is not None or target.query or target.fragment or target.path not in ("","/")):
            raise ValueError
    except ValueError:
        raise ValueError("배경 모델은 로컬 루프백 IP와 HTTP 포트로 설정하세요.") from None
    if (not isinstance(prompt,str) or not prompt.strip() or len(prompt)>600 or
            any(ord(c)<32 for c in prompt)):
        raise ValueError("배경 설명은 1~600자의 한 줄 문장으로 입력하세요.")
    if not isinstance(size,(tuple,list)) or len(size)!=2 or any(type(x) is not int or not 64<=x<=2048 for x in size):
        raise ValueError("배경 제작 크기를 확인하세요.")
    scale=min(1,640/max(size))
    dimensions=tuple(max(64,round(v*scale/64)*64) for v in size)
    payload={"prompt":prompt,"negative_prompt":"text, letters, logo, watermark, product packaging",
             "width":dimensions[0],"height":dimensions[1],"steps":16,"batch_size":1,"n_iter":1,
             "send_images":True,"save_images":False}
    connection=http.client.HTTPConnection(str(host),port,timeout=60)
    try:
        connection.request("POST","/sdapi/v1/txt2img",json.dumps(payload).encode(),
                           {"Content-Type":"application/json","Accept":"application/json","Accept-Encoding":"identity"})
        response=connection.getresponse()
        if response.status!=200:
            raise ValueError(f"배경 모델 응답 오류 (HTTP {response.status})")
        if response.headers.get_content_type()!="application/json" or response.headers.get("Content-Encoding","identity")!="identity":
            raise ValueError("배경 모델 JSON 응답 형식을 확인하세요.")
        data=response.read(4_000_001)
        if len(data)>4_000_000:
            raise ValueError("배경 모델 응답 용량을 초과했습니다.")
    except (OSError,http.client.HTTPException):
        raise ValueError("로컬 배경 모델 연결 시간 또는 연결 상태를 확인하세요.") from None
    finally:
        connection.close()
    try:
        reply=json.loads(data)
        images=reply["images"]
        if not isinstance(images,list) or len(images)!=1 or not isinstance(images[0],str):
            raise ValueError
        raw=base64.b64decode(images[0],validate=True)
        with Image.open(io.BytesIO(raw),formats=["PNG"]) as img:
            if img.size!=dimensions or getattr(img,"n_frames",1)!=1:
                raise ValueError
            img.verify()
        with Image.open(io.BytesIO(raw),formats=["PNG"]) as img:
            clean=img.convert("RGB")
            clean.info.clear()
        return ImageOps.fit(clean,tuple(size),method=Image.Resampling.LANCZOS)
    except (KeyError,TypeError,ValueError,binascii.Error,OSError,Image.DecompressionBombError,IndexError,SyntaxError):
        raise ValueError("배경 모델이 유효한 단일 PNG를 반환하지 않았습니다.") from None
