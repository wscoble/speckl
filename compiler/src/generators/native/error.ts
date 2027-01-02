/** Fail-closed error for the native target. Never swallowed into a silent skip. */
export class NativeError extends Error {
  readonly spec: string;
  constructor(spec: string, message: string) {
    super(`native target (${spec}): ${message}`);
    this.name = 'NativeError';
    this.spec = spec;
  }
}

export function nativeFail(spec: string, message: string): never {
  throw new NativeError(spec, message);
}
