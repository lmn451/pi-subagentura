import { execFile } from "node:child_process";
import { addAbortListener } from "node:events";

interface ProbeCommandOptions {
  timeout: number;
  maxBuffer: number;
  env?: NodeJS.ProcessEnv;
  killSignal?: "SIGKILL";
  input?: string;
}

export function execMuxProbeAsync(
  command: string,
  args: string[],
  options: ProbeCommandOptions,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const { input, ...execOptions } = options;
    let subscription: ReturnType<typeof addAbortListener> | undefined;
    let inputError: Error | undefined;
    let finished = false;
    const child = execFile(
      command,
      args,
      {
        ...execOptions,
        encoding: "utf8",
        shell: false,
        ...(signal ? { killSignal: "SIGKILL" } : {}),
      },
      (error, output) => {
        finished = true;
        subscription?.[Symbol.dispose]();
        if (error ?? inputError) reject(error ?? inputError);
        else resolve(output);
      },
    );
    if (signal && !finished) {
      // execFile uses killSignal for its timer, not for its spawn's abort.
      subscription = addAbortListener(signal, () => {
        subscription?.[Symbol.dispose]();
        try {
          child.kill("SIGKILL");
        } catch {
          // The child may have exited just before retirement.
        }
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        reject(signal.reason);
      });
    }
    if (input === undefined) child?.stdin?.end();
    else {
      child.stdin?.on("error", (error) => {
        inputError = error;
      });
      child.stdin?.end(input);
    }
  });
}
