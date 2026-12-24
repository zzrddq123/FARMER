import { CODEX_MODEL, CODEX_PROVIDER, type ModelRuntime } from "./codex_runtime.js";

/** The reporting session owns only its read-only evidence tools. */
export async function resolveDefaultCodexModel() {
  return { modelRuntime: {} as ModelRuntime, model: { provider: CODEX_PROVIDER, id: CODEX_MODEL } as any };
}
