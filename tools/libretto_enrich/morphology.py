"""Морфологічний аналіз: лема, частина мови, елізії."""

from __future__ import annotations

from collections import Counter, defaultdict
from typing import Iterable

from .common import clean_word, has_letters, surface_key

POS_UK = {
    "ADJ": "прикметник",
    "ADP": "прийменник",
    "ADV": "прислівник",
    "AUX": "допоміжне дієслово",
    "CCONJ": "сполучник",
    "CONJ": "сполучник",
    "DET": "артикль",
    "INTJ": "вигук",
    "NOUN": "іменник",
    "NUM": "числівник",
    "PART": "частка",
    "PRON": "займенник",
    "PROPN": "власна назва",
    "PUNCT": "пунктуація",
    "SCONJ": "сполучник",
    "SYM": "символ",
    "VERB": "дієслово",
    "X": "слово",
}

SPACY_MODELS = {
    "fr": "fr_core_news_sm",
    "it": "it_core_news_sm",
    "de": "de_core_news_sm",
    "en": "en_core_web_sm",
    "es": "es_core_news_sm",
}

ELISIONS = {
    "c": "ce",
    "j": "je",
    "l": "le / la",
    "d": "de",
    "qu": "que",
    "n": "ne",
    "s": "se",
    "t": "te",
    "m": "me",
    "jusqu": "jusque",
    "lorsqu": "lorsque",
    "puisqu": "puisque",
    "quoiqu": "quoique",
    "presqu": "presque",
}

CONTRACTIONS = {
    "du": ("de + le", "злитий прийменник"),
    "des": ("de + les", "злитий артикль"),
    "au": ("à + le", "злитий прийменник"),
    "aux": ("à + les", "злитий прийменник"),
}

# Німецькі службові слова: без них проста лематизація не дає частини мови,
# а велика літера на початку рядка плутає іменники з прислівниками.
GERMAN_FUNCTION_WORDS: dict[str, tuple[str, str]] = {
    # артиклі
    "der": ("der", "артикль"),
    "die": ("der", "артикль"),
    "das": ("der", "артикль"),
    "den": ("der", "артикль"),
    "dem": ("der", "артикль"),
    "des": ("der", "артикль"),
    "ein": ("ein", "артикль"),
    "eine": ("ein", "артикль"),
    "einen": ("ein", "артикль"),
    "einem": ("ein", "артикль"),
    "einer": ("ein", "артикль"),
    "eines": ("ein", "артикль"),
    "kein": ("kein", "артикль"),
    "keine": ("kein", "артикль"),
    "keinen": ("kein", "артикль"),
    "keinem": ("kein", "артикль"),
    "keiner": ("kein", "артикль"),
    "keines": ("kein", "артикль"),
    # займенники
    "ich": ("ich", "займенник"),
    "du": ("du", "займенник"),
    "er": ("er", "займенник"),
    "sie": ("sie", "займенник"),
    "es": ("es", "займенник"),
    "wir": ("wir", "займенник"),
    "ihr": ("ihr", "займенник"),
    "mich": ("ich", "займенник"),
    "dich": ("du", "займенник"),
    "sich": ("sich", "займенник"),
    "mir": ("ich", "займенник"),
    "dir": ("du", "займенник"),
    "uns": ("wir", "займенник"),
    "euch": ("ihr", "займенник"),
    "ihm": ("er", "займенник"),
    "ihn": ("er", "займенник"),
    "ihnen": ("sie", "займенник"),
    "mein": ("mein", "займенник"),
    "meine": ("mein", "займенник"),
    "meinen": ("mein", "займенник"),
    "meinem": ("mein", "займенник"),
    "meiner": ("mein", "займенник"),
    "meines": ("mein", "займенник"),
    "dein": ("dein", "займенник"),
    "deine": ("dein", "займенник"),
    "deinen": ("dein", "займенник"),
    "sein": ("sein", "займенник"),
    "seine": ("sein", "займенник"),
    "seinen": ("sein", "займенник"),
    "unser": ("unser", "займенник"),
    "unsere": ("unser", "займенник"),
    "euer": ("euer", "займенник"),
    "man": ("man", "займенник"),
    # прийменники
    "in": ("in", "прийменник"),
    "im": ("in", "прийменник"),
    "an": ("an", "прийменник"),
    "am": ("an", "прийменник"),
    "auf": ("auf", "прийменник"),
    "aus": ("aus", "прийменник"),
    "bei": ("bei", "прийменник"),
    "beim": ("bei", "прийменник"),
    "mit": ("mit", "прийменник"),
    "nach": ("nach", "прийменник"),
    "von": ("von", "прийменник"),
    "vom": ("von", "прийменник"),
    "zu": ("zu", "прийменник"),
    "zum": ("zu", "прийменник"),
    "zur": ("zu", "прийменник"),
    "für": ("für", "прийменник"),
    "über": ("über", "прийменник"),
    "unter": ("unter", "прийменник"),
    "vor": ("vor", "прийменник"),
    "hinter": ("hinter", "прийменник"),
    "neben": ("neben", "прийменник"),
    "zwischen": ("zwischen", "прийменник"),
    "durch": ("durch", "прийменник"),
    "gegen": ("gegen", "прийменник"),
    "ohne": ("ohne", "прийменник"),
    "um": ("um", "прийменник"),
    "seit": ("seit", "прийменник"),
    # сполучники та частки
    "und": ("und", "сполучник"),
    "oder": ("oder", "сполучник"),
    "aber": ("aber", "сполучник"),
    "denn": ("denn", "сполучник"),
    "sondern": ("sondern", "сполучник"),
    "als": ("als", "сполучник"),
    "wie": ("wie", "сполучник"),
    "wenn": ("wenn", "сполучник"),
    "weil": ("weil", "сполучник"),
    "dass": ("dass", "сполучник"),
    "ob": ("ob", "сполучник"),
    "nicht": ("nicht", "частка"),
    "so": ("so", "прислівник"),
    "da": ("da", "прислівник"),
    "doch": ("doch", "частка"),
    "auch": ("auch", "прислівник"),
    "nur": ("nur", "частка"),
    "schon": ("schon", "прислівник"),
    "noch": ("noch", "прислівник"),
    "immer": ("immer", "прислівник"),
    "wieder": ("wieder", "прислівник"),
    "sehr": ("sehr", "прислівник"),
    # допоміжні дієслова
    "bin": ("sein", "дієслово"),
    "bist": ("sein", "дієслово"),
    "ist": ("sein", "дієслово"),
    "sind": ("sein", "дієслово"),
    "seid": ("sein", "дієслово"),
    "war": ("sein", "дієслово"),
    "warst": ("sein", "дієслово"),
    "waren": ("sein", "дієслово"),
    "habe": ("haben", "дієслово"),
    "hast": ("haben", "дієслово"),
    "hat": ("haben", "дієслово"),
    "haben": ("haben", "дієслово"),
    "habt": ("haben", "дієслово"),
    "hatte": ("haben", "дієслово"),
    "hatten": ("haben", "дієслово"),
    "werde": ("werden", "дієслово"),
    "wirst": ("werden", "дієслово"),
    "wird": ("werden", "дієслово"),
    "werden": ("werden", "дієслово"),
    "kann": ("können", "дієслово"),
    "kannst": ("können", "дієслово"),
    "können": ("können", "дієслово"),
    "muss": ("müssen", "дієслово"),
    "musst": ("müssen", "дієслово"),
    "müssen": ("müssen", "дієслово"),
    "will": ("wollen", "дієслово"),
    "willst": ("wollen", "дієслово"),
    "wollen": ("wollen", "дієслово"),
    "soll": ("sollen", "дієслово"),
    "sollst": ("sollen", "дієслово"),
    "sollen": ("sollen", "дієслово"),
    "mag": ("mögen", "дієслово"),
    "mögen": ("mögen", "дієслово"),
    "darf": ("dürfen", "дієслово"),
    "dürfen": ("dürfen", "дієслово"),
}

# Ручні виправлення для слів, де контекстна модель помиляється
# (наприклад, «Protège» на початку рядка розпізнається як власна назва).
CURATED_MORPH = {
    "protège": ("protéger", "дієслово"),
    "protègent": ("protéger", "дієслово"),
    "protéger": ("protéger", "дієслово"),
    "cieux": ("ciel", "іменник"),
    "dieux": ("dieu", "іменник"),
    "yeux": ("œil", "іменник"),
    "vœux": ("vœu", "іменник"),
    "aïeux": ("aïeul", "іменник"),
    "sœur": ("sœur", "іменник"),
    "frère": ("frère", "іменник"),
    "père": ("père", "іменник"),
    "mère": ("mère", "іменник"),
    "mieux": ("mieux", "прислівник"),
    "peux": ("pouvoir", "дієслово"),
    "veux": ("vouloir", "дієслово"),
    "veut": ("vouloir", "дієслово"),
    "dois": ("devoir", "дієслово"),
    "doit": ("devoir", "дієслово"),
    "vois": ("voir", "дієслово"),
    "voit": ("voir", "дієслово"),
    "crois": ("croire", "дієслово"),
    "croit": ("croire", "дієслово"),
    "sais": ("savoir", "дієслово"),
    "sait": ("savoir", "дієслово"),
    "fais": ("faire", "дієслово"),
    "fait": ("faire", "дієслово"),
    "vais": ("aller", "дієслово"),
    "va": ("aller", "дієслово"),
    "viens": ("venir", "дієслово"),
    "vient": ("venir", "дієслово"),
    "meurs": ("mourir", "дієслово"),
    "meurt": ("mourir", "дієслово"),
    # імена персонажів
    "faust": ("faust", "власна назва"),
    "marguerite": ("marguerite", "власна назва"),
    "valentin": ("valentin", "власна назва"),
    "wagner": ("wagner", "власна назва"),
    "siebel": ("siebel", "власна назва"),
    "marthe": ("marthe", "власна назва"),
    "méphistophélès": ("méphistophélès", "власна назва"),
    "satan": ("satan", "власна назва"),
    "christ": ("christ", "власна назва"),
    "dieu": ("dieu", "власна назва"),
    "seigneur": ("seigneur", "іменник"),
    "sol": ("sol", "іменник"),
    "natal": ("natal", "прикметник"),
    "toi": ("toi", "займенник"),
    "moi": ("moi", "займенник"),
    "lui": ("lui", "займенник"),
    "elle": ("elle", "займенник"),
    "conduit-moi": ("conduire", "дієслово"),
    "poltron": ("poltron", "іменник"),
    "brave": ("brave", "прикметник"),
    "a": ("à / avoir", "прийменник / дієслово"),
    # Німецькі форми (Dichterliebe): усічення та омонімія на початку рядка.
    "wie": ("wie", "сполучник"),
    "wie's": ("wie", "сполучник"),
    "hat's": ("haben", "дієслово"),
    "in's": ("in", "прийменник"),
    "unsre": ("unser", "займенник"),
    "uns'rer": ("unser", "займенник"),
    "beben": ("beben", "дієслово"),
    "schluchzen": ("schluchzen", "дієслово"),
    "stöhnen": ("stöhnen", "дієслово"),
    "vermählt": ("vermählen", "дієслово"),
    "eng'lein": ("Engel", "іменник"),
    "allnächtlich": ("allnächtlich", "прислівник"),
    "arg": ("arg", "прикметник"),
    "well'n": ("Welle", "іменник"),
    "heidelberger": ("Heidelberger", "прикметник"),
}


class MorphologyAnalyzer:
    """Аналізує рядки разом (краще лематизація), потім окремі слова."""

    def __init__(self, lang: str = "fr", model_name: str | None = None) -> None:
        self.lang = (lang or "fr").split("-")[0].lower()
        self.nlp = None
        self.error = ""
        self._simplemma = None
        try:
            import spacy

            name = model_name or SPACY_MODELS.get(self.lang, f"{self.lang}_core_news_sm")
            self.nlp = spacy.load(name, disable=["parser", "ner", "textcat"])
        except Exception as exc:  # noqa: BLE001 - модель може бути не встановлена
            self.error = f"spaCy: {exc}"

        # simplemma потрібна і як fallback, і для уточнення німецьких іменників,
        # де spaCy інколи обрізає лему («Knospen» → «Knosp»).
        if self._simplemma is None:
            try:
                import simplemma

                self._simplemma = simplemma
            except Exception as exc2:  # noqa: BLE001
                self.error += f"; simplemma: {exc2}"

    @property
    def available(self) -> bool:
        return self.nlp is not None or self._simplemma is not None

    def _entry(self, lemma: str, pos_tag: str) -> dict[str, str]:
        lemma = (lemma or "").strip()
        if self.lang == "de" and pos_tag in ("NOUN", "PROPN"):
            if lemma:
                lemma = lemma[:1].upper() + lemma[1:]
        else:
            lemma = lemma.lower()
        pos = POS_UK.get(pos_tag, (pos_tag or "").strip().lower() or "слово")
        return {"lemma": lemma, "pos": pos, "note": ""}

    GERMAN_PROPER_NAMES = {"rhein", "köln", "mainz", "berlin", "wien"}
    # У поезії прикметники часто усікаються: «bös'» = «böse».
    GERMAN_ELIDED_ADJECTIVES = {"bös": "böse", "müd": "müde", "trüb": "trübe"}

    def _german_noun_lemma(self, surface: str) -> str:
        """Уточнює лему німецького іменника за великою літерою.

        simplemma зберігає словникову велику літеру («Knospen» → «Knospe»),
        тоді як spaCy може обрізати форму до «Knosp» або «taub» для «Taube».
        """
        if self._simplemma is None:
            return ""
        candidate = clean_word(surface)
        if not candidate or not candidate[:1].isupper():
            return ""
        try:
            lemma = self._simplemma.lemmatize(candidate, lang="de")
        except Exception:  # noqa: BLE001
            return ""
        return lemma if lemma and lemma[:1].isupper() else ""

    def _german_refine(self, key: str, surface: str, lemma: str, pos_tag: str) -> tuple[str, str]:
        """Розрізняє німецькі іменники, дієслова й усічені форми.

        spaCy позначає велику літеру на початку рядка як власну назву, хоча
        це може бути звичайний іменник («Lilie») або дієслово («Schenk'»).
        Апострофні усічення («seh'», «geh'», «stürz'») часто лишаються без
        частини мови, тому для них підключаємо simplemma.
        """
        probe = clean_word(surface).lower()
        if probe.endswith("'s"):
            probe = probe[:-2]
        lower_lemma = ""
        if self._simplemma is not None and probe:
            try:
                lower_lemma = self._simplemma.lemmatize(probe, lang="de")
            except Exception:  # noqa: BLE001
                lower_lemma = ""

        if pos_tag == "X":
            if lower_lemma and lower_lemma != probe:
                if lower_lemma.endswith(("en", "ern", "eln")):
                    return lower_lemma, "VERB"
                if lower_lemma.endswith(("ig", "lich", "isch")):
                    return lower_lemma, "ADJ"
            if probe in self.GERMAN_ELIDED_ADJECTIVES:
                return self.GERMAN_ELIDED_ADJECTIVES[probe], "ADJ"
            return lemma, pos_tag

        if pos_tag not in ("NOUN", "PROPN"):
            return lemma, pos_tag
        refined = self._german_noun_lemma(surface) or lemma
        if pos_tag != "PROPN" or key in self.GERMAN_PROPER_NAMES:
            return refined, pos_tag

        if lower_lemma and lower_lemma != probe and lower_lemma.endswith(("en", "ern", "eln")):
            return lower_lemma, "VERB"
        if lower_lemma.endswith("lich"):
            return lower_lemma, "ADV"
        return refined, "NOUN"

    def analyze_lines(self, texts: Iterable[str]) -> dict[str, dict[str, str]]:
        """Повертає найчастішу лему/POS для кожного слова в контексті рядків."""
        counts: dict[str, Counter] = defaultdict(Counter)
        if self.nlp is not None:
            for text in texts:
                if not text:
                    continue
                doc = self.nlp(text)
                for token in doc:
                    key = surface_key(token.text)
                    if not key or not has_letters(key):
                        continue
                    lemma = (token.lemma_ or token.text).strip()
                    pos_tag = token.pos_ or "X"
                    if self.lang == "de":
                        lemma, pos_tag = self._german_refine(key, token.text, lemma, pos_tag)
                    else:
                        lemma = lemma.lower()
                    counts[key][(lemma, pos_tag)] += 1
        result: dict[str, dict[str, str]] = {}
        for key, counter in counts.items():
            (lemma, pos_tag), _ = counter.most_common(1)[0]
            result[key] = self._entry(lemma, pos_tag)
        return result

    def analyze_word(self, key: str, surface: str | None = None) -> dict[str, str]:
        """Аналіз окремого слова; використовується для слів поза контекстом.

        Для німецької ``surface`` зберігає велику літеру: без неї simplemma
        не відрізняє іменник «Tränen» від дієслова «tränen». Службові слова
        беремо зі словника, щоб «Im» на початку рядка не ставало іменником.
        """
        if not key:
            return {"lemma": "", "pos": "слово", "note": ""}

        if self.nlp is not None:
            doc = self.nlp(key)
            tokens = [t for t in doc if has_letters(t.text)]
            if tokens:
                # Для елізій на кшталт c'est беремо останній повнозначний токен.
                token = tokens[-1]
                lemma = (token.lemma_ or token.text).strip()
                if self.lang == "de":
                    lemma, token_pos = self._german_refine(key, surface or token.text, lemma, token.pos_ or "X")
                else:
                    lemma = lemma.lower()
                    token_pos = token.pos_ or "X"
                if len(tokens) == 1:
                    return self._entry(lemma, token_pos)
                first = tokens[0]
                return {
                    "lemma": f"{first.text.strip().lower()} + {lemma}",
                    "pos": POS_UK.get(token_pos, "слово"),
                    "note": "",
                }

        if self._simplemma is not None:
            source = key
            if self.lang == "de":
                curated = GERMAN_FUNCTION_WORDS.get(key)
                if curated:
                    return self._entry(*curated)
                candidate = clean_word(surface or key)
                if candidate and surface_key(candidate) == key:
                    source = candidate
            try:
                lemma = self._simplemma.lemmatize(source, lang=self.lang)
            except Exception:  # noqa: BLE001
                lemma = source
            lemma = lemma or source
            if self.lang == "de" and not lemma[:1].isupper():
                lemma = lemma.lower()
            pos = "іменник" if self.lang == "de" and lemma[:1].isupper() else "слово"
            return {"lemma": lemma, "pos": pos, "note": ""}

        return {"lemma": key, "pos": "слово", "note": ""}

    def analyze_keys(self, keys: Iterable[str], known: dict[str, dict[str, str]] | None = None) -> dict[str, dict[str, str]]:
        known = dict(known or {})
        for key in keys:
            if key in known:
                continue
            known[key] = self.analyze_word(key)
        return known

    def enrich_with_elisions(self, key: str, entry: dict[str, str]) -> dict[str, str]:
        """Додає розшифрування елізій та злитих форм, не втрачаючи лему."""
        result = dict(entry)
        key = (key or "").strip().lower()

        curated = CURATED_MORPH.get(key)
        if curated:
            result["lemma"], result["pos"] = curated
            if not result.get("note"):
                result["note"] = "Уточнено вручну."
            return result

        if key in CONTRACTIONS:
            base, pos = CONTRACTIONS[key]
            result["lemma"] = base
            result["pos"] = pos
            result["note"] = result.get("note") or "Злита форма."
            return result

        if "'" in key:
            prefix, rest = key.split("'", 1)
            rest = rest.strip()
            if prefix in ELISIONS and rest and has_letters(rest):
                existing_lemma = (result.get("lemma") or "").strip()
                if " + " in existing_lemma:
                    rest_lemma = existing_lemma.split(" + ", 1)[1].strip()
                else:
                    rest_entry = self.analyze_word(rest)
                    rest_lemma = rest_entry.get("lemma") or rest
                result["lemma"] = f"{ELISIONS[prefix]} + {rest_lemma}"
                if not result.get("pos") or result.get("pos") == "слово":
                    result["pos"] = "елізія"
                result["note"] = result.get("note") or f"Елізія «{prefix}» перед голосним."
        return result
