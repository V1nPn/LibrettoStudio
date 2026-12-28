"""Пайплайн збагачення: морфологія, IPA, переклад, звіт."""

from __future__ import annotations

import re
from collections import Counter, OrderedDict
from datetime import datetime
from pathlib import Path
from typing import Any

from paths import AUTHORING_DATA, REPO_ROOT, RUNTIME_DATA

from .common import (
    backup_files,
    clean_word,
    has_letters,
    read_json,
    surface_key,
    write_json,
)
from .curated_de import CURATED_DE
from .morphology import CURATED_MORPH, MorphologyAnalyzer
from .phonetics import PhoneticTranscriber
from .translate import (
    BaseTranslator,
    TranslatorUnavailable,
    get_translator,
)

ROOT = REPO_ROOT
DATA = RUNTIME_DATA
AUTHORING = AUTHORING_DATA

LANGUAGE_CODES = {
    "français": "fr",
    "francais": "fr",
    "french": "fr",
    "italiano": "it",
    "italian": "it",
    "deutsch": "de",
    "german": "de",
    "english": "en",
    "anglais": "en",
}

# Курований словник для службових слів і сталої оперної лексики.
# Ключі — surface_key(): нижній регістр, діакритика збережена.
CURATED_UK: dict[str, str] = {
    # артиклі, прийменники, сполучники
    "le": "(арт.)",
    "la": "її / (арт.)",
    "les": "(арт. мн.)",
    "l": "(арт.)",
    "un": "(арт.)",
    "une": "(арт.)",
    "des": "(арт. мн.) / від",
    "du": "з / (арт.)",
    "de": "(прийм.)",
    "d": "(прийм.)",
    "à": "до / у",
    "au": "до / у",
    "aux": "до / у",
    "et": "і / а",
    "a": "має / до (à)",
    "ou": "або",
    "où": "де",
    "que": "що / який",
    "qu": "що",
    "qui": "хто / який",
    "quoi": "що",
    "dont": "якого / чий",
    "car": "бо",
    "comme": "як",
    "si": "якщо / так",
    "ne": "не",
    "n": "не",
    "pas": "не",
    "plus": "більше / вже не",
    "jamais": "ніколи",
    "rien": "ніщо",
    "personne": "ніхто",
    "non": "ні",
    "oui": "так",
    "ni": "ні",
    "mais": "але",
    "donc": "отже",
    "or": "але / отже",
    "puisque": "оскільки",
    "lorsque": "коли",
    "quoique": "хоча",
    "afin": "щоб",
    "parce": "тому",
    # займенники та присвійні
    "je": "я",
    "j": "я",
    "tu": "ти",
    "il": "він",
    "elle": "вона",
    "on": "ми / люди",
    "nous": "ми",
    "vous": "ви",
    "ils": "вони",
    "elles": "вони",
    "me": "мене / мені",
    "m": "мене",
    "te": "тебе",
    "t": "тебе",
    "se": "себе",
    "s": "себе",
    "moi": "я / мене",
    "toi": "ти / тебе",
    "lui": "йому / він",
    "leur": "їм / їхній",
    "eux": "вони",
    "mon": "мій",
    "ma": "моя",
    "mes": "мої",
    "ton": "твій",
    "ta": "твоя",
    "tes": "твої",
    "son": "його / її",
    "sa": "його / її",
    "ses": "його / її",
    "notre": "наш",
    "nos": "наші",
    "votre": "ваш",
    "vos": "ваші",
    "ce": "це / цей",
    "cet": "цей",
    "cette": "ця",
    "ces": "ці",
    "celui": "той",
    "celle": "та",
    "ceux": "ті",
    "celles": "ті",
    "en": "у / з нього",
    "y": "там",
    "dans": "у",
    "sur": "на",
    "sous": "під",
    "avec": "з",
    "sans": "без",
    "pour": "для / щоб",
    "par": "через / за",
    "vers": "до",
    "chez": "у",
    "entre": "між",
    "depuis": "з",
    "pendant": "під час",
    "avant": "перед / до",
    "après": "після",
    "devant": "перед",
    "derrière": "за",
    "contre": "проти",
    "malgré": "попри",
    "selon": "за",
    "parmi": "серед",
    "hors": "поза",
    "sauf": "крім",
    # прислівники, кількість
    "tout": "весь / все",
    "tous": "усі",
    "toute": "вся",
    "toutes": "усі",
    "très": "дуже",
    "bien": "добре",
    "mal": "погано",
    "mieux": "краще",
    "moins": "менше",
    "trop": "занадто",
    "assez": "достатньо",
    "aussi": "також",
    "encore": "ще",
    "déjà": "вже",
    "toujours": "завжди",
    "souvent": "часто",
    "ici": "тут",
    "là": "там",
    "aujourd'hui": "сьогодні",
    "hier": "вчора",
    "demain": "завтра",
    "maintenant": "тепер",
    "alors": "тоді / отже",
    "enfin": "нарешті",
    "peu": "мало",
    "beaucoup": "багато",
    "tant": "стільки",
    "combien": "скільки",
    "comment": "як",
    "pourquoi": "чому",
    "quand": "коли",
    "quel": "який",
    "quelle": "яка",
    "quels": "які",
    "quelles": "які",
    "même": "навіть / той самий",
    "presque": "майже",
    "seulement": "тільки",
    "surtout": "особливо",
    "plutôt": "радше",
    "vite": "швидко",
    "lentement": "повільно",
    "loin": "далеко",
    "près": "близько",
    "dedans": "всередині",
    "dehors": "зовні",
    "dessus": "зверху",
    "dessous": "знизу",
    "oui": "так",
    "non": "ні",
    "hélas": "на жаль",
    "ah": "ах",
    "oh": "о",
    "eh": "ей",
    "holà": "гей",
    # базові дієслова
    "être": "бути",
    "est": "є",
    "sont": "є",
    "était": "був",
    "étaient": "були",
    "suis": "є",
    "es": "є",
    "sommes": "є",
    "êtes": "є",
    "sera": "буде",
    "serait": "був би",
    "soit": "хай буде",
    "ai": "маю",
    "as": "маєш",
    "a": "має",
    "avons": "маємо",
    "avez": "маєте",
    "ont": "мають",
    "avait": "мав",
    "avoir": "мати",
    "faire": "робити",
    "fait": "робить / зроблено",
    "fais": "роблю",
    "font": "роблять",
    "dire": "казати",
    "dis": "кажу",
    "dit": "каже / сказано",
    "voir": "бачити",
    "vois": "бачу",
    "voit": "бачить",
    "venir": "приходити",
    "viens": "приходжу",
    "vient": "приходить",
    "aller": "йти",
    "va": "іде",
    "vais": "йду",
    "vont": "ідуть",
    "sais": "знаю",
    "sait": "знає",
    "savoir": "знати",
    "veux": "хочу",
    "veut": "хоче",
    "vouloir": "хотіти",
    "peux": "можу",
    "peut": "може",
    "pouvoir": "могти",
    "dois": "мушу",
    "doit": "мусить",
    "devoir": "мусити",
    "aimer": "кохати",
    "aime": "кохаю / любить",
    "donner": "давати",
    "donne": "дає",
    "prendre": "брати",
    "prend": "бере",
    "rester": "залишатися",
    "reste": "залишається",
    "parler": "говорити",
    "parle": "говорить",
    "penser": "думати",
    "pense": "думає",
    "croire": "вірити",
    "crois": "вірю",
    "croit": "вірить",
    "mourir": "вмирати",
    "meurs": "вмираю",
    "meurt": "вмирає",
    "vivre": "жити",
    "vis": "живу",
    "vit": "живе",
    "attendre": "чекати",
    "attends": "чекаю",
    "attendez": "чекайте",
    "écouter": "слухати",
    "écoute": "слухай / слухає",
    "regarder": "дивитися",
    "regarde": "дивиться",
    "chercher": "шукати",
    "cherche": "шукає",
    "trouver": "знаходити",
    "trouve": "знаходить",
    "ouvrir": "відчиняти",
    "ouvre": "відчиняє",
    "fermer": "зачиняти",
    "ferme": "зачиняє",
    "partir": "йти / від'їжджати",
    "pars": "іду",
    "part": "іде",
    "revenir": "повертатися",
    "revient": "повертається",
    "sauver": "рятувати",
    "sauve": "рятує",
    "prier": "молитися / просити",
    "prie": "молюся / прошу",
    "jurer": "клястися",
    "jure": "клянеться",
    "mentir": "брехати",
    "ment": "бреше",
    "tuer": "вбивати",
    "tue": "вбиває",
    "brûler": "палати / палити",
    "brûle": "палає",
    # люди, родина, оперні персонажі
    "dieu": "Бог",
    "seigneur": "Господь",
    "roi": "король",
    "reine": "королева",
    "prince": "принц",
    "princesse": "принцеса",
    "dame": "пані",
    "monsieur": "пан",
    "madame": "пані",
    "mademoiselle": "панна",
    "homme": "чоловік / людина",
    "femme": "жінка",
    "fille": "дівчина / дочка",
    "garçon": "хлопець",
    "enfant": "дитина",
    "père": "батько",
    "mère": "мати",
    "frère": "брат",
    "sœur": "сестра",
    "soeur": "сестра",
    "ami": "друг",
    "amie": "подруга",
    "soldat": "солдат",
    "serviteur": "слуга",
    "maître": "пан / учитель",
    "valentin": "Валентин",
    "faust": "Фауст",
    "méphistophélès": "Мефістофель",
    "mephistophélès": "Мефістофель",
    "marguerite": "Маргарита",
    "siebel": "Зібель",
    "wagner": "Вагнер",
    "marthe": "Марта",
    # природа, почуття, речі
    "ciel": "небо",
    "cieux": "небеса",
    "terre": "земля",
    "monde": "світ",
    "soleil": "сонце",
    "lune": "місяць",
    "étoile": "зірка",
    "étoiles": "зорі",
    "feu": "вогонь",
    "eau": "вода",
    "air": "повітря",
    "vent": "вітер",
    "nuit": "ніч",
    "jour": "день",
    "matin": "ранок",
    "soir": "вечір",
    "temps": "час",
    "moment": "мить",
    "vie": "життя",
    "mort": "смерть",
    "amour": "кохання",
    "cœur": "серце",
    "coeur": "серце",
    "âme": "душа",
    "ame": "душа",
    "esprit": "дух / розум",
    "main": "рука",
    "yeux": "очі",
    "voix": "голос",
    "larme": "сльоза",
    "larmes": "сльози",
    "sang": "кров",
    "peur": "страх",
    "espoir": "надія",
    "bonheur": "щастя",
    "malheur": "нещастя",
    "gloire": "слава",
    "honneur": "честь",
    "prière": "молитва",
    "église": "церква",
    "croix": "хрест",
    "ange": "янгол",
    "saint": "святий",
    "sainte": "свята",
    "démon": "демон",
    "diable": "диявол",
    "or": "золото",
    "argent": "гроші / срібло",
    "maison": "дім",
    "ville": "місто",
    "pays": "країна",
    "jardin": "сад",
    "fleur": "квітка",
    "fleurs": "квіти",
    "chanson": "пісня",
    "danse": "танець",
    "vin": "вино",
    "pain": "хліб",
    "guerre": "війна",
    "victoire": "перемога",
    "épée": "меч",
    "médaille": "медаль",
    "bague": "перстень",
    "miroir": "дзеркало",
    "livre": "книга",
    "porte": "двері",
    "fenêtre": "вікно",
    "chambre": "кімната",
    # прикметники
    "jeune": "молодий",
    "vieux": "старий",
    "vieil": "старий",
    "beau": "гарний",
    "belle": "гарна",
    "grand": "великий",
    "petit": "малий",
    "bon": "добрий",
    "mauvais": "поганий",
    "heureux": "щасливий",
    "triste": "сумний",
    "fou": "божевільний",
    "folle": "божевільна",
    "cher": "дорогий",
    "chère": "дорога",
    "seul": "самотній",
    "seule": "самотня",
    "premier": "перший",
    "dernier": "останній",
    "nouveau": "новий",
    "vrai": "справжній",
    "faux": "фальшивий",
    "doux": "ніжний / солодкий",
    "fort": "сильний",
    "faible": "слабкий",
    "sacré": "священний",
    "maudit": "проклятий",
    "pauvre": "бідний",
    "riche": "багатий",
    "libre": "вільний",
    "content": "задоволений",
    "contente": "задоволена",
    # елізії та сталі вирази
    "c'est": "це / це є",
    "j'ai": "я маю",
    "n'est": "не є",
    "qu'il": "що він",
    "qu'elle": "що вона",
    "d'un": "з одного",
    "d'une": "з одної",
    "l'on": "ми / люди",
    "jusqu'à": "аж до",
    "peut-être": "можливо",
    "est-ce": "чи це",
    "n'importe": "байдуже",
    # лексика арії Валентина та ключові слова «Фауста»
    "sol": "земля / ґрунт",
    "natal": "рідний",
    "aïeux": "предки",
    "adieu": "прощавай / прощавайте",
    "merci": "дякую",
    "pleur": "плач / сльоза",
    "pleurs": "сльози",
    "rire": "сміятися / сміх",
    "chanter": "співати",
    "danse": "танець",
    "danser": "танцювати",
    "quitter": "покидати",
    "lieux": "місця",
    "protège": "захищай / бережи",
    "protéger": "захищати",
    "confie": "довіряю",
    "confier": "довіряти",
    "daigne": "зволи",
    "daigner": "зволити",
    "exaucer": "вислухати",
    "exauce": "вислухай",
    "prière": "молитва",
    "prier": "молитися",
    "science": "наука",
    "jeunesse": "молодість",
    "nature": "природа",
    "bonheur": "щастя",
    "plaisir": "насолода",
    "sagesse": "мудрість",
    "vérité": "істина",
    "liberté": "свобода",
    "gloire": "слава",
    "puissance": "могутність",
    "trésor": "скарб",
    "satan": "Сатана",
    "enfer": "пекло",
    "paradis": "рай",
    "démon": "демон",
    "esprit": "дух",
    "ombre": "тінь",
    "flamme": "полум'я",
    "lumière": "світло",
    "nuit": "ніч",
    "silence": "тиша",
    "mystère": "таємниця",
    "destin": "доля",
    "serment": "клятва",
    "vengeance": "помста",
    "douleur": "біль",
    "joie": "радість",
    "plaisir": "насолода",
    "regret": "жаль",
    "pardon": "прощення",
    "grâce": "милість / ласка",
    "colère": "гнів",
    "haine": "ненависть",
    "pitié": "жалість",
    "douceur": "ніжність",
    "beauté": "краса",
    "jeunesse": "молодість",
    "vieillesse": "старість",
    "souvenir": "спогад",
    "avenir": "майбутнє",
    "passé": "минуле",
    "présent": "теперішнє",
    "matin": "ранок",
    "soir": "вечір",
    "aube": "світанок",
    "aurore": "зоря",
    "moisson": "жнива",
    "ruisseau": "струмок",
    "oiseau": "птах",
    "hirondelle": "ластівка",
    "champ": "поле",
    "forêt": "ліс",
    "montagne": "гора",
    "rivière": "річка",
    "mer": "море",
    "village": "село",
    "cabane": "хижа",
    "château": "замок",
    "palais": "палац",
    "jardin": "сад",
    "fleur": "квітка",
    "rose": "троянда",
    "lys": "лілея",
    "perle": "перлина",
    "diamant": "діамант",
    "bijou": "коштовність",
    "bijoux": "коштовності",
    "or": "золото",
    "argent": "гроші / срібло",
    "médaille": "медаль",
    "bague": "перстень",
    "miroir": "дзеркало",
    "lampe": "лампа",
    "livre": "книга",
    "parchemin": "пергамент",
    "sceptre": "скіпетр",
    "couronne": "корона",
    "trône": "трон",
    "glaive": "меч",
    "bouclier": "щит",
    "armure": "обладунок",
    "cheval": "кінь",
    "char": "колісниця",
    "aile": "крило",
    "ailes": "крила",
    "ange": "янгол",
    "démon": "демон",
    # виправлення типових помилок NLLB (акт II)
    "abjecte": "огидний",
    "airs": "мелодії / вигляд",
    "adieux": "прощання",
    "amours": "кохання",
    "attristent": "засмучують",
    "bacchus": "Вакх",
    "bal": "бал",
    "brave": "хоробрий",
    "brise": "бриз",
    "brises": "бризи",
    "bouquets": "букети",
    "charmes": "чари",
    "chaste": "цнотлива",
    "cherie": "люба / дорога",
    "compères": "приятелі",
    "conduit": "веде",
    "contemple": "споглядає",
    "coteaux": "схили",
    "cœurs": "серця",
    "cave": "погріб",
    "debout": "стояти / вставай",
    "demoiselle": "панна",
    "dimanche": "неділя",
    "fâcheux": "прикрі",
    "fange": "багно",
    "insulte": "образа",
    "moqueur": "насмішник",
    "pensée": "думка",
    "retardons": "затримаймо",
    "zèle": "завзяття",
    "brille": "сяє",
    "compte": "рахунок / розраховуй",
    "cassent": "розбивають",
    "o": "о",
    "poltron": "боягуз",
    # виправлення рядків застосовуються окремо (CURATED_LINES)
    "vin": "вино",
    "bière": "пиво",
    "verre": "келих",
    "tonneau": "бочка",
    "ivrogne": "п'яниця",
    "adepte": "прихильник",
    "rat": "щур",
}

# Італійські службові слова не повинні успадковувати французькі значення
# з CURATED_UK (наприклад, français «il» = він, але італійське «il» = артикль).
CURATED_IT: dict[str, str] = {
    # артиклі та артикльовані прийменники
    "il": "(арт.)",
    "lo": "його / це (арт.)",
    "la": "її / (арт.)",
    "i": "(арт. мн.)",
    "gli": "йому / їм (арт. мн.)",
    "gl": "(арт. мн.)",
    "un": "(арт.)",
    "una": "(арт.) / одна",
    "uno": "(арт.)",
    "ad": "до / у",
    "al": "у / на",
    "alla": "у / на",
    "ai": "(прийм. + арт.)",
    "agli": "(прийм. + арт.)",
    "dal": "від",
    "dalla": "від",
    "del": "з / у",
    "della": "(прийм. + арт.)",
    "dei": "(прийм. + арт.)",
    "degli": "(прийм. + арт.)",
    "delle": "(прийм. + арт.)",
    "d'un": "з одного",
    "nel": "у",
    "nella": "у",
    "sul": "на",
    "sulla": "на",
    "col": "з",
    "coi": "з",
    # займенники, частки, сполучники
    "se": "якщо",
    "sé": "себе",
    "si": "ся / себе",
    "s'io": "якщо я",
    "ch'ei": "що він / що вона",
    "mi": "мене / мені",
    "ti": "тебе / тобі",
    "vi": "вас / вам",
    "ci": "нас / нам / тут",
    "ne": "про це / цього",
    "ma": "але",
    "o": "або",
    "or": "зараз / тепер",
    "ei": "він / вони",
    "dopo": "після",
    "deh": "ну / о",
    "mentre": "поки / тоді як",
    "finché": "поки",
    "giacché": "оскільки",
    "tai": "такі",
    "tanti": "багато",
    "quella": "та / те",
    "quello": "той / те",
    "uom": "людина",
    # дієслівні форми, які часто плутають із займенниками
    "son": "є",
    "sono": "є",
    "è": "є",
    "era": "був / була",
    "sarà": "буде",
    "sia": "є / буде",
    "ho": "маю",
    "posso": "можу",
    "puoi": "можеш",
    "vuoi": "хочеш",
    "vuol": "хоче",
    "vuole": "хоче",
    "vo'": "хочу",
    "vogliamo": "хочемо",
    "vorrebbe": "хотів би",
    "viene": "приходить",
    "venne": "прийшов",
    "ballare": "танцювати",
    "spargete": "розсипте",
    # Figaro: титули, родинні й побутові лексеми
    "signor": "пане",
    "signore": "пане / пані",
    "signora": "пані",
    "conte": "граф",
    "contessa": "графиня",
    "contessina": "графинечка",
    "contino": "графеня (зм.-ласк. від conte)",
    "contini": "графенята (зм.-ласк. від conte)",
    "sposa": "наречена",
    "fango": "бруд",
    "fe'": "віра",
}

CURATED_LINES: dict[str, str] = {
    # Арія Валентина, акт II, сцена II
    "Avant de quitter ces lieux,": "Перед тим, як покинути ці місця,",
    "Sol natal de mes aïeux": "Рідний край моїх предків,",
    "A toi, seigneur et Roi des cieux": "Тобі, Господи і Царю небес,",
    "Ma sœur je confie,": "Я довіряю свою сестру,",
    "Daigne de tout danger": "Зволи від усякої небезпеки",
    "Toujours, toujours la protéger": "Завжди, завжди її берегти",
    "Cette sœur si cherie!": "Цю таку дорогу сестру!",
    "Délivré d'une triste pensée": "Вільний від сумної думки,",
    "J'irai chercher la gloire, la gloire au seins des ennemis,": "Я піду шукати слави, слави в серці ворогів,",
    "Le premier, le plus brave au fort de la mêlée,": "Перший, найхоробріший у вирі битви,",
    "J'irai combattre pour mon pays.": "Я піду боротися за свою країну.",
    "Et si vers lui, Dieu me rappelle,": "А якщо Бог покличе мене до себе,",
    "Je veillerai sur toi fidèle,": "Я буду вірно піклуватися про тебе,",
    "O Marguerite!": "О Маргарито!",
    "Sol natal de mes aïeux,": "Рідний край моїх предків,",
    "A toi, seigneur et Roi des cieux,": "Тобі, Господи і Царю небес,",
    "Ma sœur je confie!": "Я довіряю свою сестру!",
    "O Roi des cieux, jette les yeux,": "О Царю небес, зверни свої очі,",
    "Protège Marguerite, Roi des cieux!": "Захисти Маргариту, Царю небес!",
    # Хор п'яниць, акт II, сцена I
    "Vin ou bière,": "Вино або пиво,",
    "Bière ou vin,": "Пиво або вино,",
    "Que mon verre": "Нехай мій келих",
    "Soit plein!": "Буде повний!",
    "Sans vergogne,": "Без сорому,",
    "Coup sur coup,": "Удар за ударом,",
    "Un ivrogne": "П'яниця",
    "Boit tout!": "П'є все!",
    "Jeune adepte": "Молодий прихильник",
    "Du tonneau,": "З бочки,",
    "N'en excepte": "Не виключай",
    "Que l'eau!": "Лише воду!",
    "Que ta gloire,": "Нехай твоя слава,",
    "Tes amours,": "Твої кохання,",
    "Soient de boire": "Будуть у тому, щоб пити",
    "Toujours!": "Завжди!",
    "Du tonneau": "З бочки",
    "Filles ou forteresses,": "Дівчата чи фортеці,",
    "C'est tout un, morbleu!": "Це все одно, хай йому грець!",
    "Vieux burgs, jeunes maîtresses": "Старі замки, юні коханки",
    "Sont pour nous un jeu!": "Для нас — забавка!",
    "Celui qui sait s'y prendre": "Той, хто вміє взятися за діло",
    "Sans trop de façon,": "Без зайвих церемоній,",
    "Les oblige à se rendre": "Примушує їх здатися",
    "En payant rançon!": "Сплативши викуп!",
    "Aux jours de dimanche et de fête,": "У недільні та святкові дні,",
    "J'aime à parler guerre et combats:": "Я люблю говорити про війну та бої:",
    "Tandis que les peuples là-bas": "Тим часом як народи там",
    "Se cassent la tête.": "Ламають собі голову.",
    "Je vais m'asseoir sur les coteaux": "Я сяду на пагорбах",
    "Qui sont voisins de la rivière,": "Що сусідять із річкою,",
    "Et je vois passer les bateaux": "І я бачу, як пропливають човни",
    "En vidant mon verre !": "Спорожнюючи мій келих!",
    "Voyez ces hardis compères": "Погляньте на цих сміливих приятелів",
    "Qui viennent là-bas;": "Що приходять он там;",
    "Ne soyons pas trop sévères,": "Не будьмо надто суворими,",
    "Retardons le pas.": "Сповільнімо ходу.",
    "Voyez ces mines gaillardes": "Погляньте на ці веселі обличчя",
    "Et ces airs vainqueurs!": "І ці переможні вигляди!",
    # Речитатив і арія Валентина, акт II, сцена II
    "O sainte médaille,": "О свята медаль,",
    "Qui me viens de ma sœur,": "Що йде до мене від сестри,",
    "Au jour de la bataille,": "У день битви,",
    "Pour écarter la mort,": "Щоб відвернути смерть,",
    "Reste là sur mon cœur!": "Залишайся там, на моєму серці!",
    "Ah! voici Valentin qui nous cherche sans doute!": "А! Ось Валентин, мабуть, шукає нас!",
    "Un dernier coup, messieurs, et mettons-nous en route!": "Останній келих, панове, і вирушаймо!",
    "Qu'as-tu donc?": "Що з тобою?",
    "Quels regrets attristent nos adieux?": "Який смуток затьмарює наше прощання?",
    "Comme vous, pour longtemps, je vais quitter ces lieux;": "Як і ви, я надовго покидаю ці місця;",
    "J'y laisse Marguerite, et, pour veiller sur elle,": "Я залишаю там Маргариту, і, щоб піклуватися про неї,",
    "Ma mère n'est plus là!": "Моєї матері вже немає!",
    "Plus d'un ami fidèle": "Не один вірний друг",
    "Saura te remplacer à ses côtés!": "Зуміє замінити тебе поруч із нею!",
    "Merci!": "Дякую!",
    "Sur moi tu peux compter!": "На мене ти можеш розраховувати!",
    "Compte sur nous aussi!": "Розраховуй і на нас!",
    "Allons, amis! point de vaines alarmes!": "Ходімо, друзі! Годі марних тривог!",
    "A ce bon vin ne melons pas de larmes!": "До цього доброго вина не додаваймо сліз!",
    # Монолог Фауста, акт I
    "Rien!": "Ніщо!",
    "En vain j'interroge, en mon ardente veille,": "Марно я питаю в палкій безсонній ночі,",
    "La nature et le Créateur;": "Природу і Творця;",
    "Pas une voix ne glisse à mon oreille": "Жоден голос не промовляє до мого вуха",
    "Un mot consolateur!": "Слова розради!",
    "J'ai langui, triste et solitaire,": "Я нудився, сумний і самотній,",
    "Sans pouvoir briser le lien": "Не маючи сил розірвати ланцюг,",
    "Oui m'attache encore à la terre!": "Що ще прив'язує мене до землі!",
    "Je ne vois rien!": "Я нічого не бачу!",
    "Je ne sais rien!": "Я нічого не знаю!",
    "Le ciel pâlit! – Devant l'aube nouvelle": "Небо блідне! – Перед новим світанком",
    "La sombre nuit": "Темна ніч",
    "S'évanouit!": "Зникає!",
    "Encore un jour! – encore un jour qui luit!": "Ще один день! – ще один день сяє!",
    "O mort, quand viendras-tu m'abriter sous ton aile?": "О смерте, коли ти прийдеш сховати мене під своє крило?",
    "Eh bien! puisque la mort me fuit,": "Що ж! якщо смерть мене тікає,",
    "Pourquoi n'allé-je pas vers elle?": "Чому б мені не піти до неї?",
    "Salut! ô mon dernier, matin!": "Привіт! о мій останній ранок!",
    "J'arrive sans terreur au terme du voyage;": "Я без жаху приходжу до кінця подорожі;",
    "Et je suis, avec ce breuvage,": "І я з цим напоєм",
    "Le seul maître de mon destin!": "Єдиний володар своєї долі!",
    "Ah! Paresseuse fille": "Ах! Лінива дівчино",
    "Qui sommeille encor!": "Що ще дрімає!",
    "Déjà le jour brille": "Вже день сяє",
    "Sous son manteau d'or;": "Під своїм золотим плащем;",
    "Déjà l'oiseau chante": "Вже птах співає",
    "Ses folles chansons;": "Свої шалені пісні;",
    "L'aube carressante": "Ласкавий світанок",
    "Sourit aux moissons;": "Усміхається жнивам;",
    "Le ruisseau murmure,": "Струмок дзюрчить,",
    "La fleur s'ouvre au jour,": "Квітка розкривається до дня,",
    "Toute la nature": "Уся природа",
    "S'éveille à l'amour.": "Прокидається до любові.",
    "Vains échos de la joie humaine,": "Марні відлуння людської радості,",
    "Passez, passez votre chemin! ...": "Мимо, мимо йдіть своєю дорогою! ...",
    "O coupe des aïeux, qui tant de fois fus pleine,": "О чаше предків, що стільки разів була повна,",
    "Pourquoi trembles-tu dans ma main?": "Чому ти тремтиш у моїй руці?",
    "Aux champs l'aurore nous rapelle!": "У поля нас кличе світанок!",
    "On voit à peine l'hirondelle,": "Ледь видно ластівку,",
    "Oui vole et plonge d'un coup d'aile": "Що летить і пірнає помахом крила",
    "Dans la profondeur du ciel bleu!": "У глибину синього неба!",
    "Le temps est beau! La terre est belle!": "Погода гарна! Земля прекрасна!",
    "Beni soit Dieu!": "Благословен Бог!",
    "Dieu.": "Бог.",
    # Дует Фауста і Мефістофеля, акт I
    "Et que peux-tu pour moi?": "І що ти можеш для мене?",
    "Tout ... Mais dis-moi d'abord": "Все... Але спершу скажи мені,",
    "Ce que tu veux; – est-ce de l'or?": "Чого ти хочеш; – це золото?",
    "Que ferai-je de la richesse?": "Що мені з багатства?",
    "Bon, je vois où le bât te blesse!": "Гаразд, я бачу, де тебе тисне сідло!",
    "Tu veux la gloire?": "Ти хочеш слави?",
    "Plus encor!": "Ще більше!",
    "La puissance?": "Влади?",
    "Non! Je veux un trésor": "Ні! Я хочу скарб,",
    "Qui les contient tous! ...": "Що містить їх усі! ...",
    "Je veux la jeunesse! ...": "Я хочу юності! ...",
    "A moi les plaisirs,": "Мені втіхи,",
    "Les jeunes maîtresses!": "Юні коханки!",
    "A moi leurs caresses!": "Мені їхні пестощі!",
    "A moi leurs désirs!": "Мені їхні бажання!",
    "A moi l'énergie": "Мені енергію",
    "Des instincts puissants,": "Могутніх інстинктів,",
    "Et la folle orgie": "І шалену оргію",
    "Du cœur et des sens!": "Серця й чуттів!",
    "Ardente jeunesse,": "Палка юність,",
    "A moi les désirs,": "Мені бажання,",
    "A moi ton ivresse,": "Мені твоє сп'яніння,",
    "A moi les plaisirs!": "Мені втіхи!",
    "Je puis contenter ton caprice.": "Я можу задовольнити твою примху.",
    "Et que te donnerai-je en retour?": "І що я дам тобі взамін?",
    "Presque rien!": "Майже нічого!",
    "Ici, je suis à ton service,": "Тут я твій слуга,",
    "Mais là-bas, tu seras au mien!": "А там ти будеш моїм!",
    "Là-bas? ...": "Там? ...",
    "Là-bas ....": "Там...",
    "Allons, signe! – Eh quoi! ta main tremble!": "Ну ж, підпиши! – Овва! твоя рука тремтить!",
    "Que faut-il pour te décider?": "Що потрібно, щоб ти наважився?",
    "La jeunesse t'appelle; ose la regarder!": "Юність кличе тебе; наважся поглянути на неї!",
    "O merveille!": "О диво!",
    "Eh bien! que t'en semble?": "Ну то як? що скажеш?",
    # Рондо про золотого тельця, акт II
    "Le veau d'or est toujours debout!": "Золотий телець завжди стоїть!",
    "On encense": "Йому кадять",
    "Sa puissance,": "Його могутність,",
    "D'un bout du monde à l'autre bout!": "Від краю світу до краю!",
    "Pour fêter l'infâme idole": "Щоб ушанувати ганебного ідола,",
    "Roi et peuples confondus,": "Царі й народи змішалися,",
    "Au bruit sombre des écus,": "Під похмурий дзвін монет,",
    "Dansent une ronde folle": "Танцюють шалене коло",
    "Autour de son piédestal!…": "Навколо його п'єдесталу!…",
    "Et Satan conduit le bal!": "І Сатана веде танок!",
    "Le veau d'or est vainquer des dieux!": "Золотий телець перемагає богів!",
    "Dans sa gloire": "У своїй славі",
    "Dérisoire": "Сміховинній",
    "Le monstre abjecte insulte aux cieux": "Огидне чудовисько зневажає небеса",
    "Il contemple, ô rage étrange!": "Він споглядає, о дивна лють!",
    "A ses pieds le genre humain": "Біля своїх ніг людський рід",
    "Se ruant, le fer en main,": "Кидається, з мечем у руці,",
    "Dans le sang et dans la fange": "У кров і в багно",
    "Où brille l'ardent métal!": "Де сяє палкий метал!",
    # Куплети Зібеля, акт III
    "Faites-lui mes aveux,": "Передайте їй мої зізнання,",
    "Portez mes vœux,": "Понесіть мої побажання,",
    "Fleurs écloses près d'elle,": "Квіти, розквітлі біля неї,",
    "Dites-lui qu'elle est belle,": "Скажіть їй, що вона прекрасна,",
    "Que mon cœur nuit et jour": "Що моє серце день і ніч",
    "Languit d'amour!": "Тужить від кохання!",
    "Révélez à son âme": "Відкрийте її душі",
    "Le secret de ma flamme!": "Таємницю мого полум'я!",
    "Qu'il s'exhale avec vous": "Нехай воно видихається з вами",
    "Parfums plus doux! ...": "Найсолодші пахощі! ...",
    "Fanée!": "Зів'яла!",
    "Ce sorcier que Dieu condamne": "Цей чаклун, якого Бог засудив,",
    "M'a porté malheur!": "Приніс мені нещастя!",
    "Je ne puis sans qu'elle se fane": "Я не можу, щоб вона не зів'яла,",
    "Toucher une fleur!": "Торкнутися квітки!",
    "Si je trempais mes doigts dans l'eau bénite!": "Якби я вмочив пальці в святу воду!",
    "C'est là que chaque soir vient prier Marguerite!": "Там щовечора приходить молитися Маргарита!",
    "Voyons maintenant! voyons vite!": "Побачимо тепер! побачимо швидше!",
    "Elles se fanent! ... Non! – Satan, je ris de toi!": "Вони в'януть! ... Ні! – Сатано, я сміюся з тебе!",
    "C'est en vous que j'ai foi;": "Я вірю в вас;",
    "Parlez pour moi!": "Говоріть за мене!",
    "Qu'elle puisse connaître": "Щоб вона могла пізнати",
    "L'émoi qu'elle a fait naître,": "Хвилювання, яке вона породила,",
    "Et dont mon cœur troublé": "І про яке моє схвильоване серце",
    "N'a point parlé!": "Не промовило!",
    "Si l'amour l'effarouche,": "Якщо любов її лякає,",
    "Que la fleur sur sa bouche": "Нехай квітка на її устах",
    "Sache au moins déposer": "Зуміє принаймні покласти",
    "Un doux baiser!": "Ніжний поцілунок!",
    # Пісня про короля Туле, акт III
    "Il était un roi de Thulé": "Був король у Туле",
    "Qui, jusqu'à la tombe fidèle,": "Що до самої могили вірний,",
    "Eut, en souvenir de sa belle,": "Мав, на спогад про свою кохану,",
    "Une coupe en or ciselé! ...": "Кубок із карбованого золота! ...",
    "Nul trésor n'avait tant de charmes!": "Жоден скарб не мав такої принади!",
    "Dans les grands jours il s'en servait,": "У великі дні він користувався ним,",
    "Et chaque fois qu'il y buvait,": "І щоразу, коли пив із нього,",
    "Ses yeux se remplissaient de larmes! ...": "Його очі наповнювалися сльозами! ...",
    "Quand il sentit venir la mort,": "Коли він відчув, що наближається смерть,",
    "Etendu sur sa froide couche,": "Лежачи на своєму холодному ложі,",
    "Pour la porter jusqu'à sa bouche": "Щоб піднести його до вуст,",
    "Sa main fit un suprème effort! ...": "Його рука зробила останнє зусилля! ...",
    "Et puis, en l'honneur de sa dame,": "А потім, на честь своєї дами,",
    "Il but une dernière fois;": "Він випив востаннє;",
    "La coupe trembla dans ses doigts,": "Кубок затремтів у його пальцях,",
    "Et doucement il rendit l'âme!": "І тихо віддав душу!",
    # Арія з діамантами, акт III
    "Je voudrais bien savoir quel était ce jeune homme,": "Хотіла б я знати, ким був той юнак,",
    "Si c'est un grand seigneur, et comment il se nomme?": "Чи він великий пан, і як його звати?",
    "Il avait-bonne grâce, à ce qu'il m'a semblé.": "Він був граційний, як мені здалося.",
    "Je ne savais que dire, et j'ai rougi d'abord.": "Я не знала, що сказати, і спершу почервоніла.",
    "Les grands seigneurs ont seuls des airs si résolus,": "Лише великі пани мають такий рішучий вигляд,",
    "Avec cette douceur!": "Із такою ніжністю!",
    "Allons! n'y pensons plus!": "Годі! не думаймо про це!",
    "Cher Valentin, si Dieu m'écoute,": "Любий Валентине, якщо Бог мене почує,",
    "Je te reverrai! me voilà": "Я побачу тебе знову! Ось я",
    "Toute seule!": "Зовсім сама!",
    "Un bouquet! ...": "Букет! ...",
    "C'est de Siebel, sans doute!": "Це, мабуть, від Зібеля!",
    "Pauvre garçon!": "Бідний хлопче!",
    "Que vois-je là? ...": "Що я бачу там? ...",
    "D'où ce riche coffret peut-il venir? ... Je n'ose": "Звідки міг узятися цей багатий скринька? ... Я не наважуюсь",
    "Y toucher, et pourtant ... – Voici la clef, je crois! ...": "Торкнутися його, і все ж... – Ось ключ, здається! ...",
    "Si je l'ouvrais! ... ma main tremble! ... Pourquoi?": "Якби я його відкрила! ... моя рука тремтить! ... Чому?",
    "Je ne fais, en l'ouvrant, rien de mal, je suppose! ...": "Відкриваючи його, я не роблю нічого поганого, гадаю! ...",
    "O Dieu! que de bijoux! ... est-ce un rève charmant": "О Боже! скільки коштовностей! ... це чарівний сон",
    "Qui m'éblouit, ou si je veille? ...": "Що мене засліплює, чи я не сплю? ...",
    "Mes yeux n'ont jamais vu de richesse pareille! ...": "Мої очі ніколи не бачили такого багатства! ...",
    "Si j'osais seulement": "Якби я тільки наважилася",
    "Me parer un moment": "Прикраситися на мить",
    "De ces pendants d'oreille! ...": "Цими сережками! ...",
    "Ah! voici justement,": "А! ось саме,",
    "Au fond de la cassette,": "На дні скриньки,",
    "Un miroir! ... comment": "Дзеркало! ... як",
    "N'être pas coquette?": "Не бути кокеткою?",
    "Ah! je ris de me voir,": "Ах! я сміюся, бачачи себе,",
    "Si belle en ce miroir!": "Такою прекрасною в цьому дзеркалі!",
    "Est-ce toi, Marguerite?": "Це ти, Маргарито?",
    "Réponds-moi, réponds vite! –": "Відповідай мені, відповідай швидше! –",
    "Reponds-moi, reponds vite! –": "Відповідай мені, відповідай швидше! –",
    "Non! non! – ce n'est plus toi!": "Ні! ні! – це вже не ти!",
    "Non! non! – ce n'est plus ton visage!": "Ні! ні! – це вже не твоє обличчя!",
    "C'est la fille d'un roi,": "Це дочка короля,",
    "Qu'on salue au passage! –": "Якій уклоняються при зустрічі! –",
    "Ah, s'il était ici! ...": "Ах, якби він був тут! ...",
    "S'il me voyait ainsi!": "Якби він побачив мене такою!",
    "Comme une demoiselle,": "Як панночку,",
    "Il me trouverait belle.": "Він знайшов би мене прекрасною.",
    "Achevons la métamorphose!": "Завершімо перетворення!",
    "Il me tarde encor d'essayer": "Мені ще не терпиться спробувати",
    "Le bracelet et le collier!": "Браслет і намисто!",
    "Elle se pare du bracelet et se lève.": "Вона вдягає браслет і встає.",
    "Dieu! c'est comme une main qui sur mon bras se pose!": "Боже! це наче рука, що лягає на мою руку!",
    "Marguerite, ce n'est plus toi,": "Маргарито, це вже не ти,",
    "Ce n'est plus ton visage,": "Це вже не твоє обличчя,",
    "Non! c'est la fille d'un roi,": "Ні! це дочка короля,",
    "Qu'on salue au passage.": "Якій уклоняються при зустрічі.",
    # Дует кохання, акт III
    "Laisse-moi, laisse-moi contempler ton visage": "Дозволь, дозволь мені споглядати твоє обличчя",
    "Sous la pâle clarté": "Під блідим світлом",
    "Dont l'astre de la nuit, comme dans un nuage,": "Яким нічне світило, наче в хмарі,",
    "Caresse ta beauté! ...": "Пестить твою красу! ...",
    "O silence! ô bonheur! ineffable mystère!": "О тиша! о щастя! невимовна таємниця!",
    "Enivrante langueur!": "П'янка млість!",
    "J'écoute ! Et je comprends cette voix solitaire": "Я слухаю! І розумію цей самотній голос",
    "Qui chante dans mon cœur!": "Що співає в моєму серці!",
    "Il m'aime! – Il ne m'aime pas! –": "Він любить мене! – Він не любить мене! –",
    "Il m'aime.": "Він любить мене.",
    "Oui! ... crois en cette fleur éclose sous tes pas!": "Так! ... повір у цю квітку, розквітлу під твоїми ногами!",
    "Quelle soit pour ton cœur l'oracle du ciel même!": "Нехай вона буде для твого серця оракулом самого неба!",
    "Il t'aime! ... comprends-tu ce mot sublime et doux?": "Він любить тебе! ... розумієш ти це слово величне й ніжне?",
    "Aimer! porter en nous": "Кохати! носити в собі",
    "Une ardeur toujours nouvelle!": "Завжди новий запал!",
    "Nous enivrer sans fin d'une joie éternelle!": "Нескінченно сп'янятися вічною радістю!",
    "Éternelle!": "Вічною!",
    "O nuit d'amour! ... ciel radieux! ...": "О ніч кохання! ... сяйливе небо! ...",
    "O douces flammes! ...": "О солодкі полум'я! ...",
    "Le bonheur silencieux": "Безмовне щастя",
    "Verse les cieux": "Вливає небеса",
    "Dans nos deux âmes!": "У наші дві душі!",
    "Je veux t'aimer et te chérir! ...": "Я хочу любити тебе і плекати! ...",
    "Parle encore!": "Говори ще!",
    "Je t'appartiens! ... je t'adore! ...": "Я належу тобі! ... я обожнюю тебе! ...",
    "Pour toi je veux mourir! ...": "За тебе я хочу померти! ...",
    "Ah! ... partez! ...": "Ах! ... ідіть! ...",
    "Cruelle!": "Жорстока!",
    "Je chancelle!": "Я хитаюся!",
    "Me séparer de toi, cruelle!": "Розлучитися з тобою, жорстока!",
    "Laissez-moi !": "Залиште мене!",
    "Ah, partez, oui, partez vite !": "Ах, ідіть, так, ідіть швидше!",
    "Je tremble ! hélas ! J’ai peur !": "Я тремчу! на жаль! Мені страшно!",
    "Ne brisez pas le cœur": "Не розбивайте серце",
    "De Marguerite !": "Маргарити!",
    "Tu veux que je te quitte!": "Ти хочеш, щоб я тебе покинув!",
    "Hélas! ... vois ma douleur!": "На жаль! ... бач мій біль!",
    "Tu me brise le cœur.": "Ти розбиваєш мені серце.",
    "Si je vous suis chère,": "Якщо я вам дорога,",
    "Par votre amour, par ces aveux": "Заради вашої любові, заради цих зізнань",
    "Que je devais taire,": "Які я мала приховати,",
    "Cédez à ma prière! ...": "Поступіться моїй молитві! ...",
    "Cédez à mes vœux! ...": "Поступіться моїм бажанням! ...",
    "Partez! partez! oui, partez vite!": "Ідіть! ідіть! так, ідіть швидше!",
    "Divine pureté! ...": "Божественна чистото! ...",
    "Chaste innocence,": "Цнотлива невинносте,",
    "Dont la puissance": "Чия сила",
    "Triomphe de ma volonté! ...": "Перемагає мою волю! ...",
    "J'obéis! ... Mais demain! ...": "Я корюся! ... Але завтра! ...",
    "Oui demain! ... dès l'aurore! ...": "Так, завтра! ... щойно зійде зоря! ...",
    "Demain! ... toujours! ...": "Завтра! ... завжди! ...",
    "Un mot encore! ...": "Ще одне слово! ...",
    "Répète-moi ce doux aveu! ...": "Повтори мені це ніжне зізнання! ...",
    "Tu m'aimes! ...": "Ти любиш мене! ...",
    "Adieu! ...": "Прощавай! ...",
    "Félicité du ciel! ... Ah! ... fuyons! ...": "Небесне блаженство! ... Ах! ... тікаймо! ...",
    # Маргарита за прядкою, акт IV
    "Elles ne sont plus là! – Je riais avec elles": "Їх уже немає! – Я сміялася з ними",
    "Autrefois! .... Maintenant ...": "Колись! .... Тепер ...",
    "Le galant étranger s'enfuit ... et court encor.": "Красунчик-чужинець утікає ... і досі біжить.",
    "Elles se cachaient! Ah! cruelles!": "Вони ховалися! Ах! жорстокі!",
    "Je ne trouvais pas d'outrage assez fort": "Я не знаходила достатньо сильної образи",
    "Jadis pour les péchés des autres! ...": "Колись для чужих гріхів! ...",
    "Un jour vient où l'on est sans pitié pour les nôtres!": "Приходить день, коли не маєш жалю до своїх!",
    "Je ne suis que honte à mon tour!": "Тепер і я — сама ганьба!",
    "Et pourtant, Dieu le sait, je n'était pas infâme;": "І все ж, Бог знає, я не була підлою;",
    "Tous ce qui t'entraîna, mon âme,": "Усе, що тебе захопило, моя душе,",
    "S'il allait paraître,": "Якби він з'явився,",
    "Quelle joie! ... Hélas!": "Яка радість! ... На жаль!",
    "Où donc peut-il être?": "Де ж він може бути?",
    "Il ne revient pas! ...": "Він не повертається! ...",
    # Хор воїнів, акт IV
    "Ecoutez! les voici! venez vite!": "Слухайте! ось вони! ходіть швидше!",
    "Sauvez-là, Siebel, j'espère en vous!": "Врятуйте її, Зібелю, я сподіваюся на вас!",
    "Déposons les armes;": "Складімо зброю;",
    "Dans nos foyers enfin nous voici revenus!": "Нарешті ми повернулися до наших домівок!",
    "Nos mères en larmes": "Наші матері в сльозах",
    "Nos mères et nos sœurs ne nous attendront plus!": "Наші матері й сестри вже не чекатимуть нас!",
    "Viens vite, viens dans mes bras!": "Іди швидше, іди в мої обійми!",
    "Et Marguerite?": "А Маргарита?",
    "Elle est à l'église, je croi.": "Вона в церкві, гадаю.",
    "Oui, priant Dieu pour moi! ....": "Так, молиться Богу за мене! ....",
    "Chère sœur! comme elle va préter une oreille attentive,": "Люба сестро! як уважно вона слухатиме,",
    "Au récit de nos combats!": "Розповідь про наші бої!",
    "Oui, c'est plaisir, dans les familles,": "Так, це втіха в родинах,",
    "De conter aux enfants qui frémissent tout bas,": "Розповідати дітям, що тихо тремтять,",
    "Aux vieillards, aux jeunes filles,": "Старцям, дівчатам,",
    "La guerre et ses combats!": "Про війну та її бої!",
    "Gloire immortelle": "Безсмертна славо",
    "De nos aïeux": "Наших предків",
    "Sois-nous fidèle,": "Будь нам вірною,",
    "Mourons comme eux!": "Помрімо, як вони!",
    "Et sous ton aile,": "І під твоїм крилом,",
    "Soldats vainqueurs,": "Воїни-переможці,",
    "Dirige nos pas, enflamme nos cœurs!": "Спрямовуй наші кроки, запалюй наші серця!",
    "Pour toi, mère patrie,": "За тебе, мати-батьківщино,",
    "Affrontant le sort": "Кидаючи виклик долі",
    "Tes fils, l'âme aguerrie,": "Твої сини, загартовані духом,",
    "Ont bravé la mort!": "Знехтували смерть!",
    "Ta voix sainte nous crie:": "Твій святий голос кличе нас:",
    "En avants, soldats!": "Вперед, воїни!",
    "Le fer à la main, courrez aux combats!": "З мечем у руці біжіть у бій!",
    "Et sous ton aille,": "І під твоїм крилом,",
    "Vers nos foyers hâtons le pas!": "До наших домівок прискормо крок!",
    "On nous attend; la paix est faite!": "Нас чекають; мир укладено!",
    "Plus de soupirs! ne tardons pas!": "Годі зітхань! не баримося!",
    "Notre pays nous tend les bras!": "Наша країна простягає до нас руки!",
    "L'amour nous rit, l'amour nous fête!": "Любов нам усміхається, любов нас вітає!",
    "Et plus d'un cœur fremit tous bas": "І не одне серце тихо тремтить",
    "Au souvenir de nos combats!": "Від спогаду про наші бої!",
    # Смерть Валентина, акт IV
    "Par ici, mes amis! on se bat dans la rue! ....": "Сюди, друзі! на вулиці бійка! ....",
    "L'un deux est tombé là, regardez ... le voici! ...": "Один із них упав там, дивіться ... ось він! ...",
    "Il n'est pas encore mort! ... on dirait qu'il remue!": "Він ще не помер! ... здається, він ворушиться!",
    "Vite, approchons! ... il faut le secourir!": "Швидше, підійдімо! ... треба йому допомогти!",
    "Des vos plaintes, faites-moi grace! ...": "Позбавте мене ваших скарг! ...",
    "J'ai vu, morbleu! la mort en face": "Я бачив, хай йому грець! смерть в обличчя",
    "Trop souvent pour en avoir peur! ...": "Занадто часто, щоб боятися її! ...",
    "Marguerite! ma sœur! ...": "Маргарито! моя сестро! ...",
    "Que me veux-tu?": "Що тобі від мене?",
    "Va-t'en!": "Іди геть!",
    "Je meurs pour elle! ...": "Я вмираю за неї! ...",
    "J'ai sottement": "Я по-дурному",
    "Cherché querelle": "Шукав сварки",
    "A son amant!": "З її коханцем!",
    "Son amant!": "Її коханець!",
    "Grâce! grâce! pour elle!": "Милості! милості! для неї!",
    "Douleur cruelle! ô châtiment! ...": "Жорстокий біль! о каро! ...",
    "Il meurt pour elle!": "Він вмирає за неї!",
    "Grâce, grâce! soyez clément!": "Милості, милості! будьте милосердні!",
    "Il meurt, frappé par son amant!": "Він вмирає, уражений її коханцем!",
    "Écoute-moi bien, Marguerite:": "Слухай мене добре, Маргарито:",
    "Ce qui doit arriver arrive à l'heure dite!": "Те, що має статися, стається у призначений час!",
    "La mort nous frappe quand il faut,": "Смерть вражає нас, коли треба,",
    "Et chacun obéit aux volontés d'en haut!": "І кожен коряться волі небес!",
    "Toi! ... te voilà dans la mauvaise voie! ...": "Ти! ... ось ти на поганому шляху! ...",
    "Tes blanches mains ne traveilleront plus!": "Твої білі руки більше не працюватимуть!",
    "Tu renîras, pour vivre dans la joie,": "Ти зречешся, щоб жити в радості,",
    "Tous les devoirs et toutes les vertus! ...": "Усіх обов'язків і всіх чеснот! ...",
    "Oses-tu bien encor,": "Чи наважуєшся ти ще,",
    "Oses-tu misérable,": "Чи наважуєшся, нещасна,",
    "Garder ta chaîne d'or? ...": "Носити свій золотий ланцюг? ...",
    "Va! ... la honte t'accable!": "Іди! ... ганьба тебе гнітить!",
    "Le remords suit tes pas! ...": "Каяття йде за тобою! ...",
    "Mais enfin! ... l'heure sonne!": "Але зрештою! ... година б'є!",
    "Meurs! ... et si Dieu te pardonne": "Помри! ... і якщо Бог тебе простить",
    "Sois maudite ici-bas!": "Будь проклята тут, на землі!",
    "O terreur, ô blasphème,": "О жах, о богохульство,",
    "A ton heure suprème,": "У твою останню годину,",
    "Infortuné!": "Нещасний!",
    "Songe, helas! à toi-même": "Подумай, на жаль! про себе",
    "Pardonne, si tu veux être un jour pardonné! ...": "Прости, якщо хочеш колись бути прощеним! ...",
    "Sois maudite!": "Будь проклята!",
    "La mort t'attend sur ton grabat! ...": "Смерть чекає на тебе на твоєму смертному ложі! ...",
    "Moi, je meurs de ta main, et je tombe en soldat!": "Я ж вмираю від твоєї руки і падаю як воїн!",
    "Que le seigneur ait son âme": "Нехай Господь прийме його душу",
    "Et pardonne au pêcheur! –": "І простить грішника! –",
    # В'язниця, акт V
    "Mon cœur est pénétré d'épouvante! – O torture!": "Моє серце пройняте жахом! – О муко!",
    "O source de regrets et d'éternels remords!": "О джерело жалю й вічних докорів сумління!",
    "C'est elle! – La voici, la douce créature,": "Це вона! – Ось вона, ніжна істота,",
    "Jetée au fond d'une prison": "Кинута в глибину в'язниці",
    "Comme une vile criminelle!": "Як підла злочинниця!",
    "Le désespoir égara sa raison! ...": "Відчай затьмарив її розум! ...",
    "Son pauvre enfant, ô Dieu! ... tué par elle! ...": "Її бідне дитя, о Боже! ... убите нею! ...",
    "Ah! c'est la voix du bien aimé!": "Ах! це голос коханого!",
    "A son appel mon cœur s'est ranimé.": "Від його поклику моє серце ожило.",
    "Au milieu de vos élats de rire,": "Серед ваших вибухів сміху,",
    "Démons qui m'entourez, j'ai reconnu sa voix!": "Демони, що оточуєте мене, я впізнала його голос!",
    "Sa main, sa douce main m'attire!": "Його рука, його ніжна рука притягує мене!",
    "Je suis libre, il est là, je l'entends, je le vois!": "Я вільна, він тут, я чую його, я бачу його!",
    "Oui, c'est toi! je t'aime!": "Так, це ти! я люблю тебе!",
    "Les fers, la mort même": "Каторга, навіть смерть",
    "Ne me font plus peur,": "Більше не лякають мене,",
    "Tu m'as retrouvée,": "Ти знайшов мене,",
    "Me voilà sauvée!": "Ось я врятована!",
    "C'est toi, je suis sur ton cœur!": "Це ти, я на твоєму серці!",
    "Oui, c'est moi, je t'aime!": "Так, це я, я люблю тебе!",
    "Malgré l'éffort même": "Незважаючи навіть на зусилля",
    "Du démon moqueur,": "Насмішливого демона,",
    "Je t'ai rétrouvée!": "Я знайшов тебе!",
    "Te voilà sauvée": "Ось ти врятована",
    "Viens, viens sur mon cœur!": "Іди, іди до мого серця!",
    "Attends! ... voici la rue": "Стривай! ... ось вулиця",
    "Où tu m'as vue,": "Де ти мене бачив,",
    "Pour la première fois! ...": "Уперше! ...",
    "Où votre main osa presque effleurer mes doigts!": "Де ваша рука наважилася майже торкнутися моїх пальців!",
    "»Ne permettrez-vous pas, ma belle demoiselle.": "«Чи не дозволите ви, моя прекрасна панно,",
    "Qu'on vous offre le bras pour faire le chemin?": "Щоб вам запропонували руку, щоб пройти шлях?»",
    "Non, monsieur, je ne suis demoiselle ni belle,": "«Ні, пане, я не панна і не прекрасна,",
    "Et je n'ai pas besoin qu'on me donne la main.«": "І я не потребую, щоб мені давали руку.»",
    "Oui, mon cœur se souvient!": "Так, моє серце пам'ятає!",
    "Mais suis-moi l'heure passe!": "Але йди за мною, час минає!",
    "Non! ... Reste encore! et que ton bras": "Ні! ... Залишся ще! і нехай твоя рука",
    "Comme autrefois au mien s'enlace!": "Як колись, обвиває мою!",
    "Viens, viens, Marguerite!": "Іди, іди, Маргарито!",
    "Non!": "Ні!",
    "Viens! fuyons!": "Іди! тікаймо!",
    "Non, reste encore!": "Ні, залишся ще!",
    "O ciel! Elle ne m'entend pas!": "О небо! Вона мене не чує!",
    # Фінал, акт V
    "Alerte! alerte! ou vous êtes perdus!": "Рятуйтеся! рятуйтеся! інакше ви загинете!",
    "Si vous tardez encor je ne m'en mêle plus!": "Якщо ви ще забаритеся, я більше не втручатимуся!",
    "Le démon! le démon! – Le vois-tu? ... là ... dans lombre": "Демон! демон! – Ти бачиш його? ... там ... у тіні",
    "Fixant sur nous son œil de feu!": "Втупивши в нас своє вогняне око!",
    "Que nous veut-il? – Chasse le du saint lieu!": "Що він хоче від нас? – Прожени його зі святого місця!",
    "Quittons ce lieu sombre!": "Покиньмо це похмуре місце!",
    "Le jour est levé": "День зійшов",
    "De leur pied sonore": "Своїм дзвінким копитом",
    "J'entends nos chevaux frapper le pavé!": "Я чую, як наші коні б'ють брук!",
    "Viens! sauvons-la! Peut'être il en est temps encore.": "Іди! врятуймо її! Можливо, ще є час.",
    "Mon Dieu, protégez-moi!": "Боже, захисти мене!",
    "Mon Dieu, je vous implore !": "Боже, я благаю вас!",
    "Viens, fuyons!": "Іди, тікаймо!",
    "Peut-être en est-il temps encore!": "Можливо, ще є час!",
    "Anges pure, anges radieux,": "Янголи чисті, янголи сяйливі,",
    "Portez mon âme au sein des cieux!": "Віднесіть мою душу до небес!",
    "Dieu juste, à toi je m’abandonne!": "Боже праведний, тобі я віддаюся!",
    "Dieu bon, je suis à toi, pardonne!": "Боже добрий, я твоя, прости!",
    "Viens, suis-moi, je le veux!": "Іди, йди за мною, я так хочу!",
    "Hâtons-nous! L’heure sonne!": "Поспішаймо! Година б'є!",
    "Viens! Suis-moi!": "Іди! Йди за мною!",
    "Viens! Quittons ces lieux!": "Іди! Покиньмо ці місця!",
    "Déjà le jour envahit les cieux!": "Вже день заполонив небеса!",
    "Viens, c’est moi qui te l’ordonne!": "Іди, це я тобі наказую!",
    "Hâtons-nous de quitter ces lieux!": "Поспішаймо покинути ці місця!",
    "Suis nos pas, ou je t’abandonne!": "Йди за нами, або я тебе покину!",
    "Pourquoi ce regard menaçant?": "Чому цей погрозливий погляд?",
    "Pourquoi ces mains rouge de sang?": "Чому ці руки червоні від крові?",
    "Va! ... tu me fais horreur!": "Іди! ... ти викликаєш у мене жах!",
    "Jugée!": "Засуджена!",
    "Sauvée!": "Врятована!",
    "Christ est ressuscité!": "Христос воскрес!",
    "Christ vient de renaître!": "Христос щойно народився знову!",
    "Paix et félicité": "Мир і блаженство",
    "Aux disciples du maître!": "Учням Учителя!",
    # Весілля Фігаро: куровані виправлення Machine Translation.
    "Se vuol ballare": "Якщо він хоче потанцювати",
    "Signor Contino,": "Пане графеня,",
    "signor Contino,": "Пане графеня,",
    "il caro Contino,": "Дороге графеня,",
    "Il caro Contino,": "Дороге графеня,",
    "ed ecco in tre salti ...": "і ось він вже в три стрибки...",
    "e se la Contessina,": "і якщо графинечко,",
    "Lasciatemi signor; dritti non prendo,": "Позвольте мені, пане; прямо я не приймаю,",
    "una marcia per il fango.": "Марш за бруд.",
    "Oh, il signor Conte": "О, пане граф",
    "piace la sposa mia,": "Мені подобається моя наречена.",
    "signor uffiziale.": "Офіційний пане.",
    "Ah, signore, quel furore": "Ах, пане, цей гнів",
    "Conoscete, signor Figaro,": "Ви знаєте, пане Фігаро,",
    "Ah, signor...signor...": "А, пане... пане...",
    "vidi un uom, signor mio, gittar giù.": "Я бачив людину, пане, кидається вниз.",
    "Ma, signore, se in lui parla il vino!": "Але, пане, якщо він говорить вино!",
    "Voi signor, che giusto siete": "Ви, пане, що ви справедливий",
    "Signor... la vostra sposa": "Пане... Ваша наречена",
    "Alto,alto, signor Conte,": "Високо, високо, пане граф,",
    "Già d'accordo ei colla sposa;": "Я вже погодився і наречена;",
    "E schiatti il signor Conte al gusto mio.": "І розстріляйте пана графа, як я хочу.",
    "Ah! Se almen la mia costanza": "А, хоча б моя твердість",
    "Io vi dico, signor, che Cherubino": "Я кажу вам, пане, що Керубін",
    "sì saggio signor!": "Так, мудрий пане!",
    "e del feudal signor...": "і феодального пана...",
    "eccomi qui signor.": "Ось я, пане.",
    "Che sposa di buon cor!": "Яка гарна наречена!",
    "Entriam, mia bella Venere,": "Увійди, моя прекрасна Венера,",
    "Al buio, signor mio?": "У темряві, пане?",
    "il Conte, e la mia sposa...": "граф, і моя наречена...",
    "Servitevi, signor.": "Послухайте себе, пане.",
    "E questo, signor scaltro,": "І це, пане розумний,",
    "pace, pace, mio tenero amor.": "Мир, мир, моя ніжна любов.",
}


def curated_words_for(lang: str) -> dict[str, str]:
    """Курований словник для мови джерела.

    Німецький словник окремий від французького: спільні форми на кшталт
    «du», «fort», «rose» мають різні значення й не повинні перетікати.
    """
    code = (lang or "").split("-")[0].lower()
    if code == "de":
        return CURATED_DE
    if code == "it":
        return {**CURATED_UK, **CURATED_IT}
    return CURATED_UK


class EnrichmentResult:
    def __init__(self) -> None:
        self.changed_files: list[Path] = []
        self.stats: dict[str, Any] = {}
        self.issues: dict[str, list[Any]] = {}
        self.warnings: list[str] = []


class EnrichmentPipeline:
    def __init__(
        self,
        opera_id: str,
        acts: set[int] | None = None,
        translator: str = "auto",
        target: str = "uk",
        model: str = "facebook/nllb-200-distilled-600M",
        device: str = "auto",
        batch_size: int = 8,
        limit: int | None = None,
        line_limit: int | None = None,
        force: bool = False,
        refresh_cache: bool = False,
        dry_run: bool = False,
        do_words: bool = True,
        do_lines: bool = True,
        report_json: Path | None = None,
        report_md: Path | None = None,
        quiet: bool = False,
    ) -> None:
        self.opera_id = opera_id
        self.acts_filter = acts
        self.translator_backend = translator
        self.target = target
        self.model = model
        self.device = device
        self.batch_size = batch_size
        self.limit = limit
        self.line_limit = line_limit
        self.force = force
        self.refresh_cache = refresh_cache
        self.dry_run = dry_run
        self.do_words = do_words
        self.do_lines = do_lines
        self.report_json = report_json or (AUTHORING / "review_report.json")
        self.report_md = report_md or (AUTHORING / "review_report.md")
        self.quiet = quiet
        self.lang = "fr"
        self.curated: dict[str, str] = CURATED_UK

    def log(self, message: str) -> None:
        if not self.quiet:
            print(message)

    # ------------------------------------------------------------------ дані
    def _load(self) -> tuple[dict[str, Any], list[dict[str, Any]], list[dict[str, Any]]]:
        catalog = read_json(DATA / "catalog.json", {}) or {}
        opera = next((o for o in catalog.get("operas", []) if o.get("id") == self.opera_id), None)
        if opera is None:
            raise SystemExit(f"Оперу «{self.opera_id}» не знайдено в data/catalog.json.")

        selected_acts: list[dict[str, Any]] = []
        for act_meta in opera.get("acts", []):
            act_index = act_meta.get("actIndex")
            if self.acts_filter and act_index not in self.acts_filter:
                continue
            file_value = act_meta.get("file")
            if not file_value:
                continue
            path = ROOT / file_value.lstrip("./")
            act = read_json(path)
            if isinstance(act, dict):
                act["__path"] = str(path)
                act["__meta"] = act_meta
                selected_acts.append(act)

        if not selected_acts:
            raise SystemExit("Не знайдено файлів вибраних дій.")

        line_records: list[dict[str, Any]] = []
        word_records: list[dict[str, Any]] = []
        for act in selected_acts:
            act_index = act.get("actIndex") or act.get("__meta", {}).get("actIndex")
            for scene in act.get("scenes", []):
                for line in scene.get("lines", []):
                    line_records.append({"act": act, "scene": scene, "line": line})
                    for word in line.get("words", []):
                        word_records.append({"act": act, "scene": scene, "line": line, "word": word})
        return opera, selected_acts, word_records

    @staticmethod
    def _language_code(opera: dict[str, Any]) -> str:
        speech = (opera.get("speechLang") or "").split("-")[0].lower()
        if speech:
            return speech
        original = (opera.get("languageOriginal") or opera.get("language") or "").strip().lower()
        return LANGUAGE_CODES.get(original, "fr")

    def _cache_dir(self) -> Path:
        return AUTHORING / "cache" / "enrich" / self.opera_id

    def _load_cache(self, name: str) -> dict[str, Any]:
        value = read_json(self._cache_dir() / name, {})
        return value if isinstance(value, dict) else {}

    def _save_cache(self, name: str, value: dict[str, Any]) -> None:
        if self.dry_run:
            return
        write_json(self._cache_dir() / name, value)

    # --------------------------------------------------------------- обробка
    def run(self) -> EnrichmentResult:
        result = EnrichmentResult()
        opera, selected_acts, word_records = self._load()
        lang = self._language_code(opera)
        self.lang = lang
        self.curated = curated_words_for(lang)

        line_records = [
            {"act": act, "scene": scene, "line": line}
            for act in selected_acts
            for scene in act.get("scenes", [])
            for line in scene.get("lines", [])
        ]

        unique: "OrderedDict[str, dict[str, Any]]" = OrderedDict()
        for record in word_records:
            word = record["word"]
            key = surface_key(word.get("text", ""))
            if not key or not has_letters(key):
                continue
            if key not in unique:
                unique[key] = {"count": 0, "examples": [], "text": clean_word(word.get("text", ""))}
            unique[key]["count"] += 1
            if len(unique[key]["examples"]) < 3:
                unique[key]["examples"].append(record["line"].get("id", ""))

        keys = list(unique.keys())
        if self.limit and self.limit > 0:
            keys = sorted(keys, key=lambda k: (-unique[k]["count"], k))[: self.limit]

        lines = [r["line"].get("sourceText", "") for r in line_records]
        if self.line_limit and self.line_limit > 0:
            lines = lines[: self.line_limit]

        self.log(f"Опера: {self.opera_id} ({lang})")
        self.log(f"Дій: {len(selected_acts)} · рядків: {len(line_records)} · слів: {len(word_records)}")
        self.log(f"Унікальних словоформ: {len(unique)} · обрано: {len(keys)}")

        # 1. Морфологія
        morph_cache = self._load_cache("morphology.json")
        analyzer = MorphologyAnalyzer(lang)
        if self.refresh_cache:
            morph_cache = {}
        if not analyzer.available:
            result.warnings.append(f"Морфологічний аналізатор недоступний ({analyzer.error}).")

        known = {k: v for k, v in morph_cache.items() if k in unique}
        need_morph = [k for k in keys if k not in known]
        if need_morph and analyzer.available:
            self.log("Морфологія: аналіз контексту…")
            contextual = analyzer.analyze_lines(lines)
            for key in need_morph:
                surface = (unique.get(key) or {}).get("text") or key
                entry = contextual.get(key) or analyzer.analyze_word(key, surface)
                entry = analyzer.enrich_with_elisions(key, entry)
                known[key] = entry
                morph_cache[key] = entry
            if not self.dry_run:
                self._save_cache("morphology.json", morph_cache)
        elif need_morph:
            for key in need_morph:
                known[key] = {"lemma": key, "pos": "слово", "note": ""}

        # Куровані леми/POS мають перемагати навіть закешовані значення.
        for key in keys:
            if key in known:
                known[key] = analyzer.enrich_with_elisions(key, known[key])

        # 2. IPA
        ipa_cache = self._load_cache("ipa.json")
        if self.refresh_cache:
            ipa_cache = {}
        transcriber = PhoneticTranscriber(lang)
        if not transcriber.available:
            result.warnings.append("espeak-ng не знайдено — IPA буде неповним.")
        need_ipa = [k for k in keys if self.do_words and k not in ipa_cache]
        if need_ipa and transcriber.available:
            self.log(f"IPA: {len(need_ipa)} словоформ…")
            for position, key in enumerate(need_ipa, 1):
                ipa_cache[key] = transcriber.transcribe(key)
                if position % 100 == 0:
                    self.log(f"  … {position}/{len(need_ipa)}")
                    self._save_cache("ipa.json", ipa_cache)
            self._save_cache("ipa.json", ipa_cache)
        if transcriber.errors:
            result.warnings.append(f"espeak-ng: {len(transcriber.errors)} помилок.")

        # 3. Переклад
        translations: dict[str, str] = self._load_cache(f"translations-{lang}-{self.target}.json")
        if self.refresh_cache:
            translations = {}
        if self.do_words:
            for key in keys:
                if key in self.curated:
                    translations[f"word:{key}"] = self.curated[key]
        if self.do_lines and lang != "de":
            for record in line_records:
                text = (record["line"].get("sourceText") or "").strip()
                if text in CURATED_LINES:
                    translations[f"line:{text}"] = CURATED_LINES[text]
        translator: BaseTranslator | None = None
        if self.do_words or self.do_lines:
            try:
                self.log(f"Перекладач: {self.translator_backend} ({lang}→{self.target})…")
                translator = get_translator(
                    self.translator_backend,
                    lang,
                    self.target,
                    self.model,
                    self.device,
                    self.batch_size,
                )
                self.log(f"  Використовую: {translator.name}")
                if translator.name == "none":
                    translator = None
                    self.log("  Переклад вимкнено (--translator none).")
            except TranslatorUnavailable as exc:
                result.warnings.append(str(exc))
                self.log(f"  ! {exc}")

        if translator is not None:
            if self.do_words:
                self._translate_words(keys, translations, translator, result)
            if self.do_lines:
                self._translate_lines(lines, translations, translator, result)
            self._save_cache(f"translations-{lang}-{self.target}.json", translations)

        # 4. Застосування
        if not self.dry_run:
            self._apply(opera, selected_acts, keys, known, ipa_cache, translations, result)

        # 5. Звіт
        self._build_report(opera, selected_acts, keys, unique, known, ipa_cache, translations, result)
        return result

    def _translate_words(
        self,
        keys: list[str],
        translations: dict[str, str],
        translator: BaseTranslator,
        result: EnrichmentResult,
    ) -> None:
        pending = []
        for key in keys:
            cache_key = f"word:{key}"
            if cache_key in translations:
                continue
            if key in self.curated:
                translations[cache_key] = self.curated[key]
                continue
            pending.append(key)

        if not pending:
            return
        self.log(f"Переклад слів: {len(pending)}…")
        for start in range(0, len(pending), 32):
            chunk = pending[start:start + 32]
            try:
                values = translator.translate_many(chunk)
            except Exception as exc:  # noqa: BLE001
                result.warnings.append(f"Переклад слів зупинено: {exc}")
                break
            for key, value in zip(chunk, values):
                value = (value or "").strip()
                if value:
                    translations[f"word:{key}"] = value
            self._save_cache(f"translations-{self.lang}-{self.target}.json", translations)

    def _translate_lines(
        self,
        lines: list[str],
        translations: dict[str, str],
        translator: BaseTranslator,
        result: EnrichmentResult,
    ) -> None:
        pending: list[str] = []
        seen: set[str] = set()
        for text in lines:
            text = (text or "").strip()
            if not text or text in seen:
                continue
            seen.add(text)
            if f"line:{text}" not in translations:
                pending.append(text)
        if not pending:
            return
        self.log(f"Переклад рядків: {len(pending)}…")
        for start in range(0, len(pending), 16):
            chunk = pending[start:start + 16]
            try:
                values = translator.translate_many(chunk)
            except Exception as exc:  # noqa: BLE001
                result.warnings.append(f"Переклад рядків зупинено: {exc}")
                break
            for text, value in zip(chunk, values):
                value = (value or "").strip()
                if value:
                    translations[f"line:{text}"] = value
            self._save_cache(f"translations-{self.lang}-{self.target}.json", translations)
            if (start // 16) % 5 == 0:
                self.log(f"  … {min(start + 16, len(pending))}/{len(pending)}")

    def _apply(
        self,
        opera: dict[str, Any],
        acts: list[dict[str, Any]],
        keys: list[str],
        morph: dict[str, dict[str, str]],
        ipa: dict[str, str],
        translations: dict[str, str],
        result: EnrichmentResult,
    ) -> None:
        key_set = set(keys)
        counts = Counter()

        for act in acts:
            for scene in act.get("scenes", []):
                for line in scene.get("lines", []):
                    if self.do_lines:
                        text = (line.get("sourceText") or "").strip()
                        value = translations.get(f"line:{text}", "")
                        is_curated = self.lang != "de" and text in CURATED_LINES
                        if value and (self.force or is_curated or not (line.get("meaning") or "").strip()):
                            line["meaning"] = value
                            counts["lines"] += 1
                    if not self.do_words:
                        continue
                    for word in line.get("words", []):
                        key = surface_key(word.get("text", ""))
                        if key not in key_set:
                            continue
                        info = morph.get(key, {})
                        ipa_value = ipa.get(key, "")
                        literal = translations.get(f"word:{key}", "")
                        updates = {
                            "ipa": ipa_value,
                            "literal": literal,
                            "base": info.get("lemma", ""),
                            "pos": info.get("pos", ""),
                            "note": info.get("note", ""),
                        }
                        for field, value in updates.items():
                            if not value:
                                continue
                            if field == "literal" and value.lower() == clean_word(word.get("text", "")).lower():
                                continue
                            is_curated = (
                                (field == "literal" and key in self.curated)
                                or (field in ("base", "pos", "note") and key in CURATED_MORPH)
                            )
                            if self.force or is_curated or not str(word.get(field, "")).strip():
                                if word.get(field) != value:
                                    word[field] = value
                                    counts[f"word:{field}"] += 1

        if counts and not self.dry_run:
            paths = [Path(act["__path"]) for act in acts]
            backup = backup_files(paths, ROOT, f"enrich-{self.opera_id}")
            if backup:
                self.log(f"Бекап: {backup.relative_to(ROOT)}")
            for act in acts:
                path = Path(act["__path"])
                clean = {k: v for k, v in act.items() if not k.startswith("__")}
                write_json(path, clean)
                result.changed_files.append(path)
        result.stats.update(counts)

    def _build_report(
        self,
        opera: dict[str, Any],
        acts: list[dict[str, Any]],
        keys: list[str],
        unique: dict[str, dict[str, Any]],
        morph: dict[str, dict[str, str]],
        ipa: dict[str, str],
        translations: dict[str, str],
        result: EnrichmentResult,
    ) -> None:
        lines = [line for act in acts for scene in act.get("scenes", []) for line in scene.get("lines", [])]
        words = [word for line in lines for word in line.get("words", [])]
        words_with_letters = [w for w in words if has_letters(clean_word(w.get("text", "")))]

        missing_ipa = []
        missing_literal = []
        suspicious = []
        generic_pos = []
        for key in keys:
            item = unique.get(key, {})
            ipa_value = ipa.get(key, "")
            literal = translations.get(f"word:{key}", "")
            info = morph.get(key, {})
            record = {
                "word": item.get("text", key),
                "key": key,
                "count": item.get("count", 0),
                "lines": item.get("examples", []),
            }
            if not ipa_value:
                missing_ipa.append(record)
            if not literal:
                missing_literal.append(record)
            elif re.fullmatch(r"[A-Za-zÀ-ÖØ-öø-ÿŒœÆæ'’ -]+", literal.strip()):
                suspicious.append({**record, "literal": literal})
            elif literal.strip().lower() == key.lower():
                suspicious.append({**record, "literal": literal})
            if info.get("pos") in ("", "слово"):
                generic_pos.append({**record, "pos": info.get("pos", "")})

        missing_meaning = [
            {"lineId": line.get("id"), "text": line.get("sourceText", "")}
            for line in lines
            if not (line.get("meaning") or "").strip()
        ]

        stats = {
            "operaId": self.opera_id,
            "generatedAt": datetime.now().isoformat(timespec="seconds"),
            "acts": len(acts),
            "lines": len(lines),
            "words": len(words),
            "wordsWithLetters": len(words_with_letters),
            "uniqueWords": len(unique),
            "selectedUniqueWords": len(keys),
            "lineMeanings": sum(1 for l in lines if (l.get("meaning") or "").strip()),
            "wordsIpa": sum(1 for w in words_with_letters if (w.get("ipa") or "").strip()),
            "wordsLiteral": sum(1 for w in words_with_letters if (w.get("literal") or "").strip()),
            "wordsBase": sum(1 for w in words_with_letters if (w.get("base") or "").strip()),
            "warnings": result.warnings,
            "changedFiles": [str(p.relative_to(ROOT)) for p in result.changed_files],
        }
        issues = {
            "missingIpa": missing_ipa[:500],
            "missingLiteral": missing_literal[:500],
            "suspiciousLiteral": suspicious[:500],
            "genericPos": generic_pos[:500],
            "missingMeaning": missing_meaning[:500],
        }
        payload = {"stats": stats, "issues": issues}
        result.stats = stats
        result.issues = issues

        if not self.dry_run:
            write_json(self.report_json, payload)
            self.report_md.write_text(self._render_markdown(payload), encoding="utf-8")

        self.log("")
        self.log(f"Рядків з перекладом: {stats['lineMeanings']}/{stats['lines']}")
        self.log(f"Слів з IPA: {stats['wordsIpa']}/{stats['wordsWithLetters']}")
        self.log(f"Слів з перекладом: {stats['wordsLiteral']}/{stats['wordsWithLetters']}")
        self.log(f"Слів з лемою: {stats['wordsBase']}/{stats['wordsWithLetters']}")
        if result.warnings:
            self.log("Попередження:")
            for warning in result.warnings:
                self.log(f"  ! {warning}")
        if not self.dry_run:
            self.log(f"Звіт: {self.report_json.relative_to(ROOT)} · {self.report_md.relative_to(ROOT)}")

    @staticmethod
    def _render_markdown(payload: dict[str, Any]) -> str:
        stats = payload["stats"]
        issues = payload["issues"]
        lines = [
            f"# Звіт збагачення: {stats['operaId']}",
            "",
            f"Згенеровано: {stats['generatedAt']}",
            "",
            "## Підсумок",
            "",
            f"- Дій: **{stats['acts']}**",
            f"- Рядків: **{stats['lines']}**, з перекладом: **{stats['lineMeanings']}**",
            f"- Слів: **{stats['words']}**, з літерами: **{stats['wordsWithLetters']}**",
            f"- Унікальних словоформ: **{stats['uniqueWords']}** (оброблено **{stats['selectedUniqueWords']}**)",
            f"- IPA: **{stats['wordsIpa']}** / {stats['wordsWithLetters']}",
            f"- Переклад слів: **{stats['wordsLiteral']}** / {stats['wordsWithLetters']}",
            f"- Лема: **{stats['wordsBase']}** / {stats['wordsWithLetters']}",
            "",
        ]
        if stats.get("warnings"):
            lines.extend(["## Попередження", ""])
            lines.extend(f"- {warning}" for warning in stats["warnings"])
            lines.append("")

        sections = [
            ("Без IPA", issues["missingIpa"], ("word", "count")),
            ("Без перекладу", issues["missingLiteral"], ("word", "count")),
            ("Підозрілий переклад", issues["suspiciousLiteral"], ("word", "literal")),
            ("Загальна частина мови", issues["genericPos"], ("word", "pos")),
        ]
        for title, items, fields in sections:
            lines.extend([f"## {title}: {len(items)}", ""])
            if not items:
                lines.extend(["Немає.", ""])
                continue
            lines.append("| " + " | ".join(fields) + " |")
            lines.append("|" + "|".join("---" for _ in fields) + "|")
            for item in items[:40]:
                cells = []
                for field in fields:
                    value = str(item.get(field, "")).replace("|", "\\|")
                    cells.append(value)
                lines.append("| " + " | ".join(cells) + " |")
            if len(items) > 40:
                lines.append(f"| … | ще {len(items) - 40} |")
            lines.append("")

        lines.extend([f"## Рядки без перекладу: {len(issues['missingMeaning'])}", ""])
        if issues["missingMeaning"]:
            lines.append("| lineId | текст |")
            lines.append("|---|---|")
            for item in issues["missingMeaning"][:40]:
                lines.append(f"| {item['lineId']} | {item['text'][:100]} |")
        else:
            lines.append("Немає.")
        lines.append("")
        return "\n".join(lines)
