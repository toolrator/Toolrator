// Searches come before vector-making.
//
// The local embedder runs every ONNX pass on the main thread (onnxruntime-node
// runs a session synchronously), so while documents are being embedded each
// step of a search waits for the pass in front of it. A search needs several
// steps; with multi-second passes it took 26-57 s during indexing and the
// website gave up after 8 s (prod, 2026-12-07).
//
// A search marks itself here while it runs. Document embedding calls
// yieldToSearches() before each pass and waits while any search is running,
// up to maxPauseMs per pass, so indexing still moves under constant search
// traffic. Query embedding never waits.

let running = 0;
const waiting = new Set<() => void>();

/** Marks one search as running. Call the returned function when it ends (calling it twice is harmless). */
export function searchStarted(): () => void {
  running++;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    running--;
    if (running === 0) for (const wake of [...waiting]) wake();
  };
}

/** Number of searches running right now. */
export function searchesRunning(): number {
  return running;
}

/**
 * Lets pending work run, then waits while a search is running: until the
 * last one ends, or maxPauseMs at most.
 */
export async function yieldToSearches(maxPauseMs: number): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  if (running === 0 || !(maxPauseMs > 0)) return;
  await new Promise<void>((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      waiting.delete(wake);
      resolve();
    };
    const timer = setTimeout(wake, maxPauseMs);
    waiting.add(wake);
  });
}
