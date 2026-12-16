// Static config/constants
export const FALLBACK_CATALOG = {
  schemaVersion: "3.2.0",
  operas: [
    {
      id: "mozart-figaro",
      titleUk: "Весілля Фігаро",
      titleOriginal: "Le nozze di Figaro",
      catalogNumber: "KV 492",
      composer: "В. А. Моцарт",
      composerOriginal: "Wolfgang Amadeus Mozart",
      language: "Італійська",
      languageOriginal: "Italiano",
      speechLang: "it-IT",
      audioLang: "it",
      roles: [
        { id: "conte", name: "Il Conte di Almaviva", nameUk: "Граф Альмавіва", voice: "Баритон / Бас", voiceOriginal: "baritono / basso" },
        { id: "contessa", name: "La Contessa di Almaviva", nameUk: "Графиня Альмавіва", voice: "Сопрано", voiceOriginal: "soprano" },
        { id: "susanna", name: "Susanna", nameUk: "Сюзанна", voice: "Сопрано", voiceOriginal: "soprano" },
        { id: "figaro", name: "Figaro", nameUk: "Фігаро", voice: "Бас / Баритон", voiceOriginal: "basso / baritono" }
      ],
      acts: [
        { actIndex: 1, actTitle: "Дія I", actTitleOriginal: "Atto I", file: "./data/mozart-figaro/act1.json", scenes: [] },
        { actIndex: 2, actTitle: "Дія II", actTitleOriginal: "Atto II", file: "./data/mozart-figaro/act2.json", scenes: [] },
        { actIndex: 3, actTitle: "Дія III", actTitleOriginal: "Atto III", file: "./data/mozart-figaro/act3.json", scenes: [] },
        { actIndex: 4, actTitle: "Дія IV", actTitleOriginal: "Atto IV", file: "./data/mozart-figaro/act4.json", scenes: [] }
      ]
    }
  ]
};

/**
 * =========================================================================
 * 2. СТАН ДОДАТКА ТА ЛІНИВЕ ЗАВАНТАЖЕННЯ ДІЙ (CACHE)
 * =========================================================================
 */
export const STORAGE_KEY = 'libretto_studio_progress_v3';
export const UI_STATE_KEY = 'libretto_studio_ui_state_v4';
export const CHAMBER_STATE_KEY = 'libretto_studio_chamber_state_v1';
export const DESKTOP_BREAKPOINT = 960;

// Камерний вокал: окремий розділ каталогу, не змішується з операми.
export const CHAMBER_TYPES = [
  { id: 'cycle', label: 'Вокальний цикл', short: 'Цикл', one: 'номер', few: 'номери', many: 'номерів' },
  { id: 'romance', label: 'Романс', short: 'Романс', one: 'номер', few: 'номери', many: 'номерів' },
  { id: 'aria', label: 'Арія', short: 'Арія', one: 'номер', few: 'номери', many: 'номерів' },
  { id: 'scenic-cantata', label: 'Сценічна кантата', short: 'Кантата', one: 'номер', few: 'номери', many: 'номерів' }
];

export const THEMES = [
  { id: 'paper', label: 'Папір', metaColor: '#FAF9F6' },
  { id: 'light', label: 'Аркуш', metaColor: '#F7F9FB' },
  { id: 'dark', label: 'Темна сцена', metaColor: '#14171C' }
];

/**
 * Арії, які можна прослухати повністю (озвучення одним блоком).
 * startText/endText звіряються без діакритики та регістру.
 */
export const ARIA_CUES = [
  {
    id: 'faust-valentin-avant-de-quitter',
    operaId: 'gounod-faust',
    role: 'valentin',
    title: 'Avant de quitter ces lieux',
    label: 'Арія Валентина',
    startText: 'Avant de quitter ces lieux',
    endText: 'Protège Marguerite, Roi des cieux'
  }
];

export const AUDIO_MANIFEST_URL = './data/audio/manifest.json';
