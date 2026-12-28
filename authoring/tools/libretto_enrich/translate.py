"""Переклад: NLLB-200 (локально), Argos (локально) або MyMemory (мережа)."""

from __future__ import annotations

import html
import json
import os
import time
import urllib.parse
import urllib.request
from typing import Iterable

NLLB_CODES = {
    "fr": "fra_Latn",
    "it": "ita_Latn",
    "de": "deu_Latn",
    "en": "eng_Latn",
    "es": "spa_Latn",
    "ru": "rus_Cyrl",
    "uk": "ukr_Cyrl",
    "pl": "pol_Latn",
    "cs": "ces_Latn",
}


class TranslatorUnavailable(RuntimeError):
    pass


class BaseTranslator:
    name = "base"

    def translate_many(self, texts: list[str]) -> list[str]:
        raise NotImplementedError


class NoTranslator(BaseTranslator):
    name = "none"

    def translate_many(self, texts: list[str]) -> list[str]:
        return ["" for _ in texts]


class NllbTranslator(BaseTranslator):
    """facebook/nllb-200-distilled-600M, прямий переклад на українську."""

    name = "nllb"

    def __init__(
        self,
        src: str,
        tgt: str = "uk",
        model_name: str = "facebook/nllb-200-distilled-600M",
        device: str = "auto",
        batch_size: int = 8,
    ) -> None:
        try:
            import torch
            from transformers import AutoModelForSeq2SeqLM, AutoTokenizer
        except Exception as exc:  # noqa: BLE001
            raise TranslatorUnavailable(f"NLLB недоступний: {exc}") from exc

        src_code = NLLB_CODES.get(src)
        tgt_code = NLLB_CODES.get(tgt)
        if not src_code or not tgt_code:
            raise TranslatorUnavailable(f"Немає коду NLLB для {src}→{tgt}")

        self.torch = torch
        self.src_code = src_code
        self.tgt_code = tgt_code
        self.batch_size = max(1, batch_size)
        if device == "auto":
            if torch.cuda.is_available():
                device = "cuda"
            elif getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
                device = "mps"
            else:
                device = "cpu"
        self.device = device

        try:
            self.tokenizer = AutoTokenizer.from_pretrained(model_name)
            self.model = AutoModelForSeq2SeqLM.from_pretrained(model_name)
        except Exception as exc:  # noqa: BLE001
            raise TranslatorUnavailable(f"Не вдалося завантажити NLLB: {exc}") from exc

        self.model.to(device)
        self.model.eval()
        self.tokenizer.src_lang = src_code
        self.forced_bos_token_id = self.tokenizer.convert_tokens_to_ids(tgt_code)

    def translate_many(self, texts: list[str]) -> list[str]:
        if not texts:
            return []
        output: list[str] = [""] * len(texts)
        for start in range(0, len(texts), self.batch_size):
            chunk = texts[start:start + self.batch_size]
            order = sorted(range(len(chunk)), key=lambda i: len(chunk[i]))
            sorted_texts = [chunk[i] for i in order]
            encoded = self.tokenizer(
                sorted_texts,
                return_tensors="pt",
                padding=True,
                truncation=True,
                max_length=256,
            ).to(self.device)
            with self.torch.inference_mode():
                generated = self.model.generate(
                    **encoded,
                    forced_bos_token_id=self.forced_bos_token_id,
                    max_new_tokens=256,
                    num_beams=4,
                    no_repeat_ngram_size=3,
                    repetition_penalty=1.1,
                )
            decoded = self.tokenizer.batch_decode(generated, skip_special_tokens=True)
            for position, value in zip(order, decoded):
                output[start + position] = value.strip()
        return output


class ArgosTranslator(BaseTranslator):
    """Argos Translate; за потреби робить півот через англійську."""

    name = "argos"

    def __init__(self, src: str, tgt: str = "uk") -> None:
        try:
            import argostranslate.package  # noqa: F401
            import argostranslate.translate as argos_translate
        except Exception as exc:  # noqa: BLE001
            raise TranslatorUnavailable(f"Argos недоступний: {exc}") from exc
        self.argos = argos_translate
        self.src = src
        self.tgt = tgt
        self.pivot = None
        if not self._has_pair(src, tgt):
            if self._has_pair(src, "en") and self._has_pair("en", tgt):
                self.pivot = "en"
            else:
                raise TranslatorUnavailable(
                    f"Argos не має встановленої пари {src}→{tgt} (навіть через en)."
                )

    @staticmethod
    def _has_pair(src: str, tgt: str) -> bool:
        try:
            from argostranslate import package

            return any(
                p.from_code == src and p.to_code == tgt
                for p in package.get_installed_packages()
            )
        except Exception:  # noqa: BLE001
            return False

    def _translate(self, text: str, src: str, tgt: str) -> str:
        return self.argos.translate(text, src, tgt)

    def translate_many(self, texts: list[str]) -> list[str]:
        result = []
        for text in texts:
            value = text
            if self.pivot:
                value = self._translate(value, self.src, self.pivot)
                value = self._translate(value, self.pivot, self.tgt)
            else:
                value = self._translate(value, self.src, self.tgt)
            result.append(value.strip())
        return result


class MyMemoryTranslator(BaseTranslator):
    """Безкоштовний онлайн-фолбек. Повільний, має добовий ліміт."""

    name = "mymemory"

    def __init__(self, src: str, tgt: str = "uk", pause: float = 1.1) -> None:
        self.src = src
        self.tgt = tgt
        self.pause = pause
        self.email = os.environ.get("MYMEMORY_EMAIL", "")

    def _translate_one(self, text: str) -> str:
        params = {"q": text, "langpair": f"{self.src}|{self.tgt}"}
        if self.email:
            params["de"] = self.email
        url = "https://api.mymemory.translated.net/get?" + urllib.parse.urlencode(params)
        request = urllib.request.Request(url, headers={"User-Agent": "LibrettoStudio/1.0"})
        with urllib.request.urlopen(request, timeout=30) as response:
            payload = json.loads(response.read().decode("utf-8"))
        if payload.get("quotaFinished"):
            raise TranslatorUnavailable("MyMemory: вичерпано добовий ліміт.")
        status = payload.get("responseStatus")
        if status not in (200, "200", None):
            raise TranslatorUnavailable(f"MyMemory: {payload.get('responseDetails') or status}")
        value = (payload.get("responseData") or {}).get("translatedText", "")
        return html.unescape(value or "").strip()

    def translate_many(self, texts: list[str]) -> list[str]:
        result = []
        for index, text in enumerate(texts):
            if index:
                time.sleep(self.pause)
            result.append(self._translate_one(text))
        return result


def get_translator(
    backend: str,
    src: str,
    tgt: str = "uk",
    model_name: str = "facebook/nllb-200-distilled-600M",
    device: str = "auto",
    batch_size: int = 8,
) -> BaseTranslator:
    backend = (backend or "auto").lower()
    if backend == "none":
        return NoTranslator()
    if backend == "nllb":
        return NllbTranslator(src, tgt, model_name, device, batch_size)
    if backend == "argos":
        return ArgosTranslator(src, tgt)
    if backend == "mymemory":
        return MyMemoryTranslator(src, tgt)

    # auto: локальний NLLB → Argos → мережевий MyMemory
    try:
        return NllbTranslator(src, tgt, model_name, device, batch_size)
    except TranslatorUnavailable as exc:
        print(f"  ! {exc}")
    try:
        return ArgosTranslator(src, tgt)
    except TranslatorUnavailable as exc:
        print(f"  ! {exc}")
    print("  ! Використовую MyMemory (повільно, добовий ліміт).")
    return MyMemoryTranslator(src, tgt)
