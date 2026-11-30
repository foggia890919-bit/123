import http.client
import hashlib
import json
import os
from pathlib import Path
import secrets
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server import make_server


class ProxyOriginTest(unittest.TestCase):
    def test_private_origin_session_csrf_and_downloads(self):
        frontend = "https://studio.example.org"
        backend = "origin.example.org"
        secret = secrets.token_urlsafe(32)
        env = dict(STUDIO_ORIGIN=frontend, STUDIO_BACKEND_ORIGIN="https://" + backend,
                   STUDIO_PROXY_SECRET=secret)
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, env):
            srv = make_server("127.0.0.1", 0, folder, worker=False)
            thread = threading.Thread(target=srv.serve_forever, daemon=True)
            thread.start()
            try:
                def request(path, body=None, method=None, **headers):
                    client = http.client.HTTPConnection("127.0.0.1", srv.server_port, timeout=5)
                    try:
                        client.request(method or ("GET" if body is None else "POST"), path,
                                       None if body is None else json.dumps(body),
                                       {"Host": backend, "Content-Type": "application/json", **headers})
                        res = client.getresponse()
                        return res.status, dict(res.getheaders()), res.read()
                    finally:
                        client.close()

                trusted = {"X-Studio-Proxy-Secret": secret, "Origin": frontend}
                self.assertEqual(request("/api/session", **{"X-Forwarded-Host": frontend})[0], 403)
                self.assertEqual(request("/api/session", **(trusted | {"Host": "other.example.org"}))[0], 403)
                self.assertEqual(request("/api/setup", method="POST", **trusted)[0], 403)
                credentials = {"name": "tester", "password": secrets.token_urlsafe(24)}
                self.assertFalse(json.loads(request("/api/session", **trusted)[2])["needsSetup"])
                ticket=secrets.token_urlsafe(32)
                claim=dict(credentials,token=ticket)
                with patch.dict(os.environ,{"STUDIO_BACKEND_ORIGIN":"","STUDIO_ADMIN_CLAIM_SHA256":hashlib.sha256(ticket.encode()).hexdigest()}):
                    self.assertEqual(request("/api/claim-admin",method="POST",Origin=frontend)[0],403)
                    self.assertEqual(request("/api/claim-admin",method="POST",**{"X-Studio-Proxy-Secret":secret})[0],403)
                    self.assertEqual(request("/api/claim-admin",method="POST",**(trusted|{"Sec-Fetch-Site":"cross-site"}))[0],403)
                    self.assertEqual(request("/api/claim-admin",claim|{"token":secrets.token_urlsafe(32)},**trusted)[0],403)
                    status,headers,body=request("/api/claim-admin",claim,**trusted)
                    self.assertEqual(status,200)
                    self.assertEqual(json.loads(body)["user"]["role"],"admin")
                    self.assertIn("HttpOnly",headers["Set-Cookie"])
                    self.assertEqual(request("/api/claim-admin",claim,**trusted)[0],403)
                self.assertEqual(request("/api/login", method="POST", **(trusted | {"Origin": "https://other.example.org"}))[0], 403)
                status, headers, body = request("/api/login", credentials, **trusted)
                self.assertEqual(status, 200)
                self.assertIn("Secure", headers["Set-Cookie"])
                session = trusted | {"Cookie": headers["Set-Cookie"].split(";")[0]}
                self.assertEqual(request("/api/actions/backup", {}, **session)[0], 403)
                session["X-CSRF-Token"] = json.loads(body)["csrfToken"]
                status, _, body = request("/api/actions/backup", {}, **session)
                self.assertEqual(status, 200)
                path = json.loads(body)["url"]
                self.assertEqual(request(path, **trusted)[0], 403)
                self.assertEqual(request("/files/fixture.png", **trusted)[0], 403)
                status, headers, data = request(path, **session)
                self.assertEqual(status, 200)
                self.assertTrue(data.startswith(b"PK"))
                self.assertEqual(headers["Cache-Control"], "no-store")
                self.assertEqual(request("/api/logout", {}, **session)[0], 200)
                self.assertEqual(request(path, **session)[0], 403)
            finally:
                srv.shutdown()
                thread.join()
                srv.studio.close()
                srv.server_close()
