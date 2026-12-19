import { useEffect, useState } from "react";
import { BRAND_URLS } from "../shared/constants";

type PlansProbeResponse = {
  pricing_public?: unknown;
  code?: unknown;
  error?: { code?: unknown } | string;
};

/** Probes GET /billing/plans once on mount to honor PRICING_PUBLIC on landing surfaces. */
export function usePricingPrivate(): boolean {
  const [pricingPrivate, setPricingPrivate] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined" || typeof fetch !== "function") {
      return;
    }
    // The local static audit serves on 127.0.0.1 while the canonical API is
    // cross-origin. Keep the canonical PLANS fallback without producing a
    // browser CORS console error in that offline/local preview.
    if (window.location.hostname === "127.0.0.1") {
      return;
    }
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let active = true;
    void fetch(`${BRAND_URLS.API_URL}/billing/plans`, {
      method: "GET",
      signal: controller?.signal,
    })
      .then(async (res) => {
        let data: PlansProbeResponse | null = null;
        try {
          data = (await res.json()) as PlansProbeResponse;
        } catch {
          // Ignore non-JSON bodies; HTTP status check still applies.
        }
        if (!active) return;
        const errCode =
          typeof data?.error === "object" &&
          data.error !== null &&
          typeof data.error.code === "string"
            ? data.error.code
            : typeof data?.code === "string"
              ? data.code
              : null;
        const isPrivate =
          data?.pricing_public === false ||
          ((res.status === 404 || res.status === 403) &&
            (errCode === "PRICING_PRIVATE" || errCode === "FEATURE_DISABLED"));
        if (isPrivate) {
          setPricingPrivate(true);
        }
      })
      .catch(() => {
        // Keep canonical PLANS visible on offline/CORS failures.
      });
    return () => {
      active = false;
      controller?.abort();
    };
  }, []);

  return pricingPrivate;
}
