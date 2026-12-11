/** 自用版不读取广告缓存，旧版缓存也不能重新带入赞助商预设。保留接口兼容供应商目录。 */
import { useMemo, useSyncExternalStore } from "react";
import { sponsorPresets, type ProviderPreset, type SponsorAdsPayload } from "./presets";

let adsPayload: SponsorAdsPayload = null;
const listeners = new Set<() => void>();

export function setSponsorAds(payload: SponsorAdsPayload) {
  adsPayload = payload;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSponsorPresets(): ProviderPreset[] {
  const payload = useSyncExternalStore(subscribe, () => adsPayload);
  return useMemo(() => sponsorPresets(payload), [payload]);
}
