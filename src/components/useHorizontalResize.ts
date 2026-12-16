import React, { useCallback, useRef, useState } from "react";

export interface HorizontalResizeOptions {
  storageKey: string;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
}

function readSaved(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = window.localStorage.getItem(key);
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed)) {
      return Math.max(min, Math.min(max, Math.round(parsed)));
    }
  } catch {
    // ignore storage errors
  }
  return fallback;
}

export function useHorizontalResize({
  storageKey,
  defaultWidth,
  minWidth,
  maxWidth,
}: HorizontalResizeOptions) {
  const [width, setWidth] = useState<number>(() =>
    readSaved(storageKey, defaultWidth, minWidth, maxWidth),
  );
  const [dragging, setDragging] = useState(false);
  const latestRef = useRef(width);
  latestRef.current = width;

  const onMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      setDragging(true);
      const startX = e.clientX;
      const startWidth = latestRef.current;

      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";

      const onMove = (ev: MouseEvent) => {
        const next = Math.max(minWidth, Math.min(maxWidth, Math.round(startWidth + (ev.clientX - startX))));
        latestRef.current = next;
        setWidth(next);
      };

      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        setDragging(false);
        try {
          window.localStorage.setItem(storageKey, String(latestRef.current));
        } catch {
          // ignore
        }
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [storageKey, minWidth, maxWidth],
  );

  const reset = useCallback(() => {
    setWidth(defaultWidth);
    try {
      window.localStorage.setItem(storageKey, String(defaultWidth));
    } catch {
      // ignore
    }
  }, [storageKey, defaultWidth]);

  return { width, dragging, onMouseDown, reset };
}
