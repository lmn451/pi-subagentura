/** Unwrap server-side guards for legacy tmux command-only fixtures. */
export function unwrapTmuxLaunchCommand(args: string[]): string[] {
  if (args[0] === "start-server") return unwrapTmuxLaunchCommand(args.slice(2));
  if (args[0] !== "if-shell") return args;
  const command = args[3];
  if (!command) throw new Error("Missing guarded tmux command");
  const escapedQuote = /'\\''/g;
  return [...command.replace(escapedQuote, "\0").matchAll(/'([^']*)'/g)].map(
    ([, value]) => value!.replace(/\0/g, "'"),
  );
}

export function tmuxLaunchReply(
  args: string[],
  output: string,
  server: string,
): string {
  if (
    !args.includes(
      "#{pane_id}\t#{pid}\t#{start_time}\t#{session_id}\t#{socket_path}\t#{session_name}",
    )
  )
    return output;
  return `${output.trim()}\t123\t456\t$0\t${server}\tsess\n`;
}
