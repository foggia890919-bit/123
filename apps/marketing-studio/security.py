import base64
import http.client
import ipaddress
import io
import json
import socket
import ssl
import struct
from html.parser import HTMLParser
from urllib.parse import urlsplit, urljoin
from urllib.robotparser import RobotFileParser

from platform_store import require
from PIL import Image, ImageOps


class PinnedHTTPS(http.client.HTTPSConnection):
    def __init__(self, hostname, ip):
        super().__init__(hostname, timeout=5, context=ssl.create_default_context())
        self.ip = ip

    def connect(self):
        raw = socket.create_connection((self.ip,443), timeout=self.timeout)
        try:
            self.sock = self._context.wrap_socket(raw, server_hostname=self.host)
        except BaseException:
            raw.close()
            raise


class TextExtractor(HTMLParser):
    def __init__(self):
        super().__init__()
        self.hidden = 0
        self.parts = []
        self.og = {}
        self.jsonld = []
        self.capture = False

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag=="meta":
            prop=attrs.get("property") or attrs.get("name","")
            if prop in {"og:title","og:description","og:image","product:price:amount","product:price:currency"}:
                self.og[prop]=attrs.get("content","")
        if tag=="script":
            self.capture=attrs.get("type","").lower()=="application/ld+json"
        if tag in {"script","style","template","noscript"}:
            self.hidden += 1

    def handle_endtag(self, tag):
        if tag=="script":
            self.capture=False
        if tag in {"script","style","template","noscript"}:
            self.hidden = max(0, self.hidden-1)

    def handle_data(self, data):
        if self.capture:
            try:
                self.jsonld.append(json.loads(data))
            except (ValueError,RecursionError):
                pass
        if not self.hidden:
            self.parts.append(data.strip())

    def metadata(self,url):
        def scalar(value):
            return str(value).strip()[:2000] if isinstance(value,(str,int,float)) else ""
        queue=list(self.jsonld)
        product={}
        while queue:
            value=queue.pop()
            if isinstance(value,list):
                queue.extend(value)
            elif isinstance(value,dict):
                types=value.get("@type",[])
                if "Product" in (types if isinstance(types,list) else [types]):
                    product=value
                    break
                if "@graph" in value:
                    queue.append(value["@graph"])
        offers=product.get("offers",{})
        if isinstance(offers,list):
            offers=next((x for x in offers if isinstance(x,dict)),{})
        offers=offers if isinstance(offers,dict) else {}
        img=product.get("image") or self.og.get("og:image")
        if isinstance(img,list): img=next(iter(img),"")
        if isinstance(img,dict): img=img.get("url") or img.get("contentUrl")
        img=urljoin(url,img) if isinstance(img,str) and img else ""
        if urlsplit(img).scheme not in ("https","http"): img=""
        attrs=product.get("additionalProperty",[])
        if isinstance(attrs,dict): attrs=[attrs]
        pairs={scalar(r.get("name")):scalar(r.get("value")) for r in attrs[:60] if isinstance(r,dict) and scalar(r.get("name"))} if isinstance(attrs,list) else {}
        for k in ("brand","model","sku","color","material","size"):
            val=product.get(k)
            val=val.get("name") if isinstance(val,dict) else val
            if scalar(val): pairs[k]=scalar(val)
        return dict(title=scalar(product.get("name") or self.og.get("og:title")),description=scalar(product.get("description") or self.og.get("og:description")),
            price=scalar(offers.get("price") or self.og.get("product:price:amount")),currency=scalar(offers.get("priceCurrency") or self.og.get("product:price:currency")),
            imageUrl=img[:2048],attributes=pairs,usp=scalar(pairs.get("USP") or pairs.get("차별점")),sourceUrl=url)


def public_ip(value):
    ip = ipaddress.ip_address(value)
    return ip.is_global and not ip.is_multicast and not ip.is_reserved and not (
        isinstance(ip,ipaddress.IPv6Address) and (ip.ipv4_mapped or ip.sixtofour or ip.teredo))


def fetch_public(url):
    require(isinstance(url,str) and len(url) <= 2048 and not any(ord(c)<33 for c in url), "URL을 확인하세요.")
    dest = urlsplit(url)
    require(dest.scheme == "https" and dest.hostname and not dest.username and not dest.password
            and dest.port in (None,443) and not dest.fragment, "공개 HTTPS 주소만 지원합니다.")
    host = dest.hostname.encode("idna").decode("ascii")
    addresses = [x[4][0] for x in socket.getaddrinfo(host,443,type=socket.SOCK_STREAM)]
    require(addresses and all(public_ip(x) for x in addresses), "공개 인터넷 주소만 지원합니다.")

    def read(path):
        conn = PinnedHTTPS(host, addresses[0])
        try:
            conn.request("GET",path,headers={"User-Agent":"YKStudioBot/1.0","Accept-Encoding":"identity"})
            res = conn.getresponse()
            require(not res.getheader("Content-Encoding") or res.getheader("Content-Encoding") == "identity", "압축 응답을 지원하지 않습니다.")
            data = res.read(512001)
            require(len(data) <= 512000, "문서 크기 제한을 초과했습니다.")
            return res.status, res.headers, data
        finally:
            conn.close()

    status, _, data = read("/robots.txt")
    if status != 404:
        require(status == 200, "수집 허용 여부를 확인할 수 없습니다.")
        rules = RobotFileParser()
        rules.parse(data.decode("utf-8","replace").splitlines())
        require(rules.can_fetch("YKStudioBot",url), "사이트에서 자동 수집을 제한합니다.")
    status, headers, data = read((dest.path or "/") + (("?"+dest.query) if dest.query else ""))
    require(status == 200 and headers.get_content_type() in ("text/plain","text/html"), "허용된 텍스트 문서를 받을 수 없습니다.")
    value = data.decode(headers.get_content_charset() or "utf-8", "replace")
    metadata={}
    if headers.get_content_type()=="text/html":
        parser=TextExtractor()
        parser.feed(value)
        value=" ".join(s for s in parser.parts if s)
        metadata=parser.metadata(url)
        if any(v for k,v in metadata.items() if k!="sourceUrl"):
            value+="\n"+json.dumps(metadata,ensure_ascii=False)
    require(value.strip(), "문서에 텍스트가 없습니다.")
    return {"text":value[:24000],"metadata":metadata}


def image_upload(encoded):
    require(isinstance(encoded,str), "이미지 파일이 필요합니다.")
    try:
        data = base64.b64decode(encoded, validate=True)
    except ValueError:
        raise ValueError("잘못된 이미지 인코딩입니다.") from None
    require(0 < len(data) <= 5*1024*1024, "파일은 5 MiB 이하만 가능합니다.")
    try:
        with Image.open(io.BytesIO(data),formats=["PNG","JPEG"]) as img:
            require(img.width*img.height<=16000000 and getattr(img,"n_frames",1)==1,"정지 이미지 해상도를 확인하세요.")
            kind=img.format
            img.verify()
        with Image.open(io.BytesIO(data),formats=[kind]) as img:
            img.load()
            clean=ImageOps.exif_transpose(img).convert("RGBA" if kind=="PNG" else "RGB")
            clean.info.clear()
            out=io.BytesIO()
            clean.save(out,kind)
        require(out.tell()<=20*1024*1024,"정규화한 이미지가 너무 큽니다.")
        return out.getvalue(),kind.lower()
    except (OSError,Image.DecompressionBombError):
        raise ValueError("유효한 PNG 또는 JPEG 이미지를 선택하세요.") from None
