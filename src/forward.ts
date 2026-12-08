// The two headers the Worker uses to tell a Game's Durable Object about a live socket it forwards
// ("The live socket (v3)"). Only the Worker sets them, so it first deletes any a client sent.

export const MAJOR_HEADER = "X-Relay-Major";
export const SEAT_HASH_HEADER = "X-Relay-Seat-Hash";

/** [request] without the internal headers: run on every request, every path and every major. */
export function scrubInternal(request: Request): Request {
  if (!request.headers.has(MAJOR_HEADER) && !request.headers.has(SEAT_HASH_HEADER)) return request;
  const headers = new Headers(request.headers);
  headers.delete(MAJOR_HEADER);
  headers.delete(SEAT_HASH_HEADER);
  return new Request(request, { headers });
}
