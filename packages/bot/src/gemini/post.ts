import http from "node:http";
import https from "node:https";

/**
 * One request over node's own HTTP client, given back as a Response once its whole answer
 * has come. It takes what `fetch` takes, as far as a POST of JSON needs it.
 *
 * It is here because of a clock that is not ours: node's fetch gives a request up when its
 * answer has not begun within five minutes, whatever time the caller allowed. Gemini answers
 * a request for content in one piece, and a designer that writes for longer than five
 * minutes has sent nothing until then. Node's own client waits as long as it is let: the
 * only clock here is the signal the caller gave.
 */
export const post: typeof fetch = (input, init = {}) =>
  new Promise<Response>((resolve, reject) => {
    const signal = init.signal ?? undefined;
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("the request was called off"));
      return;
    }
    const url = new URL(input instanceof Request ? input.url : String(input));
    const request = (url.protocol === "http:" ? http : https).request(
      url,
      {
        method: init.method ?? "GET",
        headers: Object.fromEntries(new Headers(init.headers).entries()),
        ...(signal === undefined ? {} : { signal }),
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          const headers = new Headers();
          for (const [name, value] of Object.entries(response.headers)) {
            if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
          }
          const status = response.statusCode ?? 502;
          // A Response of these statuses may hold no body.
          const empty = status === 204 || status === 205 || status === 304;
          try {
            resolve(new Response(empty ? null : Buffer.concat(chunks), { status, headers }));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on("error", reject);
    request.end(typeof init.body === "string" ? init.body : undefined);
  });
