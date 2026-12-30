// The only place src/ touches the host runtime: env access without Node imports or typings.
type Proc = { env: Record<string, string | undefined>; argv: string[] };
const proc = (globalThis as unknown as { process?: Proc }).process;

export function getEnv(): Record<string, string | undefined> {
  return proc?.env ?? {};
}
