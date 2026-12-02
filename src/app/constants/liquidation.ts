export type MarginMode = "isolated" | "cross";

// Simplified single-position, linear USD/USDT contract model:
// collateral + unrealized PnL = quantity * mark price * maintenance rate.
export function estimateLiquidationPrice(
  average: number,
  quantity: number,
  collateral: number,
  maintenanceRate: number,
  direction: "long" | "short",
): number | null {
  if (![average, quantity, collateral, maintenanceRate].every(Number.isFinite)
    || average <= 0 || quantity <= 0 || collateral < 0
    || maintenanceRate < 0 || maintenanceRate >= 1) return null;
  return direction === "long"
    ? Math.max(0, (average * quantity - collateral) / (quantity * (1 - maintenanceRate)))
    : (average * quantity + collateral) / (quantity * (1 + maintenanceRate));
}
