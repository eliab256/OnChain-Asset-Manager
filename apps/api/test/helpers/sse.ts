// A client of the SSE route for the tests (api.md §12): opens the stream with fetch, parses the events as they come,
// and waits for the next one that matches.
import { expect } from "vitest";

export type SseEvent = { event: string; data: Record<string, unknown> };

export type SseClient = {
  status: number;
  headers: Headers;
  /** Every event received so far, in order. */
  events: SseEvent[];
  /** Every comment line received so far (": ping", ": connected"), without the colon. */
  comments: string[];
  /** The first event received, not returned yet, that matches; waits for it up to `timeoutMs`. */
  next: (match: (event: SseEvent) => boolean, timeoutMs?: number) => Promise<SseEvent>;
  /** Resolves when the server ends the stream. */
  ended: Promise<void>;
  close: () => void;
};

/**
 * Opens a stream. A non-200 answer is returned with `status` and no events.
 * @param request The raw request of useApp.
 */
export async function openStream(request: (path: string, init?: RequestInit) => Promise<Response>, path: string, headers: Record<string, string> = {}): Promise<SseClient & { body: string }> {
  const controller = new AbortController();
  const res = await request(path, { headers, signal: controller.signal });
  const events: SseEvent[] = [];
  const comments: string[] = [];
  const waiters = new Set<() => void>();
  if (res.status !== 200 || res.body === null) {
    return { status: res.status, headers: res.headers, events, comments, body: await res.text(), next: () => Promise.reject(new Error("no stream")), ended: Promise.resolve(), close: () => undefined };
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  const ended = (async () => {
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += value;
        let end = buffer.indexOf("\n\n");
        while (end !== -1) {
          const chunk = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          let event = "message";
          let data = "";
          for (const line of chunk.split("\n")) {
            if (line.startsWith(":")) comments.push(line.slice(1).trim());
            else if (line.startsWith("event: ")) event = line.slice(7);
            else if (line.startsWith("data: ")) data += line.slice(6);
          }
          if (data !== "") events.push({ event, data: JSON.parse(data) as Record<string, unknown> });
          for (const wake of waiters) wake();
          end = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // Aborted by close().
    } finally {
      for (const wake of waiters) wake();
    }
  })();
  // Events already returned by next: each is returned once, and one that did not match stays for a later call.
  const used = new Set<number>();
  async function next(match: (event: SseEvent) => boolean, timeoutMs = 5_000): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (let i = 0; i < events.length; i += 1) {
        const event = events[i] as SseEvent;
        if (!used.has(i) && match(event)) {
          used.add(i);
          return event;
        }
      }
      const left = deadline - Date.now();
      expect(left, `no matching event within ${timeoutMs} ms; received ${JSON.stringify(events)}`).toBeGreaterThan(0);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        waiters.add(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      waiters.clear();
    }
  }
  return { status: res.status, headers: res.headers, events, comments, body: "", next, ended, close: () => controller.abort() };
}
