// Glicko-2 for one rated Game, as protocol v3.4 "The rating update" states it. MIT licence.
// Values cross the boundary as integers: rating and deviation in hundredths of a point, volatility
// in millionths. Inside, the arithmetic is Glickman's "Example of the Glicko-2 system" (2013), steps
// 2 to 8, with one opponent and one score.

export const START = Object.freeze({ rating: 150000, deviation: 35000, volatility: 60000 });
export const TAU = 0.5;
export const EPSILON = 0.000001;
export const SCALE = 173.7178;

const roundHalfUp = (x) => Math.floor(x + 0.5);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

function g(phi) {
  return 1 / Math.sqrt(1 + (3 * phi * phi) / (Math.PI * Math.PI));
}

/** Step 5: the new volatility, by the Illinois algorithm. */
function newSigma(sigma, phi, v, delta) {
  const a = Math.log(sigma * sigma);
  const f = (x) => {
    const ex = Math.exp(x);
    const d = phi * phi + v + ex;
    return (ex * (delta * delta - phi * phi - v - ex)) / (2 * d * d) - (x - a) / (TAU * TAU);
  };
  let A = a;
  let B;
  if (delta * delta > phi * phi + v) {
    B = Math.log(delta * delta - phi * phi - v);
  } else {
    let k = 1;
    while (f(a - k * TAU) < 0) k++;
    B = a - k * TAU;
  }
  let fA = f(A);
  let fB = f(B);
  while (Math.abs(B - A) > EPSILON) {
    const C = A + ((A - B) * fA) / (fB - fA);
    const fC = f(C);
    if (fC * fB <= 0) {
      A = B;
      fA = fB;
    } else {
      fA = fA / 2;
    }
    B = C;
    fB = fC;
  }
  return Math.exp(A / 2);
}

/**
 * One rating period in points (not the integer units): [player] { rating, deviation, volatility }
 * against [games], each { rating, deviation, score } with score 0, 0.5 or 1. Exported so the check
 * can hold it to Glickman's worked example, which has three Games in one period.
 */
export function period(player, games) {
  const mu = (player.rating - 1500) / SCALE;
  const phi = player.deviation / SCALE;
  let vInv = 0;
  let sum = 0;
  for (const game of games) {
    const gJ = g(game.deviation / SCALE);
    const E = 1 / (1 + Math.exp(-gJ * (mu - (game.rating - 1500) / SCALE)));
    vInv += gJ * gJ * E * (1 - E);
    sum += gJ * (game.score - E);
  }
  const v = 1 / vInv;
  const sigma2 = newSigma(player.volatility, phi, v, v * sum);
  const phiStar = Math.sqrt(phi * phi + sigma2 * sigma2);
  const phi2 = 1 / Math.sqrt(1 / (phiStar * phiStar) + 1 / v);
  return { rating: SCALE * (mu + phi2 * phi2 * sum) + 1500, deviation: SCALE * phi2, volatility: sigma2 };
}

/**
 * The player's values after one Game against [opponent] with [score] (2 a win, 1 a draw, 0 a loss,
 * in half points so the input is an integer). Both sides are { rating, deviation, volatility } in
 * the integer units above. The result is held to the note's ranges: rating 100 to 4000, deviation
 * 30 to 350, volatility at most 0.1.
 */
export function update(player, opponent, score) {
  if (![0, 1, 2].includes(score)) throw new Error(`score must be 0, 1 or 2, not ${score}`);
  const next = period(
    { rating: player.rating / 100, deviation: player.deviation / 100, volatility: player.volatility / 1e6 },
    [{ rating: opponent.rating / 100, deviation: opponent.deviation / 100, score: score / 2 }],
  );
  return {
    rating: clamp(roundHalfUp(next.rating * 100), 10000, 400000),
    deviation: clamp(roundHalfUp(next.deviation * 100), 3000, START.deviation),
    volatility: clamp(roundHalfUp(next.volatility * 1e6), 1, 100000),
  };
}
