export const QUOTE_MIN_WORDS = 3;
const QUOTE_MAX = 600;

function simplified(text: string) {
  let plain = "";
  const positions: number[] = [];
  let gap = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (/['’]/.test(character)) continue;
    if (!/[\p{L}\p{N}]/u.test(character)) {
      gap = plain.length > 0;
      continue;
    }
    if (gap) {
      plain += " ";
      positions.push(index);
      gap = false;
    }
    for (const lower of character.toLowerCase()) {
      plain += lower;
      positions.push(index);
    }
  }
  return { plain, positions };
}

export function quoteRange(text: string, quote: string, minWords = QUOTE_MIN_WORDS) {
  const wanted = simplified(quote).plain;
  if (!wanted || wanted.split(" ").length < minWords) return null;
  const { plain, positions } = simplified(text);
  const at = ` ${plain} `.indexOf(` ${wanted} `);
  return at < 0 ? null : { start: positions[at], end: positions[at + wanted.length - 1] + 1 };
}

export function findQuote(text: string, quote: string) {
  const range = quoteRange(text, quote);
  if (!range) return null;
  const found = text.slice(range.start, range.end).replace(/\s+/g, " ");
  return found.length > QUOTE_MAX ? null : found;
}
