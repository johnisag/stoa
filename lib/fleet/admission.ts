export const FLEET_MAX_TOTAL_WORKERS = 40;
export const FLEET_DEFAULT_PARALLEL_WORKERS = 6;
export const FLEET_PARALLEL_WORKERS_WARNING_THRESHOLD = 12;
export const FLEET_WORKER_RESERVATION_USD = 0.25;

export function providerConcurrencyCap(
  provider: string,
  configured: Readonly<Record<string, number>> = {}
): number {
  const normalized = provider.trim().toLowerCase();
  const override = configured[normalized];
  if (Number.isSafeInteger(override) && override > 0) {
    return Math.min(override, FLEET_MAX_TOTAL_WORKERS);
  }
  if (normalized === "claude") return 4;
  if (normalized === "codex") return 6;
  return 2;
}

export function canReserveFleetBudget(input: {
  budgetUsd: number | null;
  reservedBudgetUsd: number;
  spentBudgetUsd?: number;
  reservationUsd?: number;
}): boolean {
  if (input.budgetUsd == null) return true;
  return (
    (input.spentBudgetUsd ?? 0) +
      input.reservedBudgetUsd +
      (input.reservationUsd ?? FLEET_WORKER_RESERVATION_USD) <=
    input.budgetUsd
  );
}
