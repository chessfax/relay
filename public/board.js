// The Tool's board, drawn as SVG. Every value here is the Tool's: the shades from
// tool/src/main/kotlin/com/yarosz/chess/board/Shades.kt (`Shades`), the sizes from the same file
// (`Marks`, as fractions of a square), the drawing order and coordinate rules from PositionView.kt.
// One square is 45 units, the pieces' own viewport, so a piece needs no scaling.

import { squareName } from "./chess.js";

export const SHADES = {
  LIGHT_SQUARE: 0xd8,
  DARK_SQUARE: 0x8c,
  LAST_MOVE: 0xb2,
  MARKER: 0x1e,
  COORDINATE_ON_LIGHT: 0x5a,
  COORDINATE_ON_DARK: 0xf0,
  CAPTURED_BLACK_BODY: 0x96,
};

// The Material Lead's text: the Tool draws it in light-sdk's dark theme contentSecondary, not a Shades value.
export const LEAD_SHADE = 0xbb;

export const MARKS = {
  CHECK_RING_RADIUS: 0.4,
  CHECK_RING_STROKE: 0.11,
  SELECTION_BORDER: 0.11,
  CORNER_LENGTH: 0.28,
  CORNER_STROKE: 0.08,
  COORDINATE_SIZE: 0.26,
  COORDINATE_INSET: 0.05,
  PIECE_INSET: 0.03,
};

export const CELL = 45;
export const PIECE_SET = "geometric";

export const gray = (level) => "#" + level.toString(16).padStart(2, "0").repeat(3);
const n = (v) => Number(v.toFixed(3));

/** The sprite id of [piece] ("K", "p", ...) in pieces.svg. */
export const pieceId = (piece) => `${PIECE_SET}-${piece === piece.toUpperCase() ? "w" : "b"}${piece.toUpperCase()}`;

/** Draws one piece as the Tool's drawPiece does: the square less PIECE_INSET on every side; [sq] names its square. */
export function pieceUse(piece, x, y, size = CELL, sprite = "pieces.svg", sq = -1) {
  const inset = size * MARKS.PIECE_INSET;
  return `<use href="${sprite}#${pieceId(piece)}"${sq >= 0 ? ` data-sq="${sq}"` : ""} x="${n(x + inset)}" y="${n(y + inset)}" width="${n(size - 2 * inset)}" height="${n(size - 2 * inset)}"/>`;
}

/**
 * Safari revalidates an external sprite for every new <use> (pieces.svg is served max-age=0,
 * must-revalidate) and paints the pieces empty until the answer comes: every piece blinks out while
 * stepping fast. This fetches [url] once and puts its symbols in a hidden element in the page, which
 * is never fetched again. Only if they arrived, it calls [onReady] (from then on draw with sprite "")
 * and re-points the pieces already drawn under [roots] at the page's own symbols.
 */
export function spriteInPage(url, roots, onReady) {
  return fetch(url)
    .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
    .then((text) => {
      const holder = document.createElement("div");
      holder.hidden = true;
      holder.innerHTML = text;
      if (!holder.querySelector("symbol")) return;
      document.body.append(holder);
      onReady();
      for (const root of roots) for (const u of root.querySelectorAll("use")) u.setAttribute("href", u.getAttribute("href").replace(/^[^#]*/, ""));
    })
    .catch(() => {});
}

/** Four L-shaped corner marks inside a last-move square, as PositionView.drawCorners. */
function corners(x0, y0) {
  const w = CELL * MARKS.CORNER_STROKE, l = CELL * MARKS.CORNER_LENGTH;
  const out = [];
  for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
    out.push(`<rect x="${n(x0 + x * (CELL - w))}" y="${n(y0 + y * (CELL - l))}" width="${n(w)}" height="${n(l)}"/>`);
    out.push(`<rect x="${n(x0 + x * (CELL - l))}" y="${n(y0 + y * (CELL - w))}" width="${n(l)}" height="${n(w)}"/>`);
  }
  return `<g fill="${gray(SHADES.MARKER)}">${out.join("")}</g>`;
}

/**
 * The board for [board] (64 pieces, a1 first) with White at the bottom, or Black with [flip]. [lastMove] ({from, to}) gets
 * the last-move shade and corner marks, [selected] the selection border, [check] the check ring. No
 * coordinate is drawn on a square carrying one of those marks (K1). [sprite] is the URL of pieces.svg.
 */
export function boardSvg({ board, lastMove = null, selected = -1, check = -1, sprite = "pieces.svg", label = "", flip = false }) {
  const marked = new Set(lastMove && lastMove.from >= 0 ? [lastMove.from, lastMove.to] : []);
  const quiet = new Set([...marked, selected, check]);
  const squares = [], coords = [], pieces = [], marks = [];
  const size = CELL * MARKS.COORDINATE_SIZE, inset = CELL * MARKS.COORDINATE_INSET;
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const sq = flip ? row * 8 + (7 - col) : (7 - row) * 8 + col;
      const x = col * CELL, y = row * CELL;
      const light = (col + row) % 2 === 0;
      const shade = marked.has(sq) ? SHADES.LAST_MOVE : light ? SHADES.LIGHT_SQUARE : SHADES.DARK_SQUARE;
      squares.push(`<rect x="${x}" y="${y}" width="${CELL}" height="${CELL}" fill="${gray(shade)}"/>`);
      if (marked.has(sq)) squares.push(corners(x, y));
      if (!quiet.has(sq)) {
        const fill = gray(light ? SHADES.COORDINATE_ON_LIGHT : SHADES.COORDINATE_ON_DARK);
        if (col === 0) coords.push(`<text x="${n(x + inset)}" y="${n(y + size * 0.92)}" fill="${fill}">${squareName(sq)[1]}</text>`);
        if (row === 7) coords.push(`<text x="${n(x + CELL - inset)}" y="${n(y + CELL - size * 0.2)}" fill="${fill}" text-anchor="end">${squareName(sq)[0]}</text>`);
      }
      if (board[sq]) pieces.push(pieceUse(board[sq], x, y, CELL, sprite, sq));
    }
  }
  const topLeft = (sq) => (flip ? [(7 - (sq % 8)) * CELL, Math.floor(sq / 8) * CELL] : [(sq % 8) * CELL, (7 - Math.floor(sq / 8)) * CELL]);
  if (check >= 0) {
    const [x, y] = topLeft(check);
    marks.push(`<circle cx="${n(x + CELL / 2)}" cy="${n(y + CELL / 2)}" r="${n(CELL * MARKS.CHECK_RING_RADIUS)}" fill="none" stroke="${gray(SHADES.MARKER)}" stroke-width="${n(CELL * MARKS.CHECK_RING_STROKE)}"/>`);
  }
  if (selected >= 0) {
    const [x, y] = topLeft(selected);
    const half = (CELL * MARKS.SELECTION_BORDER) / 2;
    marks.push(`<rect x="${n(x + half)}" y="${n(y + half)}" width="${n(CELL - 2 * half)}" height="${n(CELL - 2 * half)}" fill="none" stroke="${gray(SHADES.MARKER)}" stroke-width="${n(CELL * MARKS.SELECTION_BORDER)}"/>`);
  }
  return (
    `<svg class="board" viewBox="0 0 ${8 * CELL} ${8 * CELL}" role="img" aria-label="${label}">` +
    squares.join("") +
    `<g class="coords" font-size="${n(size)}" font-weight="500">${coords.join("")}</g>` +
    marks.join("") +
    pieces.join("") +
    "</svg>"
  );
}

/* ---------- Captured Pieces under the board, as the Tool's CapturedRow (DESIGN.md P3, E13, J1). ---------- */

const KINDS = ["p", "n", "b", "r", "q"];
const KIND_NAMES = { p: ["pawn", "pawns"], n: ["knight", "knights"], b: ["bishop", "bishops"], r: ["rook", "rooks"], q: ["queen", "queens"] };
const COUNT_WORDS = ["", "a", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/** The row's label: "Captured by White: two pawns, a queen. Captured by Black: a knight. White is ahead by 8." */
export function capturedLabel({ white, black, lead }) {
  const side = (name, counts) => {
    const parts = KINDS.filter((k) => counts[k]).map((k) => `${COUNT_WORDS[counts[k]] ?? counts[k]} ${KIND_NAMES[k][counts[k] === 1 ? 0 : 1]}`);
    return parts.length ? `Captured by ${name}: ${parts.join(", ")}. ` : "";
  };
  const ahead = lead ? `${lead > 0 ? "White" : "Black"} is ahead by ${Math.abs(lead)}.` : "Material is even.";
  return side("White", white) + side("Black", black) + ahead;
}

// The Tool's row is 312 dp wide under a 312 dp board, its drawings 15 dp, fanned 5 dp within a kind
// and 14.5 dp between kinds; here the same proportions at the page's board width.
const ROW_SCALE = (8 * CELL) / 312;
const DRAWING = 15 * ROW_SCALE, FAN = 5 * ROW_SCALE, NEXT_KIND = 14.5 * ROW_SCALE;

/**
 * The Captured Pieces row for [captured] (log.js capturedPieces), as wide as the board: White's
 * captures from the right edge inwards, queen to pawn reading left to right, Black's from the left
 * edge, pawn to queen; the Material Lead just inside the leading Side's end. A captured black piece
 * is the white drawing with a gray body (the sprite's captured-b ids). Always the same height, so
 * nothing moves when the first piece is taken.
 */
export function capturedSvg(captured, sprite = "pieces.svg") {
  const width = 8 * CELL;
  const uses = [];
  /** Draws one Side's end, outer piece first so an inner one lies over it; returns its inner edge's distance from the edge. */
  const end = (counts, fromRight, id) => {
    let at = -NEXT_KIND, inner = 0;
    for (const k of KINDS) {
      if (!counts[k]) continue;
      at += NEXT_KIND - FAN;
      for (let i = 0; i < counts[k]; i++) {
        at += FAN;
        const x = fromRight ? width - DRAWING - at : at;
        uses.push(`<use href="${sprite}#${id(k)}" x="${n(x)}" y="0" width="${n(DRAWING)}" height="${n(DRAWING)}"/>`);
      }
      inner = at + DRAWING;
    }
    return inner;
  };
  const right = end(captured.white, true, (k) => `${PIECE_SET}-captured-b${k.toUpperCase()}`);
  const left = end(captured.black, false, (k) => `${PIECE_SET}-w${k.toUpperCase()}`);
  const size = DRAWING * 0.72, gap = 3 * ROW_SCALE;
  const lead = captured.lead
    ? `<text x="${n(captured.lead > 0 ? width - right - gap : left + gap)}" y="${n(DRAWING * 0.74)}" font-size="${n(size)}" fill="${gray(LEAD_SHADE)}" text-anchor="${captured.lead > 0 ? "end" : "start"}">+${Math.abs(captured.lead)}</text>`
    : "";
  return `<svg class="captured" viewBox="0 0 ${width} ${n(DRAWING)}" role="img" aria-label="${capturedLabel(captured)}">${uses.join("")}${lead}</svg>`;
}
