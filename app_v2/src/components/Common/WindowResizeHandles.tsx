import React from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "../../services/tauri";

export type ResizeDirection =
  | "North"
  | "South"
  | "East"
  | "West"
  | "NorthEast"
  | "NorthWest"
  | "SouthEast"
  | "SouthWest";

export interface WindowResizeHandlesProps {
  enabled: boolean;
}

interface ResizeHandleSpec {
  direction: ResizeDirection;
  className: string;
}

const RESIZE_HANDLES: readonly ResizeHandleSpec[] = [
  // Four edges (~5px)
  { direction: "North", className: "top-0 left-[10px] right-[10px] h-[5px] cursor-ns-resize" },
  { direction: "South", className: "bottom-0 left-[10px] right-[10px] h-[5px] cursor-ns-resize" },
  { direction: "West", className: "left-0 top-[10px] bottom-[10px] w-[5px] cursor-ew-resize" },
  { direction: "East", className: "right-0 top-[10px] bottom-[10px] w-[5px] cursor-ew-resize" },
  // Four corners (~10px)
  { direction: "NorthWest", className: "top-0 left-0 w-[10px] h-[10px] cursor-nwse-resize" },
  { direction: "NorthEast", className: "top-0 right-0 w-[10px] h-[10px] cursor-nesw-resize" },
  { direction: "SouthWest", className: "bottom-0 left-0 w-[10px] h-[10px] cursor-nesw-resize" },
  { direction: "SouthEast", className: "bottom-0 right-0 w-[10px] h-[10px] cursor-nwse-resize" },
];

/**
 * 无边框透明窗口 8 向不可见缩放热区。
 * 在悬浮非最大化态挂载，左键按下直接触发 Tauri 原生 startResizeDragging。
 */
export const WindowResizeHandles: React.FC<WindowResizeHandlesProps> = ({ enabled }) => {
  if (!enabled) return null;

  const handleMouseDown = (direction: ResizeDirection) => (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    if (isTauri()) {
      try {
        const result = getCurrentWindow().startResizeDragging(direction);
        if (result && typeof result.catch === "function") {
          result.catch((err) => console.warn("Window resize drag error:", err));
        }
      } catch (err) {
        console.warn("Window resize drag error:", err);
      }
    }
  };

  return (
    <>
      {RESIZE_HANDLES.map(({ direction, className }) => (
        <div
          key={direction}
          aria-hidden="true"
          data-tauri-drag-region="false"
          data-resize-direction={direction}
          data-testid={`window-resize-${direction}`}
          onMouseDown={handleMouseDown(direction)}
          className={`fixed z-[80] select-none bg-transparent ${className}`}
        />
      ))}
    </>
  );
};
