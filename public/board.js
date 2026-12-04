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

/** Draws one piece as the Tool's drawPiece does: the square less PIECE_INSET on every side. */
export function pieceUse(piece, x, y, size = CELL, sprite = "pieces.svg") {
  const inset = size * MARKS.PIECE_INSET;
  return `<use href="${sprite}#${pieceId(piece)}" x="${n(x + inset)}" y="${n(y + inset)}" width="${n(size - 2 * inset)}" height="${n(size - 2 * inset)}"/>`;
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
 * The board for [board] (64 pieces, a1 first) with White at the bottom. [lastMove] ({from, to}) gets
 * the last-move shade and corner marks, [selected] the selection border, [check] the check ring. No
 * coordinate is drawn on a square carrying one of those marks (K1). [sprite] is the URL of pieces.svg.
 */
export function boardSvg({ board, lastMove = null, selected = -1, check = -1, sprite = "pieces.svg", label = "" }) {
  const marked = new Set(lastMove && lastMove.from >= 0 ? [lastMove.from, lastMove.to] : []);
  const quiet = new Set([...marked, selected, check]);
  const squares = [], coords = [], pieces = [], marks = [];
  const size = CELL * MARKS.COORDINATE_SIZE, inset = CELL * MARKS.COORDINATE_INSET;
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const sq = (7 - row) * 8 + col;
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
      if (board[sq]) pieces.push(pieceUse(board[sq], x, y, CELL, sprite));
    }
  }
  const topLeft = (sq) => [(sq % 8) * CELL, (7 - Math.floor(sq / 8)) * CELL];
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
