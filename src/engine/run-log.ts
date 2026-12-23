import { AsyncLocalStorage } from 'node:async_hooks';

export type LogSink = (context: string, message: string) => void;
const logging = new AsyncLocalStorage<LogSink>();
let commandCount = 0;

export function withLogSink<T>(sink: LogSink, run: () => T): T {
  return logging.run(sink, run);
}

export function logEvent(context: string, message: string): void {
  logging.getStore()?.(context, message);
}

export function logError(context: string, error: unknown): void {
  logEvent(context, error instanceof Error ? error.stack ?? error.message : String(error));
}

export function logSvnCommand(args: string[]): string {
  const context = `svnmerge #${++commandCount} ${args[0]}`;
  logEvent(context, `开始 svn ${JSON.stringify(args)}`);
  return context;
}
