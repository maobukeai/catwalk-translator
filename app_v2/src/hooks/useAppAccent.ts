import { useCallback, useEffect, useState } from "react";

export type AccentPalette =
  | "ocean"
  | "violet"
  | "emerald"
  | "amber"
  | "rose"
  | "graphite";

export type AuroraIntensity = "off" | "subtle" | "balanced" | "vivid";

export interface AccentPreference {
  accent: AccentPalette;
  auroraIntensity: AuroraIntensity;
}

export interface AccentPaletteMeta {
  id: AccentPalette;
  label: string;
  subLabel: string;
  swatchGradient: string;
  previewBlob1: string;
  previewBlob2: string;
  lightAccent: string;
  darkAccent: string;
}

export interface AuroraIntensityMeta {
  id: AuroraIntensity;
  label: string;
  desc: string;
  multiplier: number;
}

export const ACCENT_STORAGE_KEY = "catwalk_accent_palette_v1";
export const ACCENT_CHANGED_EVENT = "catwalk:accent-changed";
export const DEFAULT_ACCENT: AccentPalette = "ocean";
export const DEFAULT_AURORA_INTENSITY: AuroraIntensity = "balanced";

export const AURORA_INTENSITY_MULTIPLIER: Record<AuroraIntensity, number> = {
  off: 0,
  subtle: 0.55,
  balanced: 1.0,
  vivid: 1.45,
};

export const ACCENT_PALETTES: readonly AccentPaletteMeta[] = [
  {
    id: "ocean",
    label: "海洋蓝",
    subLabel: "Ocean",
    swatchGradient: "linear-gradient(135deg, #38bdf8 0%, #0a84ff 52%, #4f46e5 100%)",
    previewBlob1: "linear-gradient(135deg, #38bdf8 0%, #0a84ff 55%, #6366f1 100%)",
    previewBlob2: "linear-gradient(145deg, #818cf8 0%, #38bdf8 60%, #0ea5e9 100%)",
    lightAccent: "#0071e3",
    darkAccent: "#0a84ff",
  },
  {
    id: "violet",
    label: "星云紫",
    subLabel: "Violet",
    swatchGradient: "linear-gradient(135deg, #c084fc 0%, #8b5cf6 52%, #6366f1 100%)",
    previewBlob1: "linear-gradient(135deg, #a855f7 0%, #8b5cf6 55%, #6366f1 100%)",
    previewBlob2: "linear-gradient(145deg, #ec4899 0%, #a855f7 55%, #818cf8 100%)",
    lightAccent: "#7c3aed",
    darkAccent: "#8b5cf6",
  },
  {
    id: "emerald",
    label: "翡翠绿",
    subLabel: "Emerald",
    swatchGradient: "linear-gradient(135deg, #34d399 0%, #10b981 52%, #0d9488 100%)",
    previewBlob1: "linear-gradient(135deg, #34d399 0%, #10b981 55%, #14b8a6 100%)",
    previewBlob2: "linear-gradient(145deg, #38bdf8 0%, #2dd4bf 55%, #10b981 100%)",
    lightAccent: "#059669",
    darkAccent: "#10b981",
  },
  {
    id: "amber",
    label: "琥珀金",
    subLabel: "Amber",
    swatchGradient: "linear-gradient(135deg, #fcd34d 0%, #f59e0b 52%, #ea580c 100%)",
    previewBlob1: "linear-gradient(135deg, #fbbf24 0%, #f59e0b 55%, #fb923c 100%)",
    previewBlob2: "linear-gradient(145deg, #fb7185 0%, #fb923c 55%, #f59e0b 100%)",
    lightAccent: "#d97706",
    darkAccent: "#f59e0b",
  },
  {
    id: "rose",
    label: "樱花玫",
    subLabel: "Rose",
    swatchGradient: "linear-gradient(135deg, #fda4af 0%, #f43f5e 52%, #db2777 100%)",
    previewBlob1: "linear-gradient(135deg, #fb7185 0%, #f43f5e 55%, #ec4899 100%)",
    previewBlob2: "linear-gradient(145deg, #c084fc 0%, #f472b6 55%, #fb7185 100%)",
    lightAccent: "#e11d48",
    darkAccent: "#f43f5e",
  },
  {
    id: "graphite",
    label: "钛晶灰",
    subLabel: "Graphite",
    swatchGradient: "linear-gradient(135deg, #cbd5e1 0%, #64748b 52%, #334155 100%)",
    previewBlob1: "linear-gradient(135deg, #94a3b8 0%, #64748b 55%, #475569 100%)",
    previewBlob2: "linear-gradient(145deg, #cbd5e1 0%, #94a3b8 55%, #64748b 100%)",
    lightAccent: "#475569",
    darkAccent: "#94a3b8",
  },
] as const;

export const AURORA_INTENSITY_OPTIONS: readonly AuroraIntensityMeta[] = [
  { id: "off", label: "关闭", desc: "纯静无极光", multiplier: 0 },
  { id: "subtle", label: "柔和", desc: "0.55× 低饱和氛围", multiplier: 0.55 },
  { id: "balanced", label: "标准", desc: "1.0× 平衡通透", multiplier: 1.0 },
  { id: "vivid", label: "绚丽", desc: "1.45× 棱镜流光", multiplier: 1.45 },
] as const;

const VALID_ACCENTS: ReadonlySet<string> = new Set<AccentPalette>([
  "ocean",
  "violet",
  "emerald",
  "amber",
  "rose",
  "graphite",
]);

const VALID_INTENSITIES: ReadonlySet<string> = new Set<AuroraIntensity>([
  "off",
  "subtle",
  "balanced",
  "vivid",
]);

export function isAccentPalette(value: unknown): value is AccentPalette {
  return typeof value === "string" && VALID_ACCENTS.has(value);
}

export function isAuroraIntensity(value: unknown): value is AuroraIntensity {
  return typeof value === "string" && VALID_INTENSITIES.has(value);
}

export function getAccentPaletteMeta(accent: AccentPalette): AccentPaletteMeta {
  return ACCENT_PALETTES.find((item) => item.id === accent) ?? ACCENT_PALETTES[0];
}

export function readAccentPreference(): AccentPreference {
  if (typeof window === "undefined") {
    return { accent: DEFAULT_ACCENT, auroraIntensity: DEFAULT_AURORA_INTENSITY };
  }
  try {
    const raw = window.localStorage.getItem(ACCENT_STORAGE_KEY);
    if (!raw) {
      return { accent: DEFAULT_ACCENT, auroraIntensity: DEFAULT_AURORA_INTENSITY };
    }
    const parsed = JSON.parse(raw) as Partial<Record<string, unknown>> | null;
    if (!parsed || typeof parsed !== "object") {
      return { accent: DEFAULT_ACCENT, auroraIntensity: DEFAULT_AURORA_INTENSITY };
    }
    return {
      accent: isAccentPalette(parsed.accent) ? parsed.accent : DEFAULT_ACCENT,
      auroraIntensity: isAuroraIntensity(parsed.auroraIntensity)
        ? parsed.auroraIntensity
        : DEFAULT_AURORA_INTENSITY,
    };
  } catch {
    return { accent: DEFAULT_ACCENT, auroraIntensity: DEFAULT_AURORA_INTENSITY };
  }
}

export function applyAccentToDocument(pref: AccentPreference): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.accent = pref.accent;
  document.documentElement.dataset.aurora = pref.auroraIntensity;
}

export function writeAccentPreference(
  patch: Partial<AccentPreference>
): AccentPreference {
  const current = readAccentPreference();
  const next: AccentPreference = {
    accent: isAccentPalette(patch.accent) ? patch.accent : current.accent,
    auroraIntensity: isAuroraIntensity(patch.auroraIntensity)
      ? patch.auroraIntensity
      : current.auroraIntensity,
  };

  applyAccentToDocument(next);

  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(ACCENT_STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* ignore restricted storage errors */
    }
    window.dispatchEvent(
      new CustomEvent<AccentPreference>(ACCENT_CHANGED_EVENT, { detail: next })
    );
  }

  return next;
}

export interface UseAppAccentResult {
  accent: AccentPalette;
  auroraIntensity: AuroraIntensity;
  auroraMultiplier: number;
  accentMeta: AccentPaletteMeta;
  setAccent: (accent: AccentPalette) => void;
  setAuroraIntensity: (intensity: AuroraIntensity) => void;
  setAccentPreference: (patch: Partial<AccentPreference>) => void;
}

/**
 * 全局强调色与极光流光强度管理器：
 * - 持久化至 localStorage (`catwalk_accent_palette_v1`)
 * - 同步写入 `document.documentElement.dataset.accent`
 * - 通过 `catwalk:accent-changed` CustomEvent 在全窗口组件间即时同步
 */
export function useAppAccent(): UseAppAccentResult {
  const [pref, setPref] = useState<AccentPreference>(() => readAccentPreference());

  useEffect(() => {
    applyAccentToDocument(pref);
  }, [pref]);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const handleAccentChanged = (event: Event) => {
      const detail = (event as CustomEvent<Partial<AccentPreference> | undefined>).detail;
      const next: AccentPreference =
        detail && typeof detail === "object"
          ? {
              accent: isAccentPalette(detail.accent) ? detail.accent : readAccentPreference().accent,
              auroraIntensity: isAuroraIntensity(detail.auroraIntensity)
                ? detail.auroraIntensity
                : readAccentPreference().auroraIntensity,
            }
          : readAccentPreference();

      setPref((prev) =>
        prev.accent === next.accent && prev.auroraIntensity === next.auroraIntensity
          ? prev
          : next
      );
    };

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== ACCENT_STORAGE_KEY) return;
      const next = readAccentPreference();
      applyAccentToDocument(next);
      setPref((prev) =>
        prev.accent === next.accent && prev.auroraIntensity === next.auroraIntensity
          ? prev
          : next
      );
    };

    window.addEventListener(ACCENT_CHANGED_EVENT, handleAccentChanged);
    window.addEventListener("storage", handleStorage);
    return () => {
      window.removeEventListener(ACCENT_CHANGED_EVENT, handleAccentChanged);
      window.removeEventListener("storage", handleStorage);
    };
  }, []);

  const setAccentPreference = useCallback((patch: Partial<AccentPreference>) => {
    const next = writeAccentPreference(patch);
    setPref((prev) =>
      prev.accent === next.accent && prev.auroraIntensity === next.auroraIntensity
        ? prev
        : next
    );
  }, []);

  const setAccent = useCallback(
    (accent: AccentPalette) => {
      setAccentPreference({ accent });
    },
    [setAccentPreference]
  );

  const setAuroraIntensity = useCallback(
    (auroraIntensity: AuroraIntensity) => {
      setAccentPreference({ auroraIntensity });
    },
    [setAccentPreference]
  );

  return {
    accent: pref.accent,
    auroraIntensity: pref.auroraIntensity,
    auroraMultiplier: AURORA_INTENSITY_MULTIPLIER[pref.auroraIntensity],
    accentMeta: getAccentPaletteMeta(pref.accent),
    setAccent,
    setAuroraIntensity,
    setAccentPreference,
  };
}
