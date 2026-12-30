/**
 * Run work under a time limit that always holds, inside the caller's own signal.
 *
 * AbortSignal.any([signal, AbortSignal.timeout(ms)]) does not: nothing keeps the timeout signal alive,
 * so Node can collect it before it fires. A stalled request to a store or to Gemini then never ended,
 * and every later lookup of the same products waited for it.
 */
export function withDeadline<T>(milliseconds: number, outer: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (outer?.aborted) return Promise.reject(outer.reason);
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const stop = (reason: unknown) => {
      controller.abort(reason);
      reject(reason);
    };
    const timer = setTimeout(() => stop(new DOMException(`No answer within ${milliseconds} ms.`, 'TimeoutError')), milliseconds);
    const stopWithCaller = () => stop(outer!.reason);
    outer?.addEventListener('abort', stopWithCaller, { once: true });
    work(controller.signal).then(resolve, reject).finally(() => {
      clearTimeout(timer);
      outer?.removeEventListener('abort', stopWithCaller);
    });
  });
}
