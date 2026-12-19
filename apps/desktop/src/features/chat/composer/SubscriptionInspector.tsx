import { useContext, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SubscriptionLimit, SubscriptionWindow } from "@pi-desktop/shared";
import { TooltipButton } from "../../../components/ui";
import { placeContextInspector, type ContextInspectorPlacement } from "../../../lib/context-inspector-position";
import { portalToBody, PortalVisibilityContext } from "../../../lib/portal-visibility";

function level(remaining: number) {
  return remaining <= 10 ? "critical" : remaining <= 25 ? "warning" : "comfortable";
}

function useSubscriptionPopover() {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const visible = useContext(PortalVisibilityContext);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<ContextInspectorPlacement | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!visible || !trigger || !panel) {
      setOpen(false);
      return;
    }
    const pane = trigger.closest(".main-pane");
    const update = () => {
      const rect = trigger.getBoundingClientRect();
      const placement = rect.bottom > 0 && rect.top < window.innerHeight && placeContextInspector({
        trigger: rect,
        popover: panel.getBoundingClientRect(),
        pane: pane?.getBoundingClientRect() ?? null,
        viewport: { width: window.innerWidth, height: window.innerHeight },
      });
      if (!placement) return setOpen(false);
      setPosition(previous => previous?.left === placement.left && previous.top === placement.top &&
        previous.maxWidth === placement.maxWidth ? previous : placement);
    };
    const dismissOutside = (event: Event) => {
      if (event.target instanceof Node && !trigger.contains(event.target) && !panel.contains(event.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      // Let Tab continue from the trigger, not the end of the body portal.
      if (event.key !== "Escape" && event.key !== "Tab") return;
      setOpen(false);
      trigger.focus({ preventScroll: true });
    };
    update();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    observer?.observe(panel);
    if (pane) observer?.observe(pane);
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    window.addEventListener("pointerdown", dismissOutside, true);
    window.addEventListener("focusin", dismissOutside, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      observer?.disconnect();
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
      window.removeEventListener("pointerdown", dismissOutside, true);
      window.removeEventListener("focusin", dismissOutside, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, visible]);

  const positioned = open && position !== null;
  useLayoutEffect(() => {
    if (positioned) panelRef.current?.focus({ preventScroll: true });
  }, [positioned]);

  const toggle = () => {
    setPosition(null);
    setOpen(!open);
  };
  return { triggerRef, panelRef, open, position, toggle };
}

export function SubscriptionInspector({ limit, model }: { limit: SubscriptionLimit; model: string }) {
  const { t, i18n } = useTranslation();
  const panelId = useId();
  const descriptionId = useId();
  const { triggerRef, panelRef, open, position, toggle } = useSubscriptionPopover();
  const windows = limit.windows?.length ? limit.windows : [limit];
  const period = ({ window, modelFamily }: SubscriptionWindow) => {
    if (window === "5h") return t("settings.subscriptionFiveHour");
    if (window === "weekly") return modelFamily
      ? t("settings.subscriptionModelWeekly", { model: modelFamily[0].toUpperCase() + modelFamily.slice(1) })
      : t("settings.subscriptionWeekly");
    const duration = /^(\d+)(m|h|d|mo)$/.exec(window);
    if (!duration) return t("settings.subscriptionWindow");
    const unit = duration[2] === "mo" ? "month" : duration[2] === "d" ? "day" : duration[2] === "h" ? "hour" : "minute";
    return new Intl.NumberFormat(i18n.resolvedLanguage, { style: "unit", unit, unitDisplay: "long" }).format(Number(duration[1]));
  };
  const label = t("settings.subscriptionAria", { model, percent: limit.remaining, window: period(limit) });

  return (
    <>
      <TooltipButton
        ref={triggerRef}
        type="button"
        className="composer-subscription context-inspector-trigger"
        data-level={level(limit.remaining)}
        data-depleted={limit.remaining === 0 || undefined}
        tooltip={label}
        ariaLabel={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={toggle}
      >
        <svg className="context-inspector-ring" viewBox="0 0 24 24" aria-hidden="true">
          <circle className="context-inspector-ring-track" cx="12" cy="12" r="9" />
          <circle className="context-inspector-ring-progress" cx="12" cy="12" r="9"
            pathLength="100" strokeDasharray="100" strokeDashoffset={100 - limit.remaining} />
        </svg>
        <span className="context-inspector-ring-value">{limit.remaining}%</span>
      </TooltipButton>
      {open && portalToBody(
        <div
          ref={panelRef}
          className={`context-inspector-popover subscription-inspector-popover${position ? " is-open" : ""}`}
          id={panelId}
          role="dialog"
          tabIndex={-1}
          aria-label={t("settings.subscriptionUsage")}
          aria-describedby={descriptionId}
          style={position ?? undefined}
        >
          <div id={descriptionId}>
            <strong className="context-inspector-heading-value">{t("settings.subscriptionRemaining")}</strong>
            <div className="subscription-inspector-model">{model}</div>
            {windows.map((row, index) => (
              <div className="subscription-inspector-window" key={`${row.window}:${row.modelFamily}:${index}`}
                data-level={level(row.remaining)}>
                <div className="context-inspector-heading">
                  <span>{period(row)}</span>
                  <strong>{row.remaining}%</strong>
                </div>
                <div className="subscription-inspector-track" aria-hidden="true">
                  <div style={{ width: `${row.remaining}%` }} />
                </div>
                {row.resetAt !== undefined && (
                  <time dateTime={new Date(row.resetAt).toISOString()}>
                    {t("settings.subscriptionReset", { time: new Date(row.resetAt).toLocaleString(
                      i18n.resolvedLanguage, { dateStyle: "medium", timeStyle: "short" },
                    ) })}
                  </time>
                )}
              </div>
            ))}
          </div>
        </div>,
      )}
    </>
  );
}
