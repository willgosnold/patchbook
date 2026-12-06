const CONTROL = /[\p{Cc}--[\n\t]]/gv;
export const escaped = (text: string): string => text.replace(CONTROL, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

let held: (() => void)[] | null = null;

const put = (stream: NodeJS.WriteStream, data: string | Uint8Array): void => {
  if (held) held.push(() => stream.write(data));
  else stream.write(data);
};

export const say = (text: string): void => put(process.stdout, escaped(text));
export const warn = (text: string): void => put(process.stderr, escaped(text));
export const verbatim = (data: string | Uint8Array): void => put(process.stdout, data);

/** Print what `run` prints only once it returns, in the same order, so a step that a failure undoes never says it happened. */
export async function printOnSuccess<T>(run: () => Promise<T>): Promise<T> {
  held = [];
  try {
    const result = await run();
    const lines = held;
    held = null;
    for (const line of lines) line();
    return result;
  } finally {
    held = null;
  }
}

// A reader that stops early, as `patchbook config | head -1` does, closes the pipe. Bun reports that as an EPIPE error
// event after the write returns, so drop the output nobody reads and let the command finish with its own exit code.
export function endQuietlyOnClosedPipe(): void {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code !== "EPIPE") throw e;
    });
  }
}
