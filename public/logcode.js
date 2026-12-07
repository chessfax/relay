// Log codes (decision log PV39, protocol/protocol.md, the Public Log): three words from the EFF short word
// list 1 that name a log entry, read from the first 40 bits of its `game` hash. A presentation of
// `game`, not a field of the log. The phone shows the same three words on a finished online Game.

/** The word list's file next to this page, byte for byte the EFF's, and its SHA-256. */
export const WORDLIST_FILE = "eff_short_wordlist_1.txt";
export const WORDLIST_SHA256 = "8f5ca830b8bffb6fe39c9736c024a00a6a6411adb3f83a9be8bfeeb6e067ae69";
export const SPACE = 1296 ** 3;

/** The words of the list's text, in order: line i+1's second field is word i. */
export function parseWordList(text) {
  const words = text.split("\n").filter(Boolean).map((line) => line.split("\t")[1]);
  if (words.length !== 1296 || words.some((w) => !w)) throw new Error("the word list does not have 1,296 words");
  return words;
}

/** The number a Log code stands for: the first 10 hex characters of `game`, mod 1296^3. */
export const codeNumber = (game) => parseInt(game.slice(0, 10), 16) % SPACE;

/** The three word indexes of a number below 1296^3. */
export const digits = (n) => [Math.floor(n / 1296 ** 2), Math.floor(n / 1296) % 1296, n % 1296];

/** The Log code of an entry's `game` hash, as the phone shows it: "ebay paper spout". */
export const logCode = (game, words) => digits(codeNumber(game)).map((i) => words[i]).join(" ");

/**
 * What someone typed, read as a Log code: lowercase, any run of spaces or punctuation is one
 * separator. One word in the list has a hyphen ("yo-yo"), so two pieces that join into a listed word
 * with a hyphen count as that word. Returns {words, n} for three listed words, else {words, n: null,
 * unknown} with the pieces that are not in the list.
 */
export function readCode(text, words) {
  const index = new Map(words.map((w, i) => [w, i]));
  const pieces = text.toLowerCase().split(/[\s\p{P}\p{S}]+/u).filter(Boolean);
  const read = [];
  for (let i = 0; i < pieces.length; i++) {
    const joined = i + 1 < pieces.length ? `${pieces[i]}-${pieces[i + 1]}` : null;
    if (joined && index.has(joined) && !index.has(pieces[i])) read.push(pieces[i++] + "-" + pieces[i]);
    else read.push(pieces[i]);
  }
  const unknown = read.filter((w) => !index.has(w));
  if (read.length !== 3 || unknown.length) return { words: read, n: null, unknown };
  const [a, b, c] = read.map((w) => index.get(w));
  return { words: read, n: a * 1296 ** 2 + b * 1296 + c, unknown };
}

/**
 * What someone has typed so far, read as the start of a Log code, so the page can list Games while
 * the code is half typed ("tint" lists every Game whose code starts with "tint"). Reads like
 * [readCode]; the last piece is the start of a word ("ti") until a separator follows it, and "yo"
 * stays open after one, waiting for the rest of "yo-yo". Returns {words, unknown,
 * test}: [test] takes a code's three words and says whether they start this way, and is null when a
 * piece fits no listed word, there are more than three, or there are none.
 */
export function readCodeStart(text, words) {
  let { words: read } = readCode(text, words);
  const listed = new Set(words);
  const ended = /[\s\p{P}\p{S}]$/u.test(text);
  // "yo-y" and "yo y" are "yo-yo" half typed, not the unlisted word "yo" and another word.
  const n = read.length;
  if (!ended && n >= 2 && read[n - 2] === "yo" && "yo".startsWith(read[n - 1])) read = [...read.slice(0, -2), `yo-${read[n - 1]}`];
  const last = read[read.length - 1];
  // A separator ends the last word, except after "yo", the first half of the listed "yo-yo".
  const open = read.length > 0 && (!ended || (!listed.has(last) && words.some((w) => w.startsWith(`${last}-`))));
  const whole = open ? read.slice(0, -1) : read;
  const part = open ? read[read.length - 1] : null;
  const unknown = whole.filter((w) => !listed.has(w));
  if (part !== null && !words.some((w) => w.startsWith(part))) unknown.push(part);
  // Nothing typed but separators ("-", "?") is no start at all.
  const test = read.length === 0 || read.length > 3 || unknown.length ? null : (code) => whole.every((w, i) => code[i] === w) && (part === null || code[whole.length].startsWith(part));
  return { words: read, unknown, test };
}

/** The words of the list that start with [prefix], at most [limit] of them. */
export function suggest(prefix, words, limit = 8) {
  if (!prefix) return [];
  const p = prefix.toLowerCase();
  return words.filter((w) => w.startsWith(p) && w !== p).slice(0, limit);
}
