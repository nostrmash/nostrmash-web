// The Worker wrapper and OpenNext are bundled separately. Only the server
// installs the accessor. The signal itself belongs to one asynchronous render.
export const PUBLIC_RENDER_SIGNAL = Symbol.for("nostrmash.publicRenderSignal");
type Context = typeof globalThis & { [PUBLIC_RENDER_SIGNAL]?: () => AbortSignal | undefined };
export function publicRenderSignal() {
  return (globalThis as Context)[PUBLIC_RENDER_SIGNAL]?.();
}
