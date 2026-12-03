"use client";

import { useState, useEffect, useCallback, useRef, startTransition } from "react";
import { STRATEGY_CONFIGS, StrategyId } from "@/app/constants/strategyConfigs";
import { createProgressiveDca, MAX_PROGRESSIVE_SLOTS } from "@/app/constants/progressiveDca";
import { MarginMode } from "@/app/constants/liquidation";

const DEFAULT_STRATEGY_ID = StrategyId.FIBONACCI;
const DEFAULT_STRATEGY_CONFIG = STRATEGY_CONFIGS[DEFAULT_STRATEGY_ID];
const DEFAULT_INITIAL_CAPITAL = 3125.0;
const DEFAULT_LEVERAGE = 6;
const DEFAULT_DIRECTION: "long" | "short" = "long";
const DEFAULT_FIBONACCI_BASE_AMOUNT = 26;
const LOCAL_SETTINGS_KEY = "quantlab-settings-v1";
type StrategyInputs = {
  basePrice: number;
  gridDistance: number;
  positionSizeWeights: number[];
  fibonacciBaseAmount: number;
  direction: "long" | "short";
};

const getStrategyWeights = (strategyId: keyof typeof STRATEGY_CONFIGS): number[] => [
  ...STRATEGY_CONFIGS[strategyId].positionSizeWeights,
];

const createFibonacciWeights = (length: number): number[] => {
  const slotCount = Math.max(1, Math.floor(length));
  const weights: number[] = [];

  for (let i = 0; i < slotCount; i++) {
    if (i < 2) {
      weights.push(1);
    } else {
      weights.push(weights[i - 1] + weights[i - 2]);
    }
  }

  return weights;
};

// Types
export interface SlotOrder {
  slot: number;
  triggerPrice: number;
  sizePercent: number;
  sizeMultiplier: number;
  sizeUsd: number;
  sizeEth: number;
  status: "pending" | "filled" | "cancelled";
  filledAt?: number;
  drawdownPercent?: number;
  totalDropPercent?: number;
  cumulativeAverage?: number;
  cumulativeInvestment?: number;
  cumulativeQuantity?: number;
}

export interface Candle {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  bbUpper: number;
  bbMiddle: number;
  bbLower: number;
  rightSideBlocked?: boolean;
}

export interface LogEntry {
  id: string;
  timestamp: string;
  type: "system" | "order" | "tp" | "sl" | "warning" | "info";
  message: string;
}

export interface TradeHistory {
  id: string;
  time: string;
  type: "TP" | "SL";
  pnl: number;
  percentage: number;
  slotsFilled: number;
  avgPrice: number;
  exitPrice: number;
}

const createGridSlots = (
  strategyId: keyof typeof STRATEGY_CONFIGS,
  positionSizeWeights: number[],
  basePrice: number,
  gridDistance: number,
  direction: "long" | "short",
  initialCapital: number,
  leverage: number,
  fibonacciBaseAmount: number,
): SlotOrder[] => {
  const safeWeights = positionSizeWeights.filter((weight) => Number.isFinite(weight) && weight > 0);
  if (strategyId === StrategyId.FIBONACCI_PROGRESSIVE) {
    return createProgressiveDca(safeWeights, basePrice, fibonacciBaseAmount).map((stage, idx) => ({
      ...stage,
      slot: idx + 1,
      sizePercent: safeWeights[idx] * 100,
      sizeMultiplier: safeWeights[idx],
      sizeEth: stage.sizeUsd * leverage / stage.triggerPrice,
      status: "pending" as const,
    }));
  }
  const matrixPercent = safeWeights.map((w: number) => w / 100);

  const result: SlotOrder[] = [];
  let cumulativeInvestment = 0;
  let cumulativeQuantity = 0;
  let cumulativeAverage = basePrice;
  const stepRate = gridDistance / basePrice / leverage;
  for (let idx = 0; idx < matrixPercent.length; idx++) {
    const pct = matrixPercent[idx];
    const roundRate = stepRate * idx;
    const trigger = idx === 0 ? basePrice : cumulativeAverage * (
      direction === "long" ? 1 - roundRate : 1 + roundRate
    );
    // A drawdown of 100% or more cannot produce a valid buy price.
    if (!Number.isFinite(trigger) || trigger <= 0) break;
    const sizeUsd = strategyId === StrategyId.FIBONACCI
      ? safeWeights[idx] * fibonacciBaseAmount
      : initialCapital * pct;
    const sizeEth = (sizeUsd * leverage) / Math.abs(trigger);
    cumulativeInvestment += sizeUsd;
    cumulativeQuantity += sizeUsd / trigger;
    cumulativeAverage = cumulativeInvestment / cumulativeQuantity;

    result.push({
      slot: idx + 1,
      triggerPrice: trigger,
      cumulativeAverage,
      cumulativeInvestment,
      cumulativeQuantity,
      sizePercent: pct * 100,
      sizeMultiplier: safeWeights[idx],
      sizeUsd: parseFloat(sizeUsd.toFixed(2)),
      sizeEth: parseFloat(sizeEth.toFixed(6)),
      status: "pending",
    });
  }
  return result;
};

export function useMartingale() {
  // --- Strategy Constants (Configurable in Settings) ---
  const [initialCapital, setInitialCapital] = useState<number>(DEFAULT_INITIAL_CAPITAL);
  const [leverage, setLeverage] = useState<number>(DEFAULT_LEVERAGE);
  const [marginMode, setMarginMode] = useState<MarginMode>("isolated");
  const [maintenanceMarginPercent, setMaintenanceMarginPercent] = useState(0.5);
  const [fibonacciBaseAmount, setFibonacciBaseAmount] = useState<number>(DEFAULT_FIBONACCI_BASE_AMOUNT);
  const [basePrice, setBasePrice] = useState<number>(DEFAULT_STRATEGY_CONFIG.basePrice);
  const [gridDistance, setGridDistance] = useState<number>(DEFAULT_STRATEGY_CONFIG.gridDistance);
  const [positionSizeWeights, setPositionSizeWeights] = useState<number[]>(() => getStrategyWeights(DEFAULT_STRATEGY_ID));
  const [balance, setBalance] = useState(DEFAULT_INITIAL_CAPITAL); // Capital available
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const strategyInputs = useRef<Partial<Record<StrategyId, StrategyInputs>>>({});

  const [totalSlots] = useState(0);
  const [currentStrategyId, setCurrentStrategyId] = useState<StrategyId>(DEFAULT_STRATEGY_ID);
  const setFibonacciWeightsLength = useCallback((length: number) => {
    const count = Math.max(1, Math.floor(length));
    if (currentStrategyId === StrategyId.EQUAL_DCA) {
      setPositionSizeWeights((weights) => Array.from({ length: count }, () => weights[0] ?? 1));
      return;
    }
    setPositionSizeWeights(currentStrategyId === StrategyId.PESS
      ? Array.from({ length: Math.min(count, 7) }, (_, index) => 2 ** index)
      : createFibonacciWeights(count));
  }, [currentStrategyId]);

  const setEqualDcaPercent = useCallback((percent: number) => {
    setPositionSizeWeights((weights) => weights.map(() => percent));
  }, []);

  // --- Dynamic Account States ---
  const [realizedPnl, setRealizedPnl] = useState(0.0);
  const [strategyStatus, setStrategyStatus] = useState<
    "inactive" | "running" | "paused_safety" | "tp_triggered" | "sl_triggered"
  >("inactive");

  // --- Position States ---
  const [averagePrice, setAveragePrice] = useState(0.0);
  const [totalEthSize, setTotalEthSize] = useState(0.0);
  const [totalUsdMargin, setTotalUsdMargin] = useState(0.0);

  // --- Active Grid Slots ---
  const [slots, setSlots] = useState<SlotOrder[]>(() =>
    createGridSlots(
      DEFAULT_STRATEGY_ID,
      getStrategyWeights(DEFAULT_STRATEGY_ID),
      DEFAULT_STRATEGY_CONFIG.basePrice,
      DEFAULT_STRATEGY_CONFIG.gridDistance,
      DEFAULT_DIRECTION,
      DEFAULT_INITIAL_CAPITAL,
      DEFAULT_LEVERAGE,
      DEFAULT_FIBONACCI_BASE_AMOUNT,
    )
  );

  // --- Safety System Configuration ---
  const [rightSideFilterEnabled, setRightSideFilterEnabled] = useState(true);
  const [rightSidePaused, setRightSidePaused] = useState(false);

  // --- Direction State ---
  const [direction, setDirection] = useState<"long" | "short">(DEFAULT_DIRECTION);

  // Restore every user-configurable setting after hydration.
  useEffect(() => {
    try {
      const storedSettings = localStorage.getItem(LOCAL_SETTINGS_KEY);
      const saved = storedSettings ? JSON.parse(storedSettings) as Record<string, unknown> : {};
      if (saved.strategyInputs && typeof saved.strategyInputs === "object") {
        strategyInputs.current = saved.strategyInputs as typeof strategyInputs.current;
      }
      const legacyCapital = Number(localStorage.getItem("initialCapital"));
      const legacyGridDistance = Number(localStorage.getItem("gridDistance"));
      const savedStrategyId: keyof typeof STRATEGY_CONFIGS = typeof saved.currentStrategyId === "string"
        && saved.currentStrategyId in STRATEGY_CONFIGS
        && saved.currentStrategyId !== StrategyId.FIBONACCI_PROGRESSIVE
        ? saved.currentStrategyId as keyof typeof STRATEGY_CONFIGS
        : DEFAULT_STRATEGY_ID;
      const savedCapital = typeof saved.initialCapital === "number" && saved.initialCapital > 0
        ? saved.initialCapital
        : legacyCapital > 0 ? legacyCapital : DEFAULT_INITIAL_CAPITAL;
      const savedGridDistance = typeof saved.gridDistance === "number" && saved.gridDistance > 0
        ? saved.gridDistance
        : legacyGridDistance > 0 ? legacyGridDistance : STRATEGY_CONFIGS[savedStrategyId].gridDistance;
      const savedWeights = saved.currentStrategyId === savedStrategyId
        && Array.isArray(saved.positionSizeWeights)
        && saved.positionSizeWeights.every((weight) => typeof weight === "number" && Number.isFinite(weight) && weight > 0)
        ? saved.positionSizeWeights as number[]
        : getStrategyWeights(savedStrategyId);

      startTransition(() => {
        setCurrentStrategyId(savedStrategyId);
        setInitialCapital(savedCapital);
        setBalance(savedCapital);
        setLeverage(typeof saved.leverage === "number" && saved.leverage > 0 ? saved.leverage : DEFAULT_LEVERAGE);
        setMarginMode(saved.marginMode === "cross" ? "cross" : "isolated");
        setMaintenanceMarginPercent(typeof saved.maintenanceMarginPercent === "number"
          && Number.isFinite(saved.maintenanceMarginPercent)
          && saved.maintenanceMarginPercent >= 0 && saved.maintenanceMarginPercent < 100
          ? saved.maintenanceMarginPercent : 0.5);
        setFibonacciBaseAmount(typeof saved.fibonacciBaseAmount === "number" && saved.fibonacciBaseAmount > 0
          ? saved.fibonacciBaseAmount
          : DEFAULT_FIBONACCI_BASE_AMOUNT);
        setBasePrice(typeof saved.basePrice === "number" && saved.basePrice > 0
          ? saved.basePrice
          : STRATEGY_CONFIGS[savedStrategyId].basePrice);
        setGridDistance(savedGridDistance);
        setPositionSizeWeights(savedStrategyId === StrategyId.PESS
          ? Array.from({ length: Math.min(savedWeights.length || 6, 7) }, (_, index) => 2 ** index)
          : savedStrategyId === StrategyId.FIBONACCI_PROGRESSIVE
          ? createFibonacciWeights(Math.min(savedWeights.length || 7, MAX_PROGRESSIVE_SLOTS))
          : savedWeights);
        setDirection(savedStrategyId !== StrategyId.FIBONACCI_PROGRESSIVE && saved.direction === "short" ? "short" : DEFAULT_DIRECTION);
        setSettingsLoaded(true);
      });
    } catch {
      startTransition(() => setSettingsLoaded(true));
    }
  }, []);

  // Save every user-configurable setting locally after restoration is complete.
  useEffect(() => {
    if (!settingsLoaded) return;

    if (currentStrategyId !== StrategyId.NONE) {
      strategyInputs.current[currentStrategyId] = {
        basePrice, gridDistance, positionSizeWeights, fibonacciBaseAmount, direction,
      };
    }

    localStorage.setItem(LOCAL_SETTINGS_KEY, JSON.stringify({
      strategyInputs: strategyInputs.current,
      currentStrategyId,
      initialCapital,
      leverage,
      marginMode,
      maintenanceMarginPercent,
      fibonacciBaseAmount,
      basePrice,
      gridDistance,
      positionSizeWeights,
      direction,
    }));
  }, [
    settingsLoaded,
    marginMode,
    maintenanceMarginPercent,
    currentStrategyId,
    initialCapital,
    leverage,
    fibonacciBaseAmount,
    basePrice,
    gridDistance,
    positionSizeWeights,
    direction,
  ]);

  // --- Interactive Simulation States ---
  const [currentPrice, setCurrentPrice] = useState(2125.0);
  const [candles, setCandles] = useState<Candle[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [tradeHistory, setTradeHistory] = useState<TradeHistory[]>([]);
  const [isAutoSimulating, setIsAutoSimulating] = useState(false);
  const [simulationSpeed, setSimulationSpeed] = useState(1000); // ms per tick

  const autoSimIntervalRef = useRef<NodeJS.Timeout | null>(null);

  // Helper: Format Time
  const getFormattedTime = () => {
    const d = new Date();
    return `${d.getHours().toString().padStart(2, "0")}:${d.getMinutes().toString().padStart(2, "0")}:${d.getSeconds().toString().padStart(2, "0")}`;
  };

  // Helper: Add Logs
  const addLog = useCallback((type: LogEntry["type"], message: string) => {
    setLogs((prev) => [
      {
        id: Math.random().toString(36).substring(7),
        timestamp: getFormattedTime(),
        type,
        message,
      },
      ...prev.slice(0, 99), // Cap logs at 100 entries
    ]);
  }, []);

  // Initialize candles on client side only to avoid hydration mismatch
  useEffect(() => {
    const initialCandles: Candle[] = [];
    let price = 2135.0;
    const timeBase = new Date();
    timeBase.setMinutes(timeBase.getMinutes() - 30 * 5);

    for (let i = 0; i < 30; i++) {
      const candleTime = new Date(timeBase.getTime() + i * 5 * 60 * 1000);
      const timeStr = `${candleTime.getHours().toString().padStart(2, "0")}:${candleTime.getMinutes().toString().padStart(2, "0")}`;
      const change = (Math.random() - 0.48) * 8.0;
      const open = price;
      const close = price + change;
      const high = Math.max(open, close) + Math.random() * 3.0;
      const low = Math.min(open, close) - Math.random() * 3.0;
      price = close;

      initialCandles.push({
        time: timeStr,
        open: parseFloat(open.toFixed(2)),
        high: parseFloat(high.toFixed(2)),
        low: parseFloat(low.toFixed(2)),
        close: parseFloat(close.toFixed(2)),
        volume: parseFloat((100 + Math.random() * 200).toFixed(2)),
        bbUpper: 0,
        bbMiddle: 0,
        bbLower: 0,
      });
    }

    // Compute Bollinger Bands
    const period = 20;
    for (let i = 0; i < initialCandles.length; i++) {
      if (i < period - 1) {
        initialCandles[i].bbMiddle = initialCandles[i].close;
        initialCandles[i].bbUpper = initialCandles[i].close + 15;
        initialCandles[i].bbLower = initialCandles[i].close - 15;
        continue;
      }
      let sum = 0;
      for (let j = i - period + 1; j <= i; j++) {
        sum += initialCandles[j].close;
      }
      const sma = sum / period;
      let varianceSum = 0;
      for (let j = i - period + 1; j <= i; j++) {
        varianceSum += Math.pow(initialCandles[j].close - sma, 2);
      }
      const stdDev = Math.sqrt(varianceSum / period);
      initialCandles[i].bbMiddle = parseFloat(sma.toFixed(2));
      initialCandles[i].bbUpper = parseFloat((sma + 2 * stdDev).toFixed(2));
      initialCandles[i].bbLower = parseFloat((sma - 2 * stdDev).toFixed(2));
    }

    startTransition(() => {
      setCandles(initialCandles);
    });
  }, []);

  // --- Compute Bollinger Bands ---
  const computeBollingerBands = useCallback((candleList: Candle[]) => {
    const period = 20;
    for (let i = 0; i < candleList.length; i++) {
      if (i < period - 1) {
        // Fallback for first few candles
        candleList[i].bbMiddle = candleList[i].close;
        candleList[i].bbUpper = candleList[i].close + 15;
        candleList[i].bbLower = candleList[i].close - 15;
        continue;
      }
      
      let sum = 0;
      for (let j = i - period + 1; j <= i; j++) {
        sum += candleList[j].close;
      }
      const sma = sum / period;
      
      let varianceSum = 0;
      for (let j = i - period + 1; j <= i; j++) {
        varianceSum += Math.pow(candleList[j].close - sma, 2);
      }
      const stdDev = Math.sqrt(varianceSum / period);

      candleList[i].bbMiddle = parseFloat(sma.toFixed(2));
      candleList[i].bbUpper = parseFloat((sma + 2 * stdDev).toFixed(2));
      candleList[i].bbLower = parseFloat((sma - 2 * stdDev).toFixed(2));
    }
  }, []);

  // --- Initialize Grid Matrix ---
  const resetGridSlots = useCallback((customBasePrice: number = basePrice, customGridDistance: number = gridDistance, dir: "long" | "short" = direction, strategyIdParam: StrategyId = currentStrategyId, customInitialCapital: number = initialCapital, customPositionSizeWeights: number[] = positionSizeWeights, customFibonacciBaseAmount: number = fibonacciBaseAmount) => {
    // If no strategy selected, return empty slots
    if (strategyIdParam === StrategyId.NONE) {
      setSlots([]);
      return [];
    }

    const initialSlots = createGridSlots(strategyIdParam, customPositionSizeWeights, customBasePrice, customGridDistance, dir, customInitialCapital, leverage, customFibonacciBaseAmount);
    setSlots(initialSlots);
    return initialSlots;
  }, [basePrice, gridDistance, initialCapital, leverage, direction, currentStrategyId, positionSizeWeights, fibonacciBaseAmount]);

  // Initial setup
  useEffect(() => {
    startTransition(() => {
      addLog("system", "Trading Terminal Initialized. Ready for entry signals.");
    });
  }, [addLog]);

  // Recalculate slots when initialCapital changes (if a strategy is selected)
  useEffect(() => {
    if (currentStrategyId !== StrategyId.NONE && positionSizeWeights.length > 0) {
      startTransition(() => {
        resetGridSlots(basePrice, gridDistance, direction, currentStrategyId, initialCapital, positionSizeWeights);
      });
    }
  }, [initialCapital, currentStrategyId, basePrice, gridDistance, direction, resetGridSlots, positionSizeWeights, fibonacciBaseAmount]);

  // --- Reset Entire Strategy Position & State ---
  const resetStrategy = useCallback((newBalance: number = balance, exitType?: "TP" | "SL", pnlAmt: number = 0) => {
    setBalance(newBalance);
    setStrategyStatus("inactive");
    setAveragePrice(0.0);
    setTotalEthSize(0.0);
    setTotalUsdMargin(0.0);
    setRightSidePaused(false);
    
    // Reset slot order forms
    resetGridSlots();

    if (exitType) {
      const pct = (pnlAmt / initialCapital) * 100;
      addLog(
        exitType === "TP" ? "tp" : "sl",
        `Strategy CLOSED via ${exitType}. Net profit: $${pnlAmt.toFixed(2)} (${pct.toFixed(2)}%). Re-monitoring lower band...`
      );
    } else {
      addLog("system", "Strategy forcefully reset. Active positions liquidated.");
    }
  }, [balance, resetGridSlots, initialCapital, addLog]);

  // --- Force Market Close ---
  const forceMarketClose = useCallback(() => {
    if (totalEthSize === 0) {
      addLog("warning", "No active positions to close.");
      return;
    }
    const finalPnl = (currentPrice - averagePrice) * totalEthSize;
    const finalBalance = balance + finalPnl;
    setBalance(parseFloat(finalBalance.toFixed(2)));
    setRealizedPnl((prev) => parseFloat((prev + finalPnl).toFixed(2)));

    resetStrategy(finalBalance, undefined);
    addLog("system", `Emergency liquidation triggered. Closed position of ${totalEthSize.toFixed(4)} ETH at current price $${currentPrice.toFixed(2)}. Realized PnL: $${finalPnl.toFixed(2)}.`);
  }, [balance, totalEthSize, currentPrice, averagePrice, resetStrategy, addLog]);

  // --- Load Strategy Configuration ---
  const loadStrategy = useCallback((strategyId: StrategyId) => {
    // If NONE is selected, clear everything
    if (strategyId === StrategyId.NONE) {
      setStrategyStatus("inactive");
      setAveragePrice(0.0);
      setTotalEthSize(0.0);
      setTotalUsdMargin(0.0);
      setRightSidePaused(false);
      setCurrentStrategyId(StrategyId.NONE);
      setPositionSizeWeights([]);
      setSlots([]);
      addLog("system", "Strategy cleared. Please select a strategy.");
      return;
    }

    const config = STRATEGY_CONFIGS[strategyId];
    if (!config) {
      addLog("warning", `Strategy ${strategyId} not found.`);
      return;
    }

    const retainedCapital = initialCapital;
    const previousInputs = strategyInputs.current[strategyId];
    const nextBasePrice = previousInputs?.basePrice ?? config.basePrice;
    const nextGridDistance = previousInputs?.gridDistance ?? config.gridDistance;
    const nextWeights = previousInputs?.positionSizeWeights ?? getStrategyWeights(strategyId);
    const nextDirection = previousInputs?.direction ?? DEFAULT_DIRECTION;

    // Reset all state
    setStrategyStatus("inactive");
    setAveragePrice(0.0);
    setTotalEthSize(0.0);
    setTotalUsdMargin(0.0);
    setRightSidePaused(false);
    setCurrentStrategyId(strategyId);
    setPositionSizeWeights(nextWeights);

    // Load new configuration
    setBasePrice(nextBasePrice);
    const nextUnitSize = previousInputs?.fibonacciBaseAmount
      ?? (strategyId === StrategyId.FIBONACCI_PROGRESSIVE ? 100 : DEFAULT_FIBONACCI_BASE_AMOUNT);
    setFibonacciBaseAmount(nextUnitSize);
    setGridDistance(nextGridDistance);
    setBalance(retainedCapital);
    setDirection(nextDirection);

    // Reset grid with new configuration
    resetGridSlots(nextBasePrice, nextGridDistance, nextDirection, strategyId, retainedCapital, nextWeights, nextUnitSize);

    // Regenerate candles with new base price
    const initialCandles: Candle[] = [];
    let price = nextBasePrice + 20;
    const timeBase = new Date();
    timeBase.setMinutes(timeBase.getMinutes() - 30 * 5);

    for (let i = 0; i < 30; i++) {
      const candleTime = new Date(timeBase.getTime() + i * 5 * 60 * 1000);
      const timeStr = `${candleTime.getHours().toString().padStart(2, "0")}:${candleTime.getMinutes().toString().padStart(2, "0")}`;

      const change = (Math.random() - 0.48) * 8.0;
      const open = price;
      const close = price + change;
      const high = Math.max(open, close) + Math.random() * 3.0;
      const low = Math.min(open, close) - Math.random() * 3.0;

      price = close;

      initialCandles.push({
        time: timeStr,
        open: parseFloat(open.toFixed(2)),
        high: parseFloat(high.toFixed(2)),
        low: parseFloat(low.toFixed(2)),
        close: parseFloat(close.toFixed(2)),
        volume: parseFloat((100 + Math.random() * 200).toFixed(2)),
        bbUpper: 0,
        bbMiddle: 0,
        bbLower: 0,
      });
    }

    computeBollingerBands(initialCandles);
    setCandles(initialCandles);
    setCurrentPrice(initialCandles[initialCandles.length - 1].close);

    addLog("system", `Strategy loaded. Base price: $${nextBasePrice}, Grid distance: ${nextGridDistance}`);
  }, [resetGridSlots, addLog, computeBollingerBands, initialCapital]);

  // --- Select Direction (Long/Short) ---
  const selectDirection = useCallback((dir: "long" | "short") => {
    setDirection(dir);
    setStrategyStatus("inactive");
    setAveragePrice(0.0);
    setTotalEthSize(0.0);
    setTotalUsdMargin(0.0);
    setRightSidePaused(false);
    resetGridSlots(basePrice, gridDistance, dir);
    addLog("system", `Direction set to ${dir === "long" ? "LONG (做多) ▲ Grid +" + gridDistance : "SHORT (做空) ▼ Grid -" + gridDistance} from base $${basePrice}.`);
  }, [basePrice, gridDistance, resetGridSlots, addLog]);

  // --- Derived State: Calculate Live PnL ---
  const floatingPnl = (() => {
    if (totalEthSize > 0 && averagePrice > 0) {
      const pnl = (currentPrice - averagePrice) * totalEthSize;
      return parseFloat(pnl.toFixed(2));
    }
    return 0.0;
  })();

  const marginEquity = balance + floatingPnl;

  // Recalculates position average holding price and sizes from active slots
  const recalculatePosition = (activeSlots: SlotOrder[]) => {
    const filledSlots = activeSlots.filter((s) => s.status === "filled");
    if (filledSlots.length === 0) {
      setAveragePrice(0.0);
      setTotalEthSize(0.0);
      setTotalUsdMargin(0.0);
      return;
    }

    const totalMargin = filledSlots.reduce((acc, curr) => acc + curr.sizeUsd, 0);
    
    // Average price = Sum(Margin_USD) / Sum(Margin_USD / triggerPrice)
    const sumWeightedReciprocal = filledSlots.reduce(
      (acc, curr) => acc + (curr.sizeUsd / (curr.filledAt || curr.triggerPrice)),
      0
    );

    const calculatedAvgPrice = totalMargin / sumWeightedReciprocal;

    // Total Leveraged ETH controlled
    const totalEth = filledSlots.reduce((acc, curr) => acc + curr.sizeEth, 0);

    setAveragePrice(parseFloat(calculatedAvgPrice.toFixed(2)));
    setTotalEthSize(parseFloat(totalEth.toFixed(6)));
    setTotalUsdMargin(parseFloat(totalMargin.toFixed(2)));
  };

  // Core execution: Trigger a specific martingale limit slot order
  const triggerSlotOrder = useCallback((slotIndex: number, fillPrice: number) => {
    setSlots((prevSlots) => {
      const updated = prevSlots.map((s) => {
        if (s.slot === slotIndex && s.status === "pending") {
          addLog("order", `LIMIT FILL: Slot ${slotIndex} Order triggered and filled at $${fillPrice.toFixed(2)}. Allocated Margin: $${s.sizeUsd.toFixed(2)}.`);
          return { ...s, status: "filled" as const, filledAt: fillPrice };
        }
        return s;
      });

      // Re-calculate Position average holding price and size
      recalculatePosition(updated);
      return updated;
    });
  }, [addLog]);

  // --- Core Trading Signal and Order Matching Loop ---
  const handlePriceTick = useCallback((newPrice: number, latestCandleCompleted: boolean = false) => {
    setCurrentPrice(newPrice);
    
    // Grab the active/last candle Bollinger Bands
    if (candles.length === 0) return;
    const lastCandle = candles[candles.length - 1];
    const lowerBand = lastCandle.bbLower;
    const middleBand = lastCandle.bbMiddle;

    // Match active limit grid prices
    const matchGridOrders = (newPrice: number) => {
      slots.forEach((s) => {
        if (s.status === "pending") {
          const triggered = direction === "short"
            ? newPrice >= s.triggerPrice
            : newPrice <= s.triggerPrice;
          if (triggered) triggerSlotOrder(s.slot, s.triggerPrice);
        }
      });
    };

    // Match limit orders that were blocked during safety pause
    const matchBlockedLimitOrders = (newPrice: number) => {
      slots.forEach((s) => {
        if (s.status === "pending") {
          const triggered = direction === "short"
            ? newPrice >= s.triggerPrice
            : newPrice <= s.triggerPrice;
          if (triggered) triggerSlotOrder(s.slot, newPrice);
        }
      });
    };

    // --- State: INACTIVE (Monitoring for Entry) ---
    if (strategyStatus === "inactive") {
      const upperBand = lastCandle.bbUpper;
      const entryTriggered = direction === "short"
        ? newPrice <= lowerBand
        : newPrice >= upperBand;

      if (entryTriggered) {
        setStrategyStatus("running");
        const bandLabel = direction === "short" ? "Lower" : "Upper";
        const bandValue = direction === "short" ? lowerBand : upperBand;
        addLog("system", `ENTRY TRIGGER: Price $${newPrice.toFixed(2)} hit ${bandLabel} BB ($${bandValue.toFixed(2)}). ${direction === "long" ? "LONG ▲" : "SHORT ▼"} Martingale grid activated.`);
        triggerSlotOrder(1, newPrice);
      }
      return;
    }

    // --- State: RUNNING or PAUSED_SAFETY ---
    if (strategyStatus === "running" || strategyStatus === "paused_safety") {
      
      // 1. Right-side trading defense check (when a new candle completes)
      if (rightSideFilterEnabled && latestCandleCompleted) {
        let isExtremeCandle = false;
        let isPierced = false;

        if (direction === "short") {
          const bodySize = lastCandle.open - lastCandle.close;
          isExtremeCandle = bodySize >= gridDistance * 0.8;
          isPierced = lastCandle.close < lastCandle.bbLower;
        } else {
          const bodySize = lastCandle.close - lastCandle.open;
          isExtremeCandle = bodySize >= gridDistance * 0.8;
          isPierced = lastCandle.close > lastCandle.bbUpper;
        }

        if (isExtremeCandle && isPierced && !rightSidePaused) {
          setRightSidePaused(true);
          setStrategyStatus("paused_safety");
          addLog("warning", `SAFETY WARNING: Extreme ${direction === "short" ? "bearish" : "bullish"} candle detected. Pausing grid to protect margin.`);
        } else if (rightSidePaused) {
          let isStabilized = false;
          if (direction === "short") {
            isStabilized = lastCandle.close > lastCandle.open || lastCandle.close >= lastCandle.bbLower;
          } else {
            isStabilized = lastCandle.close < lastCandle.open || lastCandle.close <= lastCandle.bbUpper;
          }
          if (isStabilized) {
            setRightSidePaused(false);
            setStrategyStatus("running");
            addLog("system", `SAFETY RESOLVED: Candle stabilized. Resuming active grid entry.`);
            matchBlockedLimitOrders(newPrice);
          }
        }
      }

      // 2. Limit Grid matching (Only if NOT paused by safety)
      if (strategyStatus === "running") {
        matchGridOrders(newPrice);
      }

      // 3. EXIT: Take Profit (TP) Checks
      // Trigger A: Price reaches average price + 16.6 points
      // Trigger B: Price rebounds back to the 5-Min BB Middle Band (SMA 20)
      if (totalEthSize > 0 && averagePrice > 0) {
        const tpTargetPrice = averagePrice + 16.6;
        const reachedTpPoints = newPrice >= tpTargetPrice;
        const reachedBbMiddle = direction === "short" && newPrice >= middleBand;

        if (reachedTpPoints || reachedBbMiddle) {
          const finalPnl = (newPrice - averagePrice) * totalEthSize;
          const finalBalance = balance + finalPnl;
          
          setBalance(parseFloat(finalBalance.toFixed(2)));
          setRealizedPnl((prev) => parseFloat((prev + finalPnl).toFixed(2)));

          // Record Trade History
          const slotsFilledCount = slots.filter(s => s.status === "filled").length;
          setTradeHistory((prev) => [
            {
              id: Math.random().toString(36).substring(7),
              time: getFormattedTime(),
              type: "TP",
              pnl: parseFloat(finalPnl.toFixed(2)),
              percentage: parseFloat(((finalPnl / initialCapital) * 100).toFixed(2)),
              slotsFilled: slotsFilledCount,
              avgPrice: parseFloat(averagePrice.toFixed(2)),
              exitPrice: parseFloat(newPrice.toFixed(2)),
            },
            ...prev,
          ]);

          resetStrategy(finalBalance, "TP", finalPnl);
          return;
        }
      }

      // 4. EXIT: Iron Stop Loss (SL) Check
      // Trigger: Slot 5 filled AND price continues down to 2037.3 (Average price ~2068.92 - ~31.62 points)
      // Cap max loss to 10% - 15% of initial capital
      const slot5Filled = slots.find(s => s.slot === 5)?.status === "filled";
      const slTriggerPrice = direction === "short"
        ? basePrice - gridDistance * 5
        : basePrice - gridDistance;
      
      if (slot5Filled && newPrice <= slTriggerPrice) {
        const finalPnl = (newPrice - averagePrice) * totalEthSize;
        const finalBalance = balance + finalPnl;
        
        setBalance(parseFloat(finalBalance.toFixed(2)));
        setRealizedPnl((prev) => parseFloat((prev + finalPnl).toFixed(2)));

        setTradeHistory((prev) => [
          {
            id: Math.random().toString(36).substring(7),
            time: getFormattedTime(),
            type: "SL",
            pnl: parseFloat(finalPnl.toFixed(2)),
            percentage: parseFloat(((finalPnl / initialCapital) * 100).toFixed(2)),
            slotsFilled: 5,
            avgPrice: parseFloat(averagePrice.toFixed(2)),
            exitPrice: parseFloat(newPrice.toFixed(2)),
          },
          ...prev,
        ]);

        resetStrategy(finalBalance, "SL", finalPnl);
        return;
      }
    }
  }, [
    strategyStatus,
    candles,
    rightSideFilterEnabled,
    rightSidePaused,
    totalEthSize,
    averagePrice,
    balance,
    slots,
    gridDistance,
    basePrice,
    initialCapital,
    resetStrategy,
    addLog,
    direction,
    triggerSlotOrder,
  ]);

  // --- Push a complete new simulated Candle ---
  const pushNewCandle = useCallback((open: number, high: number, low: number, close: number, isBearishBlock: boolean = false) => {
    setCandles((prevCandles) => {
      const nextCandles = [...prevCandles];
      const now = new Date();
      const timeStr = `${now.getHours().toString().padStart(2, "0")}:${now.getMinutes().toString().padStart(2, "0")}`;

      const newCandle: Candle = {
        time: timeStr,
        open: parseFloat(open.toFixed(2)),
        high: parseFloat(high.toFixed(2)),
        low: parseFloat(low.toFixed(2)),
        close: parseFloat(close.toFixed(2)),
        volume: parseFloat((100 + Math.random() * 200).toFixed(2)),
        bbUpper: 0,
        bbMiddle: 0,
        bbLower: 0,
        rightSideBlocked: isBearishBlock,
      };

      nextCandles.push(newCandle);
      
      // Maintain last 35 candles to avoid memory grow
      if (nextCandles.length > 35) {
        nextCandles.shift();
      }

      computeBollingerBands(nextCandles);
      return nextCandles;
    });

    // Feed new price to hook trigger
    handlePriceTick(close, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handlePriceTick]);

  // --- Trigger Presets Simulation Actions ---
  const runPresetScenario = useCallback((scenarioName: "profit" | "stoploss" | "rightside" | "sideways") => {
    // Terminate active timer
    if (autoSimIntervalRef.current) {
      clearInterval(autoSimIntervalRef.current);
      autoSimIntervalRef.current = null;
    }
    setIsAutoSimulating(false);

    // Reset layout
    const initialBalance = 3125.0;
    setBalance(initialBalance);
    
    // Clear and build fresh candles matching base
    const startPrice = 2125.0;
    const localCandles: Candle[] = [];
    let p = startPrice;
    
    // Draw 20 stable sideways candles
    for (let i = 0; i < 20; i++) {
      const o = p;
      const c = p + (Math.random() - 0.5) * 4;
      const h = Math.max(o, c) + Math.random() * 2;
      const l = Math.min(o, c) - Math.random() * 2;
      p = c;
      localCandles.push({
        time: `10:${(i * 5).toString().padStart(2, "0")}`,
        open: parseFloat(o.toFixed(2)),
        high: parseFloat(h.toFixed(2)),
        low: parseFloat(l.toFixed(2)),
        close: parseFloat(c.toFixed(2)),
        volume: 150.0,
        bbUpper: 0,
        bbMiddle: 0,
        bbLower: 0,
      });
    }

    computeBollingerBands(localCandles);
    setCandles(localCandles);
    setCurrentPrice(localCandles[localCandles.length - 1].close);
    
    // Reset Grid Orders with standard settings
    setDirection("short");
    resetGridSlots(2112.3, 15.0, "short");
    setStrategyStatus("inactive");
    setAveragePrice(0.0);
    setTotalEthSize(0.0);
    setTotalUsdMargin(0.0);
    setRightSidePaused(false);

    addLog("system", `PRESET SIMULATION: Running "${scenarioName.toUpperCase()}" scenario.`);

    // Timeline steps container
    let step = 0;
    let currentLocalPrice = localCandles[localCandles.length - 1].close;

    const intervalTime = 1200; // time between K-line intervals

    autoSimIntervalRef.current = setInterval(() => {
      step++;
      
      const o = currentLocalPrice;
      let c = o;
      let h = o;
      let l = o;
      const latestCandleCompleted = true;
      let blockCheck = false;

      if (scenarioName === "profit") {
        /**
         * Scenario: Profit (TP)
         * Step 1: Big drop, piercing Lower Band (2112.3) -> 2110.0 (Slot 1 filled)
         * Step 2: Falls further -> 2095.0 (Slot 2 filled)
         * Step 3: Falls further -> 2080.0 (Slot 3 filled) - Avg Price now ~2091.1
         * Step 4: Rebound starts -> 2095.0
         * Step 5: Sharp Rebound -> 2108.5 (TP triggered - Avg Price 2091.1 + 16.6 = 2107.7)
         */
        if (step === 1) {
          c = 2110.0; l = 2109.0; h = o;
        } else if (step === 2) {
          c = 2095.0; l = 2094.0; h = o;
        } else if (step === 3) {
          c = 2080.0; l = 2079.0; h = o;
        } else if (step === 4) {
          c = 2092.0; h = 2093.0; l = 2079.0;
        } else if (step === 5) {
          c = 2110.0; h = 2111.0; l = o;
        } else {
          // End of simulation
          clearInterval(autoSimIntervalRef.current!);
          autoSimIntervalRef.current = null;
          return;
        }
      } else if (scenarioName === "stoploss") {
        /**
         * Scenario: Stop Loss (SL)
         * Step 1: drop to 2110.0 (Slot 1)
         * Step 2: drop to 2095.0 (Slot 2)
         * Step 3: drop to 2080.0 (Slot 3)
         * Step 4: drop to 2065.0 (Slot 4)
         * Step 5: drop to 2050.0 (Slot 5) - Avg Price 2068.9
         * Step 6: Market continues dropping to 2035.0 (SL triggers at 2037.3)
         */
        if (step === 1) {
          c = 2110.0; l = 2109.0; h = o;
        } else if (step === 2) {
          c = 2095.0; l = 2094.0; h = o;
        } else if (step === 3) {
          c = 2080.0; l = 2079.0; h = o;
        } else if (step === 4) {
          c = 2065.0; l = 2064.0; h = o;
        } else if (step === 5) {
          c = 2050.0; l = 2049.0; h = o;
        } else if (step === 6) {
          c = 2035.0; l = 2034.0; h = o;
        } else {
          clearInterval(autoSimIntervalRef.current!);
          autoSimIntervalRef.current = null;
          return;
        }
      } else if (scenarioName === "rightside") {
        /**
         * Scenario: Right-side filter testing
         * Step 1: A massive red candle: 2125.0 down to 2090.0! (Extremely large body, pierces lower band 2112.3)
         *        If safety check is active, it blocks grid fills (Paused status).
         * Step 2: Price continues down to 2075.0 (Grid orders are STILL blocked, preserving margin!).
         * Step 3: Stable candle (rebound/stabilization): closes at 2082.0 (closes above 2075.0, forming a small green candle).
         *        Safety is resolved, grid triggers at current market price!
         * Step 4: Strong recovery to 2105.0 -> Take Profit triggered!
         */
        if (step === 1) {
          c = 2090.0; l = 2088.0; h = o;
          blockCheck = true;
        } else if (step === 2) {
          c = 2075.0; l = 2074.0; h = o;
        } else if (step === 3) {
          // Rebound candle
          c = 2085.0; h = 2086.0; l = 2074.0;
        } else if (step === 4) {
          c = 2108.0; h = 2109.0; l = o;
        } else {
          clearInterval(autoSimIntervalRef.current!);
          autoSimIntervalRef.current = null;
          return;
        }
      } else if (scenarioName === "sideways") {
        /**
         * Scenario: Sideways Wobble
         * Wobbling within Bollinger Bands (no lower band piercing, grid remains inactive)
         */
        c = 2125.0 + (Math.random() - 0.5) * 5.0;
        h = Math.max(o, c) + Math.random() * 2;
        l = Math.min(o, c) - Math.random() * 2;
        if (step > 6) {
          clearInterval(autoSimIntervalRef.current!);
          autoSimIntervalRef.current = null;
          return;
        }
      }

      currentLocalPrice = c;

      // Update K-line candles
      setCandles((prevCandles) => {
        const nextCandles = [...prevCandles];
        const nextTime = new Date();
        const timeStr = `${nextTime.getHours().toString().padStart(2, "0")}:${nextTime.getMinutes().toString().padStart(2, "0")}`;

        nextCandles.push({
          time: timeStr,
          open: parseFloat(o.toFixed(2)),
          high: parseFloat(h.toFixed(2)),
          low: parseFloat(l.toFixed(2)),
          close: parseFloat(c.toFixed(2)),
          volume: 200.0,
          bbUpper: 0,
          bbMiddle: 0,
          bbLower: 0,
          rightSideBlocked: blockCheck,
        });

        if (nextCandles.length > 35) nextCandles.shift();
        computeBollingerBands(nextCandles);
        return nextCandles;
      });

      // Update terminal hook
      handlePriceTick(c, latestCandleCompleted);

    }, intervalTime);

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetGridSlots, handlePriceTick, balance, initialCapital, slots]);

  // --- Manual tick price modifications ---
  const simulatePriceTick = useCallback((tickAmt: number) => {
    const nextPrice = parseFloat((currentPrice + tickAmt).toFixed(2));
    
    // Update the last candle close and high/low
    setCandles((prev) => {
      if (prev.length === 0) return prev;
      const updated = [...prev];
      const last = { ...updated[updated.length - 1] };
      last.close = nextPrice;
      last.high = Math.max(last.high, nextPrice);
      last.low = Math.min(last.low, nextPrice);
      updated[updated.length - 1] = last;
      computeBollingerBands(updated);
      return updated;
    });

    handlePriceTick(nextPrice, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPrice, handlePriceTick]);

  // Clean interval on unmount
  useEffect(() => {
    return () => {
      if (autoSimIntervalRef.current) {
        clearInterval(autoSimIntervalRef.current);
      }
    };
  }, []);

  return {
    initialCapital,
    setInitialCapital,
    leverage,
    setLeverage,
    marginMode,
    setMarginMode,
    maintenanceMarginPercent,
    setMaintenanceMarginPercent,
    basePrice,
    setBasePrice,
    gridDistance,
    setGridDistance,
    totalSlots,
    balance,
    setBalance,
    floatingPnl,
    marginEquity,
    realizedPnl,
    strategyStatus,
    averagePrice,
    totalEthSize,
    totalUsdMargin,
    slots,
    rightSideFilterEnabled,
    setRightSideFilterEnabled,
    rightSidePaused,
    currentPrice,
    candles,
    logs,
    tradeHistory,
    isAutoSimulating,
    simulationSpeed,
    setSimulationSpeed,
    resetGridSlots,
    resetStrategy,
    forceMarketClose,
    direction,
    selectDirection,
    simulatePriceTick,
    pushNewCandle,
    runPresetScenario,
    loadStrategy,
    currentStrategyId,
    positionSizeWeights,
    setFibonacciWeightsLength,
    setEqualDcaPercent,
    fibonacciBaseAmount,
    setFibonacciBaseAmount,
  };
}
