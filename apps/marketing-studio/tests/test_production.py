"""Render to isolated storage, inspect decoded pixels, audio and video."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import wave

from PIL import Image

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from platform_store import Context, Store
from production import ffmpeg, render, speak


class ProductionTest(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.store=Store(temp.name)
        self.ctx=Context(self.store,{"id":"tester"})
        self.addCleanup(self.ctx.close)
        for table,row in [
            ("products",{"id":"p","title":"테스트 상품"}),
            ("plans",{"id":"plan","productId":"p"}),
            ("sources",{"id":"src","productId":"p","type":"product","text":"날짜별 공간","rightsConfirmed":True}),
            ("messages",{"id":"m","productId":"p","planId":"plan","version":1,"sourceIds":["src"],
                         "fields":{"headline":"기록하는 순간","hook":"어떻게 기록할까요?","topic":"일정 기록",
                                   "core":"날짜별 공간","cta":"확인하기","imageText":"날짜별 공간",
                                   "script":"질문\n설명\n마무리","narration":"날짜별 공간을 확인해 보세요.","captions":"선택 기준\n날짜별 공간\n확인하기"}})]:
            self.ctx.add(table,row)
        for name,color in [("product","red"),("logo","blue")]:
            Image.new("RGB",(96,48),color).save(self.ctx.files/(name+".png"))
            self.ctx.add("uploads",{"id":name,"productId":"p","filename":name+".png","mime":"image/png","rightsConfirmed":True})
        with self.store.db(True) as db:
            self.ctx.commit(db)
        self.ctx=Context(self.store,{"id":"tester"})
        self.addCleanup(self.ctx.close)
        self.payload={"productId":"p","messageId":"m","imageId":"product","logoId":"logo"}

    def test_cards_and_comparison_preserve_original_colors_and_stage(self):
        for style,expected in [("cards",9),("comparison",3)]:
            rows=render({**self.payload,"type":"image","formats":["square","portrait","landscape"],"style":style},self.ctx)["items"]
            self.assertEqual(len(rows),expected)
            for row in rows:
                self.assertFalse((self.ctx.files/row["filename"]).exists())
                with Image.open(self.ctx.output_dir/row["filename"]) as image:
                    self.assertEqual(image.size,(row["width"],row["height"]))
                    colors=image.getcolors(image.width*image.height)
                    for rgb in [(255,0,0),(0,0,255)]:
                        self.assertGreater(dict((c,n) for n,c in colors).get(rgb,0),20)
        with self.store.db(True) as db:
            self.ctx.commit(db)
        for row in self.ctx.list("assets"):
            self.assertTrue((self.ctx.files/row["filename"]).exists())

    def test_generated_background_per_format_preserves_foreground(self):
        bg=Image.new("RGB",(200,100),"purple")
        bg.info["model"]="local-test-model"
        with patch("media_provider.generate_background",return_value=bg) as provider:
            assets=render({**self.payload,"generateBackground":True,"formats":["square","landscape"],"style":"cards"},self.ctx)["items"]
        self.assertEqual(provider.call_count,2)
        self.assertNotIn("테스트 상품",provider.call_args.args[0])
        self.assertTrue(all(a["backgroundModel"]=="local-test-model" for a in assets))
        with Image.open(self.ctx.output_dir/assets[0]["filename"]) as im:
            self.assertGreater(sum(n for n,c in im.getcolors(im.width*im.height) if c==(255,0,0)),20)

    def test_h264_video_styles_decode_with_audio(self):
        for style in ("short","demo","ugc","story"):
            with self.subTest(style=style):
                row=render({**self.payload,"type":"video","format":"landscape","style":style,"bgm":True},self.ctx)["items"][0]
                dest=self.ctx.output_dir/row["filename"]
                decoded=subprocess.run([ffmpeg(),"-hide_banner","-i",str(dest),"-map","0:v","-map","0:a","-f","null","-"],capture_output=True,check=True)
                self.assertIn(b"Video: h264",decoded.stderr)
                self.assertIn(b"Audio: aac",decoded.stderr)
                self.assertEqual(row["duration"],6)

    @unittest.skipUnless(os.environ.get("YK_TEST_KOREAN_TTS")=="1","requires installed Korean voice")
    def test_korean_narration_and_music_mix(self):
        sample=self.ctx.output_dir/"sample.wav"
        speak(sample,"한국어 음성 확인")
        with wave.open(str(sample)) as sound:
            self.assertGreater(sound.getnframes(),1000)
        sample.unlink()
        row=render({**self.payload,"type":"video","narration":True,"bgm":True},self.ctx)["items"][0]
        self.assertTrue(row["narration"])
        result=subprocess.run([ffmpeg(),"-i",str(self.ctx.output_dir/row["filename"]),"-map","0:a","-f","null","-"],check=True,capture_output=True)
        self.assertIn(b"Audio: aac",result.stderr)
