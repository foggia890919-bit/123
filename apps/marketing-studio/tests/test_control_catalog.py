import json
import os
import unittest
from unittest.mock import patch

from agent_control import catalog, providers


class CatalogTests(unittest.TestCase):
    def setUp(self):
        self.cfg = {c["id"]: c for c in catalog.definitions()}
        self.inputs = {"productId": "p", "objective": "상품 소개", "channel": "local"}
        self.knowledge = {"products": [{"id": "p", "description": "Blue cotton. Flat seams."}],
                          "market": [{"id": "m", "text": "Cotton clothing"}],
                          "competitors": [{"id": "c", "text": "Need a warmer coat?"}],
                          "reviews": [{"id": "v", "text": "How does it fit?"}],
                          "assets": [{"id": "a", "status": "approved"}, {"id": "x", "status": "draft"}],
                          "taxonomy": [{"id": "k", "kind": "designs", "name": "분할 화면"}],
                          "metrics": [{"id": "t", "currency": "KRW", "impressions": 60, "clicks": 3,
                                       "spend": 2, "revenue": 10, "returns": 1, "cogs": 3}]}
        self.ctx = {"knowledge": self.knowledge}

    def workflow(self):
        outputs = {}
        for step in catalog.plan_for():
            aid = step["agentId"]
            result = catalog.execute(self.cfg[aid], self.inputs, outputs, self.ctx)
            self.assertEqual(result["inputTokens"], 0)
            self.assertEqual(result["quality"], 100, aid)
            outputs[aid] = result["output"]
        return outputs

    def test_complete_evidence_workflow(self):
        outputs = self.workflow()
        self.assertEqual(len(outputs), 15)
        self.assertEqual(outputs["creative"]["concepts"][0]["layout"], "분할 화면")
        self.assertEqual(outputs["analyst"]["summaries"][0]["contribution"], 4)
        self.assertEqual(outputs["learning"]["experiments"][0]["metricIds"], ["t"])
        self.assertEqual(outputs["media"]["approvedAssetIds"], ["a"])
        self.assertIn("00:00:00.000 --> 00:00:03.000", outputs["producer"]["content"])
        self.assertEqual(outputs["quality"]["decision"], "직원 검수 대기")

    def test_fail_closed_scope_and_contract(self):
        cfg = self.cfg["product"]
        with self.assertRaises(catalog.CatalogError):
            catalog.execute(cfg | {"provider": "unconfigured"}, {}, {}, {})
        with self.assertRaises(catalog.CatalogError):
            catalog.validate_config(cfg | {"permissions": ["read:metrics"]})
        with self.assertRaises(catalog.CatalogError):
            catalog.validate_config(cfg | {"inputSchema": {"type": "object", "$ref": "https://invalid.example"}})
        self.assertEqual(catalog.execute(cfg | {"permissions": []}, {}, {}, self.ctx)["output"]["facts"], [])
        self.assertFalse(catalog.connection_status(cfg)["connected"])
        self.assertTrue(catalog.connection_status(cfg)["ready"])
        with self.assertRaises(catalog.CatalogError):
            catalog.execute(cfg | {"inputSchema": {"type": "object", "required": ["requiredInput"]}}, {}, {}, self.ctx)

    def test_model_copy_flows_into_subtitles(self):
        prior = self.workflow()
        def transport(provider, path, payload=None, timeout=3):
            if path == "/v1/models":
                return {"data": [{"id": "a"}, {"id": "b"}]}
            approved = "Blue cotton." if payload["model"] == "a" else "Flat seams."
            generated = {"index": 0, "review": approved, "edit": {"lead": "", "cta": "상품 정보 확인",
                         "bodyQuotes": [approved], "headlineQuote": approved}}
            return {"choices": [{"message": {"content": json.dumps(generated)}}],
                    "usage": {"prompt_tokens": 15, "completion_tokens": 9}}
        tracks = []
        with patch.object(providers, "request", side_effect=transport):
            for model in ("a", "b"):
                result = catalog.execute(self.cfg["copy"] | {"model": model, "provider": "llama-cpp-local"},
                                         self.inputs, prior, self.ctx)
                self.assertEqual(result["inputTokens"], 15)
                media = catalog.execute(self.cfg["media"], {}, {"copy": result["output"]}, self.ctx)
                track = catalog.execute(self.cfg["producer"], {}, {"media": media["output"]}, self.ctx)
                tracks.append(track["output"]["content"])
        self.assertIn("Blue cotton.", tracks[0])
        self.assertIn("Flat seams.", tracks[1])
        self.assertNotEqual(*tracks)

    def test_disconnected_ollama_never_generates(self):
        cfg = self.cfg["copy"] | {"provider": "ollama-local", "model": "fixture-cloud"}
        prior = self.workflow()
        def fixture(provider, path, payload=None, timeout=3):
            if path == "/api/tags":
                return {"models": [{"name": "fixture-cloud"}]}
            if path == "/api/show":
                return {"remote_model": "remote", "model_info": {}}
            self.fail("A remote-backed Ollama model reached generation")
        with patch.object(providers, "request", side_effect=fixture):
            self.assertFalse(catalog.connection_status(cfg)["ready"])
            with self.assertRaises(catalog.CatalogError):
                catalog.execute(cfg, self.inputs, prior, self.ctx)

    def test_edited_role_and_prompt_reach_model_with_legacy_replay(self):
        cfg = self.cfg["product"] | {"version": 2, "provider": "llama-cpp-local", "model": "fixture",
                                    "role": "가격 근거를 검토하는 담당자", "prompt": "가격을 먼저 확인하세요."}
        observed = []
        def fixture(provider, path, payload=None, timeout=3):
            if path == "/v1/models":
                return {"data": [{"id": "fixture"}]}
            observed.append(payload["messages"][0]["content"])
            return {"choices": [{"message": {"content": '{"index": 0, "review": "확인"}'}}]}
        legacy = cfg | {"role": "specialist", "version": 1}
        with patch.object(providers, "request", side_effect=fixture):
            catalog.execute(cfg, self.inputs, {}, self.ctx)
            catalog.execute(legacy, self.inputs, {}, self.ctx)
        self.assertIn(cfg["role"], observed[0])
        self.assertIn(cfg["prompt"], observed[0])
        self.assertTrue(observed[1].startswith(cfg["prompt"]))
        self.assertEqual(catalog.display_config(legacy)["role"], self.cfg["product"]["role"])
        self.assertEqual(catalog.display_config(cfg)["role"], cfg["role"])
        self.assertEqual(legacy["role"], "specialist")
        self.assertEqual(len({r["role"] for r in self.cfg.values()}), 15)
        for field, value in (("role", " "), ("name", "x"*121), ("role", "abc\x00def")):
            with self.assertRaises(catalog.CatalogError):
                catalog.validate_config(cfg | {field: value})

    def test_reject_model_claim_outside_source(self):
        cfg = self.cfg["copy"] | {"provider": "llama-cpp-local", "model": "fixture"}
        prior = self.workflow()
        edit = {"lead": "", "cta": "상품 정보 확인", "headlineQuote": "unverified", "bodyQuotes": ["unverified"]}
        with patch.object(providers, "select", return_value=(0, "검토", edit, [4, 2], None)):
            with self.assertRaisesRegex(catalog.CatalogError, "상품 근거"):
                catalog.execute(cfg, self.inputs, prior, self.ctx)

    def test_gemini_billing(self):
        cfg = self.cfg["product"] | {"provider": "gemini", "model": "gemini-example"}
        rates = {"gemini-example": {"inputMicrosPerMillion": 1000000, "outputMicrosPerMillion": 2000000}}
        env = {"STUDIO_AGENT_ALLOW_PAID": "1", "STUDIO_AGENT_GEMINI_KEY": "fixture",
               "STUDIO_AGENT_GEMINI_PRICING": json.dumps(rates)}
        usage = {"promptTokenCount": 30, "candidatesTokenCount": 10, "thoughtsTokenCount": 2, "totalTokenCount": 42}
        raw = {"usageMetadata": usage, "candidates": [{"finishReason": "STOP", "content": {"parts": [
            {"text": json.dumps({"index": 0, "review": "검토 필요"})}]}}]}
        ctx = self.ctx | {"limits": {"maxCostMicros": 99999, "maxOutputTokens": 64}}
        with patch.dict(os.environ, env), patch.object(providers, "gemini_transport", return_value=raw) as http:
            with self.assertRaises(catalog.CatalogError):
                catalog.execute(cfg, self.inputs, {}, self.ctx)
            http.assert_not_called()
            result = catalog.execute(cfg, self.inputs, {}, ctx)
            self.assertEqual((result["inputTokens"], result["outputTokens"], result["costMicros"]), (30, 12, 54))
            raw["candidates"][0]["content"]["parts"][0]["text"] = "invalid"
            with self.assertRaises(catalog.CatalogError) as malformed:
                catalog.execute(cfg, self.inputs, {}, ctx)
            self.assertFalse(malformed.exception.retryable)
            self.assertEqual(malformed.exception.billing["costMicros"], 54)
            del raw["usageMetadata"]
            with self.assertRaises(catalog.CatalogError) as unknown:
                catalog.execute(cfg, self.inputs, {}, ctx)
            self.assertIsNone(unknown.exception.billing["costMicros"])
            self.assertFalse(unknown.exception.retryable)


if __name__ == "__main__":
    unittest.main()
