import type { HostBridge } from "./bridge";

export async function inspectEndpoint(bridge: HostBridge, baseUrl: string, requested: string | undefined,
  window: number, signal: AbortSignal) {
  const response = await bridge.fetch(baseUrl.replace(/\/+$/, "") + "/models", { method: "GET", signal });
  if (!response.ok) throw Error("HTTP " + response.status);
  const json = await response.json();
  if (!Array.isArray(json?.data)) throw Error("Invalid /models response");
  const entries = json.data.filter((row: any) => typeof row?.id === "string" && row.id.trim());
  const model = requested ? entries.find((r:any) => r.id === requested) : entries[0];
  const max = Number(model?.meta?.n_ctx_train ?? model?.context_length ?? model?.max_model_len);
  const tools = model?.supports_tools ?? model?.capabilities?.tools;
  return {
    ids: entries.slice(0,8).map((row:any) => row.id as string) as string[],
    found: !!model, id: model?.id as string | undefined,
    tools: tools === true ? "yes" : tools === false ? "no" : "unknown",
    context: Number.isFinite(max) && max > 0 ? max : undefined,
    oversized: !!max && max > 0 && window > max,
  };
}
