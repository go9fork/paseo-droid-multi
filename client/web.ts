import { useEffect, useRef, type RefObject } from "react";
import { Platform } from "react-native";

// 项目不引入 DOM 类型库，只声明这里用到的最小形状。
interface DomEvent { target: unknown }
interface DomDocument {
  addEventListener(type: string, listener: (event: DomEvent) => void, options?: { capture?: boolean }): void;
  removeEventListener(type: string, listener: (event: DomEvent) => void, options?: { capture?: boolean }): void;
}
interface DomNode { contains(other: unknown): boolean }

const isNode = (value: unknown): value is DomNode => !!value && typeof (value as DomNode).contains === "function";

/**
 * 菜单展开时，点击 insideRef 之外的任何地方（包括页面其他区域）都会触发 onDismiss。点击本身不会被拦截，
 * 被点中的元素照常响应。只在 web 上生效；原生端没有 document，调用方需要自己提供遮罩。
 */
export function useDismissOnOutsidePress(active: boolean, insideRef: RefObject<unknown>, onDismiss: () => void): void {
  const latest = useRef(onDismiss);
  latest.current = onDismiss;
  useEffect(() => {
    const doc = (globalThis as { document?: DomDocument }).document;
    if (!active || Platform.OS !== "web" || !doc) return;
    const onPointerDown = (event: DomEvent) => {
      const inside = insideRef.current;
      if (isNode(inside) && inside.contains(event.target)) return;
      latest.current();
    };
    doc.addEventListener("pointerdown", onPointerDown, { capture: true });
    return () => doc.removeEventListener("pointerdown", onPointerDown, { capture: true });
  }, [active, insideRef]);
}
