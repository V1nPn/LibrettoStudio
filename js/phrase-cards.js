/**
 * Групування рядків лібрето в логічні фрази-картки.
 *
 * Джерельні рядки — це рядки HTML, а не висловлювання. Межі фрази визначаємо
 * за ознаками: зміна спікера/номера/секції, ремарка, кінцева пунктуація.
 * Адреса рядка (line.id) і слова (lineId, wordIndex) лишаються незмінними —
 * змінюється лише те, в яку картку рядок рендериться.
 */
const PHRASE_KEY_FIELDS = ['pieceId', 'section', 'speakerLabel'];

function phraseKey(line) {
  return PHRASE_KEY_FIELDS.map(field => line[field] || '').join('\u0001')
    + '\u0001' + (line.roles || []).join('|');
}

// Крапки (пауза) не є кінцем фрази; крапка/!/? — є.
function endsPhrase(line) {
  const text = String(line.sourceText || '').trim().replace(/["'»”’)\]]+$/, '');
  if (/\.{3,}$/.test(text)) return false;
  return /[.!?]$/.test(text);
}

export function lineStartsPhrase(prev, curr) {
  if (!prev) return true;
  if (curr.isSectionStart || curr.isTempo || String(curr.stageDirection || '').trim()) return true;
  if (phraseKey(prev) !== phraseKey(curr)) return true;
  return endsPhrase(prev);
}

/**Зібрати сусідні рядки в одну фразу (максимум 6 рядків). */
export function collectPhraseItems(items, start, getLine = item => item.line, canGroup = item => item.type === 'line' && !item.isHiddenRevealed) {
  const phrase = [items[start]];
  const maxLines = 6;
  while (start + phrase.length < items.length && phrase.length < maxLines) {
    const next = items[start + phrase.length];
    if (!canGroup(next)) break;
    const line = getLine(next);
    if (!line) break;
    const prev = getLine(phrase[phrase.length - 1]);
    if (lineStartsPhrase(prev, line)) break;
    phrase.push(next);
  }
  return phrase;
}
