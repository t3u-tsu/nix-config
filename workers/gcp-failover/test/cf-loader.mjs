const SHIM_URL = new URL("./cf-shim.mjs", import.meta.url).href;

export async function resolve(specifier, context, next) {
  if (specifier === "cloudflare:workers") {
    return { url: SHIM_URL, shortCircuit: true, format: "module" };
  }
  return next(specifier, context);
}
