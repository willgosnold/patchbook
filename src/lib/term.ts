const CONTROL = /[\p{Cc}--[\n\t]]/gv;
export const escaped = (text: string): string => text.replace(CONTROL, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

export const say = (text: string): void => void process.stdout.write(escaped(text));
export const warn = (text: string): void => void process.stderr.write(escaped(text));
export const verbatim = (data: string | Uint8Array): void => void process.stdout.write(data);

// A reader that stops early, as `patchbook config | head -1` does, closes the pipe. Bun reports that as an EPIPE error
// event after the write returns, so drop the output nobody reads and let the command finish with its own exit code.
export function endQuietlyOnClosedPipe(): void {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code !== "EPIPE") throw e;
    });
  }
}
