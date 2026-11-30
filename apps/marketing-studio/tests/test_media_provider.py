"""Exercise the optional generator against a real loopback HTTP fixture."""
import base64
import io
import json
import os
from pathlib import Path
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch

from PIL import Image
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from media_provider import generate_background,provider_name


class ModelFixture(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def do_POST(self):
        payload=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.last=(self.path,payload)
        buffer=io.BytesIO()
        size=(payload["width"],payload["height"])
        if self.server.mode=="wrong-size":
            size=(5,5)
        Image.new("RGB",size,(10,20,30)).save(buffer,"JPEG" if self.server.mode=="jpeg" else "PNG")
        image=base64.b64encode(buffer.getvalue()).decode()
        body=json.dumps({"images":[image] if self.server.mode!="empty" else []}).encode()
        self.send_response(302 if self.server.mode=="redirect" else 200)
        if self.server.mode=="redirect":
            self.send_header("Location","/unexpected")
        self.send_header("Content-Type","text/html" if self.server.mode=="html" else "application/json")
        self.send_header("Content-Length",str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class BackgroundTest(unittest.TestCase):
    def test_default_and_config_validation(self):
        with patch.dict(os.environ,{"STUDIO_SD_URL":""}):
            self.assertEqual(provider_name(),"template")
            self.assertIsNone(generate_background("soft light",(1080,1080)))
        for url in ("https://example.org","http://localhost:7860","http://127.0.0.1:7860/path"):
            with self.subTest(url=url),patch.dict(os.environ,{"STUDIO_SD_URL":url}),self.assertRaises(ValueError):
                generate_background("soft light",(320,640))

    def test_local_transport_and_responses(self):
        server=HTTPServer(("127.0.0.1",0),ModelFixture)
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        try:
            with patch.dict(os.environ,{"STUDIO_SD_URL":f"http://127.0.0.1:{server.server_port}"}):
                server.mode="valid"
                self.assertEqual(provider_name(),"stable-diffusion-local")
                result=generate_background("soft studio light",(1080,1920))
                self.assertEqual(result.size,(1080,1920))
                self.assertEqual(result.getpixel((0,0)),(10,20,30))
                path,payload=server.last
                self.assertEqual(path,"/sdapi/v1/txt2img")
                self.assertEqual(max(payload["width"],payload["height"]),640)
                self.assertFalse(payload["save_images"])
                self.assertNotIn("init_images",payload)
                for mode in ("redirect","wrong-size","empty","jpeg","html"):
                    server.mode=mode
                    with self.subTest(mode=mode),self.assertRaises(ValueError):
                        generate_background("soft light",(256,256))
        finally:
            server.shutdown()
            thread.join()
            server.server_close()
