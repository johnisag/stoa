import {
  getProviderDefinition,
  isValidProviderId,
  type ProviderId,
} from "@/lib/providers/registry";

export type FleetUnattendedProviderId = Exclude<ProviderId, "shell">;

/**
 * Fleet sessions must be able to run without waiting in a provider TUI for
 * permission prompts, on the exact model Fleet persisted for them. The provider
 * registry's verified auto-approve flag and launch model flag are the capability
 * boundary for that contract.
 *
 * A provider can remain fully available to interactive Stoa sessions while it
 * is excluded here. In particular, Kilo's bare TUI has no verified unattended
 * mode; its `--auto` flag belongs to a different `kilo run` command surface.
 * OpenCode's main TUI has `--auto` but no model flag (it picks the model
 * in-session), so Fleet couldn't launch the model it recorded.
 */
export function isFleetUnattendedProvider(
  provider: string
): provider is FleetUnattendedProviderId {
  if (!isValidProviderId(provider) || provider === "shell") return false;
  const def = getProviderDefinition(provider);
  const hasFlag = (flag: string | undefined) =>
    typeof flag === "string" && flag.trim().length > 0;
  return hasFlag(def.autoApproveFlag) && hasFlag(def.modelFlag);
}

/** Input-order-stable, duplicate-free Fleet provider filtering. */
export function filterFleetUnattendedProviders(
  providers: readonly ProviderId[]
): FleetUnattendedProviderId[] {
  return [...new Set(providers)].filter(isFleetUnattendedProvider);
}
